/**
 * Fuzz round of 2026-12-16 (night): the contracts the earlier rounds left
 * implicit, checked against hostile but JSON-valid feeds and requests.
 *
 * - Station fields from station_information (capacity, name, shortName,
 *   regionId) and last_reported came through as served, so a feed with
 *   `"capacity": "39"` broke the declared `number | null`.
 * - station(id) threw synchronously for an id String() cannot convert.
 * - A `signal` that is not an AbortSignal (`{}`) threw inside the shared
 *   request's wrapper after the request had started, so a failing feed became
 *   an unhandled rejection, which ends a Node process.
 * - feed("HTTPS://...") was read as a path under restBase.
 * - A timeout with no primitive value made every request reject with a
 *   TypeError, and get(url, params, cb) threw one for a url that is not a string.
 * - The Worker sorted mixed numeric and string ids with an inconsistent
 *   comparator, so its rows came out in an order that depended on the feed's.
 * - The Worker threw (a 500 without CORS headers) when the Cache API did,
 *   answered HEAD from the cache without CORS headers, and replaced a cached
 *   Vary instead of adding Origin to it.
 *
 * Runner: node:test. Assertions: node:assert/strict. Generator: fast-check,
 * seeded: FC_SEED picks the seed and FC_RUNS the number of cases (default 100).
 * No network: every feed is generated inline and served by a `fetch` option.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';

import Citibike from '../lib/citibike.js';
import { handle, compactStatus } from '../worker/src/index.js';

const SEED = Number(process.env.FC_SEED || 202612163);
const RUNS = Number(process.env.FC_RUNS || 100);
const PROPS = { seed: SEED, numRuns: RUNS };
const BASE = 'https://feeds.test/gbfs/en';
const PAGES_ORIGIN = 'https://cascadiacollections.github.io';
const { CitibikeError } = Citibike;

// JSON has no Infinity. These strings are swapped for 1e400 and -1e400 in the
// body text, which JSON.parse reads as infinities.
const INF = '__INF__';
const NEG_INF = '__NEG_INF__';

function bodyText(value) {
  return JSON.stringify(value)
    .split('"' + INF + '"')
    .join('1e400')
    .split('"' + NEG_INF + '"')
    .join('-1e400');
}

// Keys that would pollute a prototype if a reader copied them naively. Each is
// an own property after JSON.parse, and JSON.stringify writes it back out.
const POISON = JSON.parse(
  '{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted":"yes"}},"prototype":{"polluted":"yes"}}'
);

/** A value a third-party feed could put where a number or string belongs. */
const hostile = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer(),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.constantFrom(-1, -0.5, 2.5, 2 ** 31, 2 ** 53 + 2, 1e308, INF, NEG_INF),
  fc.string({ maxLength: 6 }),
  fc.constantFrom('39', '0', 'false', '1e3', '', '__proto__'),
  fc.array(fc.nat(), { maxLength: 2 }),
  fc.constantFrom({ toString: 0 }, { valueOf: 1 }, POISON)
);

const id = fc.oneof(
  fc.constantFrom('a', 'b', 'c', '__proto__', 'constructor', 'toString'),
  fc.integer({ min: 0, max: 3 }),
  hostile
);
const coordinate = (max) => fc.oneof(fc.double({ min: -max, max: max, noNaN: true }), hostile);

const infoEntry = fc.record(
  {
    station_id: id,
    name: hostile,
    short_name: hostile,
    lat: coordinate(90),
    lon: coordinate(180),
    capacity: hostile,
    region_id: hostile,
    address: hostile
  },
  { requiredKeys: ['station_id'] }
);

const statusEntry = fc.record(
  {
    station_id: id,
    legacy_id: fc.oneof(fc.nat({ max: 999 }).map(String), hostile),
    num_bikes_available: hostile,
    num_ebikes_available: hostile,
    num_docks_available: hostile,
    num_bikes_disabled: hostile,
    num_docks_disabled: hostile,
    is_installed: hostile,
    is_renting: hostile,
    is_returning: hostile,
    last_reported: hostile
  },
  { requiredKeys: ['station_id'] }
);

