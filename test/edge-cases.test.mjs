/**
 * Edge cases and seeded property tests from the 2026-12-16 coverage round:
 * spec-valid GBFS feeds against the declared TypeScript types, the join on
 * `station_id`, the 2.x callback layer, `get()` query strings, the Worker's
 * request validation and caching headers, and a large-feed bound.
 *
 * Runner: node:test. Assertions: node:assert/strict. Generator: fast-check,
 * seeded so a failure replays: FC_SEED picks the seed (default below) and
 * FC_RUNS the number of cases (default 100).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';

import Citibike from '../lib/citibike.js';
import { handle } from '../worker/src/index.js';

const SEED = Number(process.env.FC_SEED || 20261216);
const RUNS = Number(process.env.FC_RUNS || 100);
const PROPS = { seed: SEED, numRuns: RUNS };
const BASE = 'https://feeds.test/gbfs/en';

function client(info, status, extra) {
  return new Citibike(
    Object.assign(
      {
        restBase: BASE,
        fetch: async (url) =>
          new Response(JSON.stringify(url.endsWith('/station_information.json') ? info : status))
      },
      extra
    )
  );
}

function feed(stations) {
  return { last_updated: 1765900000, ttl: 60, data: { stations: stations } };
}

/** Resolves with the one value a 2.x method calls back with. */
function callback(invoke) {
  return new Promise((resolve) => invoke(resolve));
}

// ---------------------------------------------------------------------------
// Spec-valid GBFS station feeds. Optional fields are left out at random, as
// the spec allows: a virtual station has no num_docks_available, and
// region_id, short_name, capacity, address and the e-bike and disabled
// counts are all optional. Booleans come as true/false (GBFS 2.x) or 1/0 (1.1).
// legacy_id stays under 2^53: rounding past that is an open API question.

const count = fc.nat({ max: 500 });
const flag = fc.constantFrom(true, false, 1, 0);
const id = fc.integer({ min: 1, max: 99999 });

const station = fc.record(
  {
    n: id,
    name: fc.string({ maxLength: 40 }),
    shortName: fc.integer({ min: 1000, max: 9999 }).map((k) => k + '.01'),
    lat: fc.double({ min: -90, max: 90, noNaN: true }),
    lon: fc.double({ min: -180, max: 180, noNaN: true }),
    regionId: fc.constantFrom('71', '70', '311'),
    capacity: count,
    address: fc.string({ maxLength: 20 }),
    legacy: fc.integer({ min: 1, max: 2 ** 40 }).map(String),
    bikes: count,
    ebikes: count,
    bikesDisabled: count,
    docks: count,
    docksDisabled: count,
    installed: flag,
    renting: flag,
    returning: flag,
    reported: fc.nat({ max: 2 ** 31 }),
    inInfo: fc.boolean(),
    inStatus: fc.boolean()
  },
  {
    requiredKeys: ['n', 'name', 'lat', 'lon', 'bikes', 'installed', 'renting', 'returning']
  }
);

function feedsFor(list) {
  const info = [];
  const status = [];
  for (const s of list) {
    const sid = 'sid-' + s.n;
    if (s.inInfo !== false) {
      const entry = { station_id: sid, name: s.name, lat: s.lat, lon: s.lon };
      if (s.shortName !== undefined) entry.short_name = s.shortName;
      if (s.regionId !== undefined) entry.region_id = s.regionId;
      if (s.capacity !== undefined) entry.capacity = s.capacity;
      if (s.address !== undefined) entry.address = s.address;
      info.push(entry);
    }
    if (s.inStatus !== false) {
      const entry = {
        station_id: sid,
        num_bikes_available: s.bikes,
        is_installed: s.installed,
        is_renting: s.renting,
        is_returning: s.returning,
        last_reported: s.reported === undefined ? 1765899990 : s.reported
      };
      if (s.legacy !== undefined) entry.legacy_id = s.legacy;
      if (s.ebikes !== undefined) entry.num_ebikes_available = Math.min(s.ebikes, s.bikes);
      if (s.bikesDisabled !== undefined) entry.num_bikes_disabled = s.bikesDisabled;
      if (s.docks !== undefined) entry.num_docks_available = s.docks;
      if (s.docksDisabled !== undefined) entry.num_docks_disabled = s.docksDisabled;
      status.push(entry);
    }
  }
  return { info: feed(info), status: feed(status) };
}