/** Sometimes adds the prototype-polluting keys to an object. */
const maybePoisoned = (arb) =>
  fc
    .tuple(arb, fc.boolean())
    .map(([value, poison]) => (poison ? Object.assign({}, POISON, value) : value));

const hostileFeed = (entry) =>
  maybePoisoned(
    fc.record({
      last_updated: hostile,
      ttl: hostile,
      data: maybePoisoned(fc.record({ stations: fc.array(maybePoisoned(entry), { maxLength: 8 }) }))
    })
  );

function byText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

const STATION_KEYS = [
  'id',
  'legacyId',
  'name',
  'shortName',
  'latitude',
  'longitude',
  'capacity',
  'regionId',
  'bikesAvailable',
  'ebikesAvailable',
  'classicBikesAvailable',
  'docksAvailable',
  'bikesDisabled',
  'docksDisabled',
  'isInstalled',
  'isRenting',
  'isReturning',
  'lastReported'
].toSorted(byText);

const isWhole = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isStringOrNull = (v) => v === null || typeof v === 'string';

/** A client serving `bodies[name]` (a value, or raw text) and counting requests per URL. */
function served(bodies, extra) {
  const calls = new Map();
  const client = new Citibike(
    Object.assign({}, extra, {
      restBase: BASE,
      fetch: async (url) => {
        calls.set(url, (calls.get(url) || 0) + 1);
        const name = String(url)
          .slice(BASE.length + 1)
          .replace(/\.json$/, '');
        if (!(name in bodies)) return new Response('not found', { status: 404 });
        const body = bodies[name];
        if (body instanceof Response) return body.clone();
        return new Response(typeof body === 'string' ? body : bodyText(body));
      }
    })
  );
  return { client, calls };
}

function callback(invoke) {
  return new Promise((resolve) => invoke(resolve));
}

function assertNotPolluted() {
  assert.equal({}.polluted, undefined, 'Object.prototype was polluted');
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(Function.prototype.polluted, undefined);
}

/** Runs `body`, failing on any unhandled rejection it leaves behind. */
async function withoutUnhandled(body) {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await body();
    // unhandledRejection fires after the microtask queue drains.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(
    unhandled.map((e) => (e && e.message) || String(e)),
    [],
    'unhandled rejections'
  );
}

// ---------------------------------------------------------------------------
// Library: feed parsing

/** `{ value }` or `{ error }`, where the error must be an EPAYLOAD CitibikeError. */
function settle(promise) {
  return promise.then(
    (value) => ({ value }),
    (error) => {
      assert.ok(error instanceof CitibikeError, String(error));
      assert.equal(error.code, 'EPAYLOAD');
      return { error };
    }
  );
}

describe('hostile station feeds', () => {
  it('stations() keeps every Station field to its declared type', async () => {
    await fc.assert(
      fc.asyncProperty(hostileFeed(infoEntry), hostileFeed(statusEntry), async (info, status) => {
        const { client } = served({ station_information: info, station_status: status });
        const stations = await client.stations();
        for (const s of stations) {
          assert.equal(Object.getPrototypeOf(s), Object.prototype);
          assert.deepEqual(Object.keys(s).toSorted(byText), STATION_KEYS);
          assert.equal(typeof s.id, 'string');
          assert.ok(s.legacyId === null || isWhole(s.legacyId), 'legacyId ' + s.legacyId);
          assert.equal(typeof s.name, 'string', 'name ' + s.name);
          assert.ok(isStringOrNull(s.shortName), 'shortName ' + s.shortName);
          assert.ok(isStringOrNull(s.regionId), 'regionId ' + s.regionId);
          assert.ok(s.capacity === null || isWhole(s.capacity), 'capacity ' + s.capacity);
          assert.ok(
            s.lastReported === null ||
              (typeof s.lastReported === 'number' && Number.isFinite(s.lastReported)),
            'lastReported ' + s.lastReported
          );
          for (const field of [
            'bikesAvailable',
            'ebikesAvailable',
            'classicBikesAvailable',
            'docksAvailable',
            'bikesDisabled',
            'docksDisabled'
          ]) {
            assert.ok(isWhole(s[field]), field + ' ' + s[field]);
          }
          for (const field of ['isInstalled', 'isRenting', 'isReturning']) {
            assert.equal(typeof s[field], 'boolean', field);
          }
        }
        assertNotPolluted();
      }),
      PROPS
    );
  });

  it('every reader resolves or rejects with a CitibikeError, and nothing is polluted', async () => {
    await fc.assert(
      fc.asyncProperty(
        hostileFeed(infoEntry),
        hostileFeed(statusEntry),
        fc.jsonValue(),
        async (info, status, alerts) => {
          const { client } = served({
            station_information: info,
            station_status: status,
            // As text: `served` sends a string body as is.
            system_alerts: bodyText(alerts)
          });
          const near = await settle(
            client.nearest({ latitude: 40.7, longitude: -74 }, { limit: 50 })
          );
          if (near.value) {
            for (let i = 0; i < near.value.length; i++) {
              const d = near.value[i].distance;
              assert.ok(Number.isFinite(d) && d >= 0, 'distance ' + d);
              if (i > 0) assert.ok(near.value[i - 1].distance <= d, 'nearest first');
            }
          }
          await settle(client.station('a'));
          await settle(client.feed('system_alerts'));

          const legacy = await callback((cb) => client.getStations(cb));
          if (legacy.ok) {
            assert.equal(legacy.totalStations, legacy.results.length);
            for (const s of legacy.results) {
              for (const field of ['availableBikes', 'availableEbikes', 'availableDocks']) {
                assert.ok(isWhole(s[field]), field);
              }
              for (const n of s.nearbyStations) assert.ok(Number.isFinite(n.distance));
            }
          } else {
            assert.equal(legacy.code, 'EPAYLOAD');
          }
          assertNotPolluted();
        }
      ),
      PROPS
    );
  });
});

// ---------------------------------------------------------------------------
// Library: argument and option parsing

const GOOD_INFO = {
  ttl: 60,
  data: { stations: [{ station_id: 'a', name: 'A', lat: 40.7, lon: -74, short_name: '1.1' }] }
};
const GOOD_STATUS = {
  last_updated: 1765900000,
  ttl: 60,
  data: {
    stations: [
      {
        station_id: 'a',
        legacy_id: '72',
        num_bikes_available: 2,
        is_installed: 1,
        is_renting: 1,
        is_returning: 1
      }
    ]
  }
};

const anyArg = fc.oneof(
  fc.anything({ withNullPrototype: true, withBoxedValues: true, maxDepth: 2 }),
  fc.constantFrom(Object.create(null), Symbol('id'), () => 1, AbortSignal.abort())
);
const requestOptions = fc.oneof(
  anyArg,
  fc.record(
    {
      signal: fc.oneof(anyArg, fc.constantFrom({}, 5, 'signal', AbortSignal.abort())),
      fresh: anyArg,
      limit: anyArg,
      radius: anyArg,
      available: anyArg
    },
    { requiredKeys: [] }
  )
);