const stationList = fc.uniqueArray(station, { selector: (s) => s.n, maxLength: 40 });

const isCount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isStringOrNull = (v) => v === null || typeof v === 'string';
const isNumberOrNull = (v) => v === null || (typeof v === 'number' && Number.isFinite(v));

describe('spec-valid feeds match the declared types', () => {
  it('stations() returns every joined station with the Station field types', async () => {
    await fc.assert(
      fc.asyncProperty(stationList, async (list) => {
        const { info, status } = feedsFor(list);
        const stations = await client(info, status).stations();

        const statusIds = new Set(status.data.stations.map((s) => s.station_id));
        const expected = info.data.stations.filter((s) => statusIds.has(s.station_id));
        assert.deepEqual(
          stations.map((s) => s.id),
          expected.map((s) => s.station_id),
          'information order, joined on station_id'
        );

        for (const s of stations) {
          assert.equal(typeof s.id, 'string');
          assert.ok(s.legacyId === null || Number.isSafeInteger(s.legacyId), String(s.legacyId));
          assert.equal(typeof s.name, 'string');
          assert.ok(isStringOrNull(s.shortName));
          assert.equal(typeof s.latitude, 'number');
          assert.equal(typeof s.longitude, 'number');
          assert.ok(isNumberOrNull(s.capacity));
          assert.ok(isStringOrNull(s.regionId));
          for (const field of [
            'bikesAvailable',
            'ebikesAvailable',
            'classicBikesAvailable',
            'docksAvailable',
            'bikesDisabled',
            'docksDisabled'
          ]) {
            assert.ok(isCount(s[field]), field + ' ' + s[field]);
          }
          assert.equal(s.classicBikesAvailable, s.bikesAvailable - s.ebikesAvailable);
          assert.equal(typeof s.isInstalled, 'boolean');
          assert.equal(typeof s.isRenting, 'boolean');
          assert.equal(typeof s.isReturning, 'boolean');
          assert.ok(isNumberOrNull(s.lastReported));
        }
      }),
      PROPS
    );
  });

  it('station() finds each station by its id, short name and legacy id', async () => {
    await fc.assert(
      fc.asyncProperty(stationList, async (list) => {
        const { info, status } = feedsFor(list);
        const c = client(info, status);
        const stations = await c.stations();
        for (const s of stations) {
          assert.equal((await c.station(s.id)).id, s.id);
          // Short names and legacy ids are not unique here: the first match wins.
          if (s.shortName !== null) {
            const first = stations.find((o) => o.id === s.shortName || o.shortName === s.shortName);
            assert.equal((await c.station(s.shortName)).id, first.id);
          }
          if (s.legacyId !== null) {
            const wanted = String(s.legacyId);
            const first = stations.find(
              (o) => o.id === wanted || o.shortName === wanted || String(o.legacyId) === wanted
            );
            assert.equal((await c.station(s.legacyId)).id, first.id);
          }
        }
      }),
      PROPS
    );
  });

  it('getStations() gives the LegacyStation field types, full and updateOnly', async () => {
    await fc.assert(
      fc.asyncProperty(stationList, async (list) => {
        const { info, status } = feedsFor(list);
        const c = client(info, status);
        const full = await callback((cb) => c.getStations(cb));
        const live = await callback((cb) => c.getStations({ updateOnly: true }, cb));
        assert.equal(full.ok, true, full.error);
        assert.equal(live.ok, true, live.error);
        assert.equal(live.totalStations, status.data.stations.length);

        for (const result of [full, live]) {
          assert.equal(result.totalStations, result.results.length);
          assert.equal(
            result.activeStations,
            result.results.filter((s) => s.status === 'Active').length
          );
          for (const s of result.results) {
            assert.ok(typeof s.id === 'number' || typeof s.id === 'string');
            assert.equal(typeof s.stationId, 'string');
            assert.ok(s.status === 'Active' || s.status === 'Not In Service');
            for (const field of ['availableBikes', 'availableEbikes', 'availableDocks']) {
              assert.ok(isCount(s[field]), field + ' ' + s[field]);
            }
            assert.equal(typeof s.lastReported, 'number');
          }
        }
        for (const s of full.results) {
          assert.equal(typeof s.label, 'string');
          assert.equal(typeof s.latitude, 'number');
          assert.equal(typeof s.longitude, 'number');
          assert.equal(typeof s.stationAddress, 'string');
          assert.ok(Array.isArray(s.nearbyStations) && s.nearbyStations.length <= 5);
        }

        // The two APIs agree on the counts for every station they share.
        const promised = new Map((await c.stations()).map((s) => [s.id, s]));
        for (const s of full.results) {
          const p = promised.get(s.stationId);
          assert.equal(s.availableBikes, p.bikesAvailable);
          assert.equal(s.availableEbikes, p.ebikesAvailable);
          assert.equal(s.availableDocks, p.docksAvailable);
        }
      }),
      PROPS
    );
  });
});