describe('promise methods given any arguments', () => {
  it('return a promise, never throw, reject only with a CitibikeError or TypeError, and leave no unhandled rejection', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('stations', 'station', 'nearest', 'feed'),
        anyArg,
        requestOptions,
        fc.boolean(),
        async (method, first, options, failing) => {
          const failed = new Response('down', { status: 503 });
          const { client } = served(
            failing
              ? { station_information: failed, station_status: failed }
              : { station_information: GOOD_INFO, station_status: GOOD_STATUS }
          );
          await withoutUnhandled(async () => {
            let pending;
            assert.doesNotThrow(() => {
              pending =
                method === 'stations' ? client.stations(options) : client[method](first, options);
            }, method + ' threw synchronously');
            assert.ok(pending instanceof Promise, method + ' returned a promise');
            await pending.then(
              () => {},
              (error) =>
                assert.ok(
                  error instanceof CitibikeError || error instanceof TypeError,
                  method + ': ' + String(error)
                )
            );
          });
        }
      ),
      PROPS
    );
  });

  it('the callback methods throw only their documented errors and otherwise call back once', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('get', 'getStations'),
        fc.oneof(anyArg, fc.constantFrom('/x?', '/x', 'http://feeds.test/a?b')),
        anyArg,
        async (method, first, second) => {
          // A function in the params slot is the callback, by the 2.x signature.
          fc.pre(typeof first !== 'function' && typeof second !== 'function');
          const { client } = served({
            station_information: GOOD_INFO,
            station_status: GOOD_STATUS
          });
          await withoutUnhandled(async () => {
            let calls = 0;
            let threw = null;
            const result = await new Promise((resolve) => {
              try {
                if (method === 'get') client.get(first, second, resolve);
                else client.getStations(first, resolve);
              } catch (error) {
                threw = error;
                resolve(null);
              }
            }).then((data) => {
              calls++;
              return data;
            });
            if (threw) {
              assert.match(threw.message, /^ERROR: Invalid (callback function|URL called)\.$/);
            } else {
              assert.equal(calls, 1);
              assert.ok(result !== null && typeof result === 'object');
              if (result.ok === false) assert.equal(typeof result.error, 'string');
            }
          });
        }
      ),
      PROPS
    );
  });

  it('station() rejects an id String() cannot convert', async () => {
    const { client } = served({ station_information: GOOD_INFO, station_status: GOOD_STATUS });
    for (const bad of [Object.create(null), { toString: () => ({}), valueOf: () => ({}) }]) {
      let pending;
      assert.doesNotThrow(() => {
        pending = client.station(bad);
      });
      await assert.rejects(pending, TypeError);
    }
  });

  it('a signal that is not an AbortSignal is a TypeError before any request', async () => {
    for (const signal of [{}, 5, 'abort', { aborted: false }]) {
      const failed = new Response('down', { status: 503 });
      const { client, calls } = served({ station_information: failed, station_status: failed });
      await withoutUnhandled(async () => {
        await assert.rejects(client.stations({ signal }), /options\.signal must be an AbortSignal/);
      });
      assert.equal(calls.size, 0, 'no request for ' + JSON.stringify(signal));
    }
  });

  it('a signal without removeEventListener is a TypeError before any request and leaves no unhandled rejection', async () => {
    const partial = { addEventListener() {} };
    for (const bodies of [
      { station_information: GOOD_INFO, station_status: GOOD_STATUS },
      {
        station_information: new Response('down', { status: 503 }),
        station_status: new Response('down', { status: 503 })
      }
    ]) {
      const { client, calls } = served(bodies);
      await withoutUnhandled(async () => {
        let timer;
        const outcome = await Promise.race([
          client.stations({ signal: partial }).then(
            () => 'resolved',
            (error) => error
          ),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve('hung'), 200);
          })
        ]);
        clearTimeout(timer);
        assert.ok(outcome instanceof TypeError, 'expected TypeError, got ' + String(outcome));
        assert.match(outcome.message, /options\.signal must be an AbortSignal/);
      });
      assert.equal(calls.size, 0, 'no request for signal missing removeEventListener');
    }
  });

  it('feed() reads an absolute URL whatever the case of its scheme', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('http', 'https'),
        fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
        fc.webPath(),
        async (scheme, upper, path) => {
          const cased = Array.from(scheme, (ch, i) => (upper[i] ? ch.toUpperCase() : ch)).join('');
          const url = cased + '://other.test' + path;
          const seen = [];
          const client = new Citibike({
            restBase: BASE,
            fetch: async (u) => {
              seen.push(u);
              return new Response('{"data":{}}');
            }
          });
          await client.feed(url);
          assert.deepEqual(seen, [url]);
        }
      ),
      PROPS
    );
  });

  it('any client options construct a client whose methods still settle', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record(
          {
            timeout: fc.oneof(anyArg, fc.constantFrom(0, -1, 2.5, '5000', 2 ** 40, Infinity)),
            cache: anyArg,
            headers: anyArg,
            apiKey: anyArg,
            stationInformationURL: fc.oneof(anyArg, fc.constantFrom('/x.json', 'HTTP://h/i.json')),
            stationStatusURL: anyArg
          },
          { requiredKeys: [] }
        ),
        async (options) => {
          let client;
          assert.doesNotThrow(() => {
            // `fetch` and `restBase` stay fakes: nothing here may reach a network.
            client = new Citibike(
              Object.assign({}, options, {
                restBase: BASE,
                fetch: async () => new Response(bodyText(GOOD_STATUS))
              })
            );
          });
          await withoutUnhandled(() =>
            client.stations().then(
              (stations) => assert.ok(Array.isArray(stations)),
              (error) => assert.ok(error instanceof CitibikeError, String(error))
            )
          );
        }
      ),
      PROPS
    );
  });
});

// ---------------------------------------------------------------------------
// Library: ttl and the shared request

/** The feeds a reader asks for. */
function touches(kind) {
  if (kind === 'alerts') return ['alerts'];
  if (kind === 'updateOnly') return ['status'];
  return ['info', 'status'];
}

describe('ttl and concurrent callers', () => {
  it('one request per feed for any number of concurrent callers, plus one per fresh call; a usable ttl serves the next wave', async () => {
    const reader = fc
      .record({
        kind: fc.constantFrom(
          'stations',
          'station',
          'nearest',
          'getStations',
          'updateOnly',
          'alerts'
        ),
        fresh: fc.boolean()
      })
      // The callback API has no `fresh`.
      .map((r) =>
        r.kind === 'getStations' || r.kind === 'updateOnly' ? Object.assign(r, { fresh: false }) : r
      );
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.constantFrom(0, -60, 0.5, 60, 1e6, '60', null, INF),
          fc.integer({ min: -10, max: 86400 })
        ),
        fc.oneof(hostile, fc.constantFrom(4102444800, 9e15, -1)),
        fc.array(reader, { minLength: 1, maxLength: 12 }),
        async (ttl, lastUpdated, wave) => {
          const withTtl = (feed) => Object.assign({}, feed, { ttl, last_updated: lastUpdated });
          const { client, calls } = served({
            station_information: withTtl(GOOD_INFO),
            station_status: withTtl(GOOD_STATUS),
            system_alerts: withTtl({ data: { alerts: [] } })
          });
          const urls = {
            info: BASE + '/station_information.json',
            status: BASE + '/station_status.json',
            alerts: BASE + '/system_alerts.json'
          };
          function run(r) {
            const options = r.fresh ? { fresh: true } : undefined;
            switch (r.kind) {
              case 'stations':
                return client.stations(options);
              case 'station':
                return client.station('a', options);
              case 'nearest':
                return client.nearest({ lat: 40.7, lon: -74 }, options);
              case 'alerts':
                return client.feed('system_alerts', options);
              default:
                return callback((cb) =>
                  client.getStations(r.kind === 'updateOnly' ? { updateOnly: true } : null, cb)
                ).then((result) => assert.equal(result.ok, true, result.error));
            }
          }

          await Promise.all(wave.map(run));
          const expected = new Map();
          const shared = new Set();
          for (const r of wave) {
            for (const feed of touches(r.kind)) {
              if (r.fresh) expected.set(urls[feed], (expected.get(urls[feed]) || 0) + 1);
              else shared.add(urls[feed]);
            }
          }
          for (const url of shared) expected.set(url, (expected.get(url) || 0) + 1);
          assert.deepEqual(calls, expected, 'first wave');

          // The same callers again, none fresh, right away.
          calls.clear();
          await Promise.all(wave.map((r) => run(Object.assign({}, r, { fresh: false }))));
          const usable = typeof ttl === 'number' && ttl > 0;
          for (const url of new Set(wave.flatMap((r) => touches(r.kind).map((f) => urls[f])))) {
            assert.equal(calls.get(url) || 0, usable ? 0 : 1, 'second wave ' + url);
          }
        }
      ),
      PROPS
    );
  });
});