// ---------------------------------------------------------------------------

describe('the 2.x layer reads counts the way stations() does', () => {
  it('a virtual station with no num_docks_available reports 0 docks, not undefined', async () => {
    const info = feed([{ station_id: 'v1', name: 'Virtual', lat: 40.7, lon: -74 }]);
    const status = feed([
      {
        station_id: 'v1',
        legacy_id: '9',
        num_bikes_available: 3,
        is_installed: true,
        is_renting: true,
        is_returning: true,
        last_reported: 1
      }
    ]);
    const c = client(info, status);
    const [promised] = await c.stations();
    assert.equal(promised.docksAvailable, 0);
    for (const params of [null, { updateOnly: true }]) {
      const data = await callback((cb) => c.getStations(params, cb));
      assert.equal(data.results[0].availableDocks, 0, JSON.stringify(params));
      assert.equal(data.results[0].availableBikes, 3);
    }
  });

  it('a count that is null, a string or an object becomes 0, as in stations()', async () => {
    const info = feed([{ station_id: 's1', name: 'S1', lat: 40.7, lon: -74 }]);
    const status = feed([
      {
        station_id: 's1',
        num_bikes_available: null,
        num_ebikes_available: '2',
        num_docks_available: { toString: 0 },
        is_installed: 1,
        is_renting: 1,
        is_returning: 1,
        last_reported: 1
      }
    ]);
    const data = await callback((cb) => client(info, status).getStations(cb));
    const s = data.results[0];
    assert.deepEqual([s.availableBikes, s.availableEbikes, s.availableDocks], [0, 0, 0]);
    // Arithmetic on the result can no longer throw.
    assert.equal(s.availableBikes + s.availableDocks, 0);
  });
});

describe('the join on station_id', () => {
  const anonymousInfo = { name: 'No id', lat: 40.7, lon: -74 };
  const anonymousStatus = {
    num_bikes_available: 7,
    num_docks_available: 1,
    is_installed: 1,
    is_renting: 1,
    is_returning: 1,
    last_reported: 1
  };

  it('does not pair entries that both lack a station_id', async () => {
    const named = { station_id: 's1', name: 'S1', lat: 40.71, lon: -74 };
    const info = feed([anonymousInfo, named, Object.assign({}, anonymousInfo, { name: 'Other' })]);
    const status = feed([
      anonymousStatus,
      Object.assign({}, anonymousStatus, { station_id: 's1', num_bikes_available: 2 })
    ]);
    const c = client(info, status);
    const stations = await c.stations();
    assert.deepEqual(
      stations.map((s) => [s.id, s.bikesAvailable]),
      [['s1', 2]]
    );
    const data = await callback((cb) => c.getStations(cb));
    assert.deepEqual(
      data.results.map((s) => s.stationId),
      ['s1']
    );
  });

  it('treats a station_id of null the same as a missing one', async () => {
    const info = feed([Object.assign({ station_id: null }, anonymousInfo)]);
    const status = feed([Object.assign({ station_id: null }, anonymousStatus)]);
    const c = client(info, status);
    assert.deepEqual(await c.stations(), []);
    const data = await callback((cb) => c.getStations(cb));
    assert.deepEqual(data.results, []);
  });
});

/** A client that records the URLs it fetches and answers `{}`. */
function recording() {
  const urls = [];
  const c = new Citibike({
    restBase: BASE,
    fetch: async (url) => {
      urls.push(url);
      return new Response('{}');
    }
  });
  return { c, urls };
}

describe('get() query strings', () => {
  it('appends params with & when the URL already has a query string', async () => {
    const { c, urls } = recording();
    await callback((cb) => c.get('/system_alerts.json?lang=en', { page: 2 }, cb));
    await callback((cb) => c.get('https://other.test/x.json?a=1&b=2', { c: 'd e' }, cb));
    await callback((cb) => c.get('/plain.json', { page: 2 }, cb));
    await callback((cb) => c.get('/empty.json?', { page: 2 }, cb));
    await callback((cb) => c.get('/trailing.json?a=1&', { page: 2 }, cb));
    assert.deepEqual(urls, [
      BASE + '/system_alerts.json?lang=en&page=2',
      'https://other.test/x.json?a=1&b=2&c=d%20e',
      BASE + '/plain.json?page=2',
      BASE + '/empty.json?page=2',
      BASE + '/trailing.json?a=1&page=2'
    ]);
  });

  it('every generated query parses back to its params', async () => {
    const key = fc.stringMatching(/^[a-z][a-z0-9_]{0,7}$/);
    await fc.assert(
      fc.asyncProperty(
        fc.option(fc.dictionary(key, fc.string({ maxLength: 8 }), { maxKeys: 3 }), {
          nil: undefined
        }),
        fc.dictionary(key, fc.oneof(fc.string({ maxLength: 12 }), fc.integer()), {
          minKeys: 1,
          maxKeys: 4
        }),
        async (existing, params) => {
          const { c, urls } = recording();
          const start =
            existing === undefined
              ? '/f.json'
              : '/f.json?' + new URLSearchParams(existing).toString();
          await callback((cb) => c.get(start, params, cb));
          const sent = new URL(urls[0]);
          assert.equal(sent.pathname, '/gbfs/en/f.json');
          const expected = new URLSearchParams(existing || {});
          for (const [k, v] of Object.entries(params)) expected.append(k, String(v));
          assert.deepEqual([...sent.searchParams], [...expected]);
        }
      ),
      PROPS
    );
  });
});