// ---------------------------------------------------------------------------
// Library: distance and ordering at the edges of the sphere

const edgePoint = fc.record({
  latitude: fc.oneof(
    fc.constantFrom(90, -90, 0, 89.9999999, -89.9999999),
    fc.double({ min: -90, max: 90, noNaN: true })
  ),
  longitude: fc.oneof(
    fc.constantFrom(180, -180, 0, 179.9999999, -179.9999999),
    fc.double({ min: -180, max: 180, noNaN: true })
  )
});

describe('distance and nearest() at the poles, the antimeridian and identical points', () => {
  it('distance is symmetric, zero for a point and itself, bounded, and blind to lon +-180 and to longitude at a pole', async () => {
    await fc.assert(
      fc.property(edgePoint, edgePoint, (a, b) => {
        const d = Citibike.distance(a, b);
        assert.ok(Number.isFinite(d) && d >= 0);
        assert.equal(d, Citibike.distance(b, a));
        assert.equal(Citibike.distance(a, a), 0);
        assert.ok(d <= Math.PI * 6371008.8 + 1e-6);
        if (Math.abs(a.longitude) === 180) {
          const flipped = { latitude: a.latitude, longitude: -a.longitude };
          assert.ok(Math.abs(Citibike.distance(flipped, b) - d) < 1e-6);
        }
        if (Math.abs(a.latitude) === 90) {
          const turned = { latitude: a.latitude, longitude: b.longitude };
          assert.ok(Math.abs(Citibike.distance(turned, b) - d) < 1e-6);
        }
      }),
      PROPS
    );
  });

  it('nearest() gives the same distances whatever order the feed lists stations in', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(edgePoint, { minLength: 1, maxLength: 12 }).chain((points) =>
          fc.tuple(
            fc.constant(points),
            fc.shuffledSubarray(
              points.map((_, i) => i),
              {
                minLength: points.length,
                maxLength: points.length
              }
            )
          )
        ),
        edgePoint,
        fc.integer({ min: 1, max: 12 }),
        async ([points, order], origin, limit) => {
          const entries = points.map((p, i) => ({
            station_id: 's' + i,
            name: 'S' + i,
            lat: p.latitude,
            lon: p.longitude
          }));
          const status = {
            ttl: 60,
            data: { stations: entries.map((e) => ({ station_id: e.station_id })) }
          };
          const read = (list) =>
            served({
              station_information: { ttl: 60, data: { stations: list } },
              station_status: status
            }).client.nearest(origin, { limit });

          const straight = await read(entries);
          const shuffled = await read(order.map((i) => entries[i]));
          assert.deepEqual(
            shuffled.map((s) => s.distance),
            straight.map((s) => s.distance)
          );
          // Ties keep station_information order: the sort is stable.
          for (let i = 1; i < straight.length; i++) {
            if (straight[i - 1].distance === straight[i].distance) {
              assert.ok(Number(straight[i - 1].id.slice(1)) < Number(straight[i].id.slice(1)));
            }
          }
        }
      ),
      PROPS
    );
  });
});