describe('request() timing', () => {
  it('reports ETIMEDOUT when the timer has fired by the time the body is read', async (t) => {
    const controller = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => controller.signal);
    const c = new Citibike({
      restBase: BASE,
      timeout: 50,
      fetch: async () => ({
        ok: true,
        status: 200,
        // The timer fires between the headers and the body.
        text() {
          controller.abort(new DOMException('timed out', 'TimeoutError'));
          return new Promise(() => {});
        }
      })
    });
    await assert.rejects(c.feed('system_information'), {
      name: 'CitibikeError',
      code: 'ETIMEDOUT'
    });
  });

  it('leaves no unhandled rejection when the timer aborts before a rejecting body step', async (t) => {
    const controller = new AbortController();
    t.mock.method(AbortSignal, 'timeout', () => controller.signal);
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const c = new Citibike({
        restBase: BASE,
        timeout: 50,
        fetch: async () => ({
          ok: true,
          status: 200,
          text() {
            const reason = new DOMException('timed out', 'TimeoutError');
            controller.abort(reason);
            return Promise.reject(reason);
          }
        })
      });
      await assert.rejects(c.feed('system_information'), {
        name: 'CitibikeError',
        code: 'ETIMEDOUT'
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('a large feed', () => {
  it('joins 20,000 stations and lists their neighbours in reasonable time', async () => {
    const n = 20000;
    const info = [];
    const status = [];
    for (let i = 0; i < n; i++) {
      // A grid over roughly the size of New York City.
      info.push({
        station_id: 'g' + i,
        name: 'Grid ' + i,
        lat: 40.5 + (i % 141) * 0.003,
        lon: -74.2 + Math.floor(i / 141) * 0.003,
        capacity: 20
      });
      status.push({
        station_id: 'g' + i,
        legacy_id: String(i + 1),
        num_bikes_available: i % 20,
        num_docks_available: 20 - (i % 20),
        is_installed: 1,
        is_renting: 1,
        is_returning: 1,
        last_reported: 1
      });
    }
    const c = client(feed(info), feed(status));
    const started = performance.now();
    const stations = await c.stations();
    const data = await callback((cb) => c.getStations(cb));
    const elapsed = performance.now() - started;
    assert.equal(stations.length, n);
    assert.equal(data.totalStations, n);
    assert.ok(data.results.every((s) => s.nearbyStations.length === 5));
    // A full pairwise scan is 4e8 distances; the latitude walk is far less.
    assert.ok(elapsed < 15000, 'took ' + Math.round(elapsed) + ' ms');
  });
});

// ---------------------------------------------------------------------------
// The Worker. Any method, path and query: a status from a fixed set, the CORS
// headers on every answer, no-store on every error, at most one upstream
// request for any run of requests, and an Allow header on 405 (RFC 9110 15.5.6).

const UPSTREAM_FEED = JSON.stringify(
  feed([
    {
      station_id: 'u-1',
      legacy_id: '1',
      num_bikes_available: 1,
      num_ebikes_available: 0,
      num_docks_available: 2,
      is_installed: 1,
      is_renting: 1
    }
  ])
);

function memoryCache() {
  const store = new Map();
  return {
    match: async (request) => {
      const hit = store.get(request.url);
      return hit ? hit.clone() : undefined;
    },
    put: async (request, response) => {
      store.set(request.url, response);
    }
  };
}

async function quietly(run) {
  const log = console.log;
  const error = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.log = log;
    console.error = error;
  }
}

describe('Worker request validation and caching headers', () => {
  it('answers 405 with an Allow header', async () => {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const response = await handle(
        new Request('https://w.test/station_status', { method }),
        { waitUntil() {} },
        { cache: memoryCache(), fetch: () => assert.fail('no upstream request') }
      );
      assert.equal(response.status, 405);
      assert.equal(response.headers.get('Allow'), 'GET, HEAD, OPTIONS');
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
    }
  });

  it('keeps its contract for any sequence of requests', async () => {
    const methods = fc.constantFrom('GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'DELETE', 'PATCH');
    const paths = fc.oneof(
      fc.constantFrom(
        '/',
        '/station_status',
        '/station_status/',
        '//station_status',
        '/Station_Status',
        '/station_status.json',
        '/%2e%2e/station_status',
        '/index.html'
      ),
      fc.webPath()
    );
    const queries = fc.oneof(
      fc.constant(''),
      fc.webQueryParameters().map((q) => '?' + q)
    );
    const call = fc.record({ method: methods, path: paths, query: queries });

    await fc.assert(
      fc.asyncProperty(fc.array(call, { minLength: 1, maxLength: 12 }), async (calls) => {
        const cache = memoryCache();
        let upstream = 0;
        const deps = {
          cache,
          fetch: async () => {
            upstream += 1;
            return new Response(UPSTREAM_FEED);
          }
        };
        const pending = [];
        const ctx = { waitUntil: (p) => pending.push(p) };

        await quietly(async () => {
          for (const { method, path, query } of calls) {
            const request = new Request('https://w.test' + path + query, { method });
            const route = new URL(request.url).pathname;
            const response = await handle(request, ctx, deps);
            await Promise.all(pending);
            const h = response.headers;

            assert.equal(
              h.get('Access-Control-Allow-Origin'),
              'https://cascadiacollections.github.io'
            );
            assert.equal(h.get('Vary'), 'Origin');
            if (method === 'OPTIONS') {
              assert.equal(response.status, 204);
            } else if (method !== 'GET' && method !== 'HEAD') {
              assert.equal(response.status, 405);
              assert.equal(h.get('Allow'), 'GET, HEAD, OPTIONS');
              assert.equal(h.get('Cache-Control'), 'no-store');
            } else if (route !== '/' && route !== '/station_status') {
              assert.equal(response.status, 404, route);
              assert.equal(h.get('Cache-Control'), 'no-store');
            } else {
              assert.equal(response.status, 200);
              assert.equal(h.get('Cache-Control'), 'public, max-age=60');
              assert.match(h.get('Content-Type'), /^application\/json/);
              const body = await response.text();
              if (method === 'HEAD') assert.equal(body, '');
              else assert.deepEqual(JSON.parse(body).s, [[1, 1, 0, 2, 1]]);
            }
          }
        });
        // One colo, one feed: the first GET or HEAD fills the cache for every
        // path and query after it.
        const served = calls.some(
          (c) =>
            (c.method === 'GET' || c.method === 'HEAD') &&
            ['/', '/station_status'].includes(new URL('https://w.test' + c.path).pathname)
        );
        assert.equal(upstream, served ? 1 : 0);
      }),
      PROPS
    );
  });
});