// ---------------------------------------------------------------------------
// Worker: compactStatus() ordering

/** A station_status entry whose Worker id is `k`: numeric via legacy_id, or the string station_id. */
function entryFor(k) {
  return typeof k === 'number'
    ? { station_id: 'n' + k, legacy_id: String(k), num_bikes_available: 1 }
    : { station_id: k, num_bikes_available: 1 };
}

describe('Worker compactStatus()', () => {
  it('lists rows numeric ids first, then string ids, whatever order the feed uses', async () => {
    const key = fc.oneof(
      fc.nat({ max: 50 }),
      fc.string({ minLength: 1, maxLength: 4 }).filter((s) => !/^\d+$/.test(s))
    );
    await fc.assert(
      fc.property(
        fc
          .uniqueArray(key, { minLength: 1, maxLength: 20 })
          .chain((keys) =>
            fc.tuple(
              fc.constant(keys),
              fc.shuffledSubarray(keys, { minLength: keys.length, maxLength: keys.length })
            )
          ),
        ([keys, shuffled]) => {
          const a = compactStatus({ data: { stations: keys.map(entryFor) } });
          const b = compactStatus({ data: { stations: shuffled.map(entryFor) } });
          assert.deepEqual(a, b);
          const ids = a.s.map((row) => row[0]);
          const numbers = ids.filter((x) => typeof x === 'number');
          const strings = ids.filter((x) => typeof x === 'string');
          assert.deepEqual(ids, numbers.concat(strings));
          assert.deepEqual(
            numbers,
            numbers.toSorted((x, y) => x - y)
          );
          assert.deepEqual(strings, strings.toSorted(byText));
        }
      ),
      PROPS
    );
  });

  it('does not pollute a prototype from __proto__ or constructor keys', async () => {
    await fc.assert(
      fc.property(hostileFeed(statusEntry), (feed) => {
        const parsed = JSON.parse(bodyText(feed));
        const out = compactStatus(parsed);
        assert.equal(Object.getPrototypeOf(out), Object.prototype);
        assert.deepEqual(Object.keys(out), ['t', 'ttl', 's']);
        assertNotPolluted();
      }),
      PROPS
    );
  });
});

// ---------------------------------------------------------------------------
// Worker: request handling

const MARKER = 'xss7f3';
const UPSTREAM_FEED = {
  last_updated: 1765900000,
  ttl: 60,
  data: {
    stations: [
      {
        station_id: 'u-1',
        legacy_id: '1',
        num_bikes_available: 2,
        num_docks_available: 3,
        is_installed: 1,
        is_renting: 1
      }
    ]
  }
};

const upstreams = {
  good: () => new Response(JSON.stringify(UPSTREAM_FEED)),
  status: () => new Response('<h1>' + MARKER + '</h1>', { status: 503 }),
  throws: () => {
    throw new TypeError('fetch failed', { cause: new Error('ECONNRESET') });
  },
  junk: () => new Response('<html>' + MARKER),
  notFeed: () => new Response(JSON.stringify({ data: { stations: MARKER } })),
  huge: () => new Response('{}', { headers: { 'content-length': String(6 * 1024 * 1024) } }),
  unreadable: () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.error(new Error('reset'));
        }
      })
    )
};

/** Cache API fakes, as far as the Worker uses it. */
const caches = {
  empty: () => {
    const store = new Map();
    return {
      match: async (req) => (store.has(req.url) ? store.get(req.url).clone() : undefined),
      put: async (req, res) => {
        store.set(req.url, res);
      }
    };
  },
  // A copy stored by an older deploy: no CORS headers, and a Vary of its own.
  stale: () => ({
    match: async () =>
      new Response(JSON.stringify({ t: 1, ttl: 60, s: [] }), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=60',
          Vary: 'Accept-Encoding'
        }
      }),
    put: async () => {}
  }),
  matchThrows: () => ({
    match: async () => {
      throw new Error('cache unavailable');
    },
    put: async () => {}
  }),
  putThrows: () => ({
    match: async () => undefined,
    put: () => {
      throw new Error('cache full');
    }
  }),
  putRejects: () => ({
    match: async () => undefined,
    put: async () => {
      throw new Error('cache full');
    }
  })
};

const request = fc.record({
  method: fc.constantFrom('GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'DELETE', 'PATCH', 'get', 'FOO'),
  segments: fc.array(
    fc.constantFrom('station_status', '', 'a', '..', '%2e', MARKER, '<b>' + MARKER, '"' + MARKER),
    { maxLength: 3 }
  ),
  query: fc.option(fc.constantFrom('?q=' + MARKER, '?<script>' + MARKER, '?callback=' + MARKER)),
  origin: fc.option(fc.constantFrom('https://evil.example', PAGES_ORIGIN, 'null', MARKER)),
  upstream: fc.constantFrom(...Object.keys(upstreams)),
  cache: fc.constantFrom(...Object.keys(caches))
});

describe('Worker handle() given any request', () => {
  it('never throws, answers with CORS, Vary, nosniff and the right Cache-Control, fetches upstream at most once, and reflects nothing', async () => {
    await fc.assert(
      fc.asyncProperty(request, async (r) => {
        const path = '/' + r.segments.join('/');
        const headers = r.origin === null ? {} : { Origin: r.origin, 'X-Probe': MARKER };
        const req = new Request('https://worker.test' + path + (r.query || ''), {
          method: r.method,
          headers
        });
        const cache = caches[r.cache]();
        const upstream = upstreams[r.upstream];
        let fetches = 0;
        const pending = [];
        const log = console.log;
        const error = console.error;
        console.log = console.error = () => {};
        let res;
        try {
          res = await handle(
            req,
            { waitUntil: (p) => pending.push(p) },
            {
              cache,
              fetch: async () => {
                fetches++;
                return upstream();
              }
            }
          );
          // waitUntil promises must not reject either.
          await Promise.all(pending);
        } finally {
          console.log = log;
          console.error = error;
        }

        const method = req.method;
        const routed = new URL(req.url).pathname;
        const allowed = routed === '/' || routed === '/station_status';
        const readable = (method === 'GET' || method === 'HEAD') && allowed;
        const hit = r.cache === 'stale';

        assert.ok([200, 204, 404, 405, 502].includes(res.status), 'status ' + res.status);
        if (method === 'OPTIONS') assert.equal(res.status, 204);
        else if (method !== 'GET' && method !== 'HEAD') assert.equal(res.status, 405);
        else if (!allowed) assert.equal(res.status, 404);
        else if (hit || r.upstream === 'good') assert.equal(res.status, 200);
        else assert.equal(res.status, 502);

        assert.equal(res.headers.get('access-control-allow-origin'), PAGES_ORIGIN);
        assert.match(res.headers.get('vary') || '', /(^|,)\s*Origin\s*(,|$)/i);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const cc = res.headers.get('cache-control');
        if (res.status === 200) assert.equal(cc, 'public, max-age=60');
        else if (res.status === 204) assert.equal(cc, 'public, max-age=86400');
        else assert.equal(cc, 'no-store');

        assert.ok(fetches <= 1, 'upstream fetches ' + fetches);
        if (!readable || hit) assert.equal(fetches, 0);

        if (method === 'HEAD') assert.equal(res.body, null);
        const text = await res.text();
        if (res.status === 204) assert.equal(text, '');
        else if (method === 'HEAD') {
          assert.equal(text, '');
          assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
        } else {
          assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
          JSON.parse(text);
        }
        assert.ok(!text.includes(MARKER), 'reflected: ' + text);
        for (const [name, value] of res.headers) {
          assert.ok(!value.includes(MARKER), 'reflected in ' + name);
        }
      }),
      PROPS
    );
  });
});
