/**
 * Bug and test round of 2026-12-16 (evening): what a third-party feed can get
 * wrong after a 200, and the math at the edges of the sphere.
 *
 * - A 200 whose body is a feed but not a station feed was cached for its ttl,
 *   so every later call failed without asking the server again.
 * - A numeric station_id in one feed and a string in the other lost the
 *   station from the join, and `Station.id` came out as a number.
 * - The flags "false" and "0" are truthy, so `!!` listed a closed station as
 *   renting (library and Worker).
 * - Negative and fractional counts came through as served.
 *
 * Runner: node:test. Assertions: node:assert/strict. Generator: fast-check,
 * seeded: FC_SEED picks the seed and FC_RUNS the number of cases (default 100).
 * No network: every feed is an inline fixture behind a `fetch` option.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';

import Citibike from '../lib/citibike.js';
import { handle, compactStatus } from '../worker/src/index.js';

const SEED = Number(process.env.FC_SEED || 202612162);
const RUNS = Number(process.env.FC_RUNS || 100);
const PROPS = { seed: SEED, numRuns: RUNS };
const BASE = 'https://feeds.test/gbfs/en';
const EARTH_RADIUS_M = 6371008.8;

function feed(stations, ttl) {
  return { last_updated: 1765900000, ttl: ttl === undefined ? 60 : ttl, data: { stations } };
}

const INFO = feed([{ station_id: 'a', name: 'A', lat: 40.7, lon: -74 }]);
const STATUS = feed([
  {
    station_id: 'a',
    legacy_id: '72',
    num_bikes_available: 3,
    num_ebikes_available: 1,
    num_docks_available: 2,
    is_installed: 1,
    is_renting: 1,
    is_returning: 1,
    last_reported: 1765899990
  }
]);

/**
 * A client whose `fetch` answers from `answers[name]`: a body, or a function
 * that gets the call number for that feed and returns a body. Counts calls.
 */
function scripted(answers) {
  const calls = { station_information: 0, station_status: 0 };
  const c = new Citibike({
    restBase: BASE,
    fetch: async (url) => {
      const name = url.slice(BASE.length + 1).replace(/\.json$/, '');
      calls[name] = (calls[name] || 0) + 1;
      const reply = answers[name];
      const body = typeof reply === 'function' ? reply(calls[name]) : reply;
      return new Response(typeof body === 'string' ? body : JSON.stringify(body));
    }
  });
  return { client: c, calls };
}

function callback(invoke) {
  return new Promise((resolve) => invoke(resolve));
}

// ---------------------------------------------------------------------------
// Cache poisoning: a 200 that parses but is not a station feed.

// JSON objects with an object `data`, so fetchFeed() takes them as a feed and
// caches them, that are still not a station feed. ttl up to a day.
const notStationFeed = fc
  .tuple(
    fc.oneof(
      fc.constant({}),
      fc.constant([]),
      fc.record({ stations: fc.oneof(fc.constant(null), fc.string(), fc.integer(), fc.object()) }),
      fc.record({
        stations: fc
          .array(fc.oneof(fc.constant(null), fc.integer(), fc.string(), fc.array(fc.nat())), {
            minLength: 1,
            maxLength: 3
          })
          .map((bad) => [STATUS.data.stations[0]].concat(bad))
      })
    ),
    fc.integer({ min: 1, max: 86400 })
  )
  .map(([data, ttl]) => ({ last_updated: 1765900000, ttl, data }));

describe('a malformed station feed is not cached', () => {
  it('stations() asks again after an EPAYLOAD and gets the good feed', async () => {
    const { client, calls } = scripted({
      station_information: INFO,
      station_status: (n) => (n === 1 ? { ttl: 3600, data: {} } : STATUS)
    });
    await assert.rejects(client.stations(), { code: 'EPAYLOAD' });
    const stations = await client.stations();
    assert.equal(stations.length, 1);
    assert.equal(calls.station_status, 2);
    // The good answer is cached as before.
    await client.stations();
    assert.equal(calls.station_status, 2);
  });

  it('holds for any bad body, either feed, and every reader', async () => {
    await fc.assert(
      fc.asyncProperty(
        notStationFeed,
        fc.constantFrom('station_information', 'station_status'),
        fc.constantFrom('stations', 'feed', 'getStations', 'rawFeed'),
        async (bad, which, reader) => {
          const good = { station_information: INFO, station_status: STATUS };
          const { client, calls } = scripted(
            Object.assign({}, good, { [which]: (n) => (n === 1 ? bad : good[which]) })
          );
          // `rawFeed` reads the same URL through the generic feed() path,
          // which does not check the shape and so caches the body.
          if (reader === 'rawFeed') await client.feed('/' + which + '.json');
          if (reader === 'getStations') {
            const first = await callback((cb) => client.getStations(cb));
            assert.equal(first.ok, false);
            assert.equal(first.code, 'EPAYLOAD');
            const second = await callback((cb) => client.getStations(cb));
            assert.equal(second.ok, true, second.error);
          } else if (reader === 'feed') {
            await assert.rejects(client.feed(which), { code: 'EPAYLOAD' });
            const again = await client.feed(which);
            assert.ok(Array.isArray(again.data.stations));
          } else {
            await assert.rejects(client.stations(), { code: 'EPAYLOAD' });
            assert.equal((await client.stations()).length, 1);
          }
          assert.equal(calls[which], 2, 'one request for the bad body, one more after it');
        }
      ),
      PROPS
    );
  });

  it('does not drop a newer good answer that replaced the bad one', async () => {
    // Two callers share the bad request; a `fresh` call lands the good feed
    // before the first caller's check runs. The check evicts only its own body.
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let n = 0;
    const c = new Citibike({
      restBase: BASE,
      fetch: async (url) => {
        if (url.endsWith('station_information.json')) return new Response(JSON.stringify(INFO));
        n++;
        if (n === 1) {
          await gate;
          return new Response(JSON.stringify({ ttl: 600, data: {} }));
        }
        return new Response(JSON.stringify(STATUS));
      }
    });
    const first = c.stations();
    assert.equal((await c.stations({ fresh: true })).length, 1);
    release();
    await assert.rejects(first, { code: 'EPAYLOAD' });
    assert.equal((await c.stations()).length, 1);
    assert.equal(n, 2, 'the good answer is still cached');
  });

  it('an aborted station feed request does not poison the cache with a malformed body', async () => {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let n = 0;
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const c = new Citibike({
        restBase: BASE,
        fetch: async (url) => {
          if (url.endsWith('station_information.json')) return new Response(JSON.stringify(INFO));
          n++;
          if (n === 1) {
            await gate;
            return new Response(JSON.stringify({ ttl: 3600, data: {} }));
          }
          return new Response(JSON.stringify(STATUS));
        }
      });
      const controller = new AbortController();
      const first = c.stations({ signal: controller.signal });
      controller.abort();
      await assert.rejects(first, { code: 'EABORTED' });

      release();
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal((await c.stations()).length, 1);
      assert.equal(n, 2, 'subsequent call fetches fresh data instead of hitting a poisoned cache');
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('a fresh request with a malformed station feed preserves a valid cached feed', async () => {
    let n = 0;
    const c = new Citibike({
      restBase: BASE,
      fetch: async (url) => {
        if (url.endsWith('station_information.json')) return new Response(JSON.stringify(INFO));
        n++;
        if (n === 1) return new Response(JSON.stringify(STATUS));
        return new Response(JSON.stringify({ ttl: 3600, data: {} }));
      }
    });

    assert.equal((await c.stations()).length, 1);
    await assert.rejects(c.stations({ fresh: true }), { code: 'EPAYLOAD' });
    assert.equal((await c.stations()).length, 1);
    assert.equal(n, 2, 'the prior valid cached feed is still served');
  });
});

// ---------------------------------------------------------------------------
// Ids, flags and counts as a third party may spell them.

describe('numeric station ids', () => {
  it('join with their string spelling, and station() finds them', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(fc.integer({ min: 0, max: 1e9 }), { minLength: 1, maxLength: 20 }),
        fc.constantFrom('info', 'status', 'both'),
        async (ids, numeric) => {
          const spell = (feedName, id) =>
            numeric === 'both' || numeric === feedName ? id : String(id);
          const { client } = scripted({
            station_information: feed(
              ids.map((id) => ({
                station_id: spell('info', id),
                name: 'S' + id,
                lat: 40,
                lon: -74
              }))
            ),
            station_status: feed(
              ids.map((id) => ({
                station_id: spell('status', id),
                num_bikes_available: 1,
                num_docks_available: 1,
                is_installed: true,
                is_renting: true,
                is_returning: true,
                last_reported: 1
              }))
            )
          });
          const stations = await client.stations();
          assert.deepEqual(
            stations.map((s) => s.id),
            ids.map(String)
          );
          const found = await client.station(ids[0]);
          assert.ok(found && found.id === String(ids[0]));

          const legacy = await callback((cb) => client.getStations(cb));
          assert.equal(legacy.ok, true);
          assert.deepEqual(
            legacy.results.map((s) => s.stationId),
            ids.map(String)
          );
          assert.ok(legacy.results.every((s) => typeof s.label === 'string'));
        }
      ),
      PROPS
    );
  });
});

// Values a feed may put where a flag or a count belongs.
const odd = fc.oneof(
  fc.constantFrom(true, false, 1, 0, -1, 2, '1', '0', 'true', 'false', '', 'yes', null, NaN),
  fc.constantFrom([], [0], {}, { toString: 0 }, -0, 0.5, -3.5, 2 ** 31, Number.MAX_VALUE),
  fc.integer({ min: -1000, max: 1000 }),
  fc.double(),
  fc.string({ maxLength: 4 }),
  fc.constant(undefined)
);

const statusEntry = fc.record({
  num_bikes_available: odd,
  num_ebikes_available: odd,
  num_docks_available: odd,
  num_bikes_disabled: odd,
  num_docks_disabled: odd,
  is_installed: odd,
  is_renting: odd,
  is_returning: odd
});

const isFlag = (v) => v === true || v === 1;
const isWholeCount = (v) => Number.isInteger(v) && v >= 0 && !Object.is(v, -0);

describe('flags and counts', () => {
  it('only true and 1 are true; counts are whole and not negative; both APIs agree', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(statusEntry, { minLength: 1, maxLength: 8 }), async (entries) => {
        const status = feed(
          entries.map((e, i) => Object.assign({ station_id: 's' + i, legacy_id: String(i) }, e))
        );
        const info = feed(
          entries.map((e, i) => ({ station_id: 's' + i, name: 'S' + i, lat: 40, lon: -74 }))
        );
        const { client } = scripted({ station_information: info, station_status: status });
        const stations = await client.stations();
        const legacy = await callback((cb) => client.getStations(cb));
        assert.equal(legacy.ok, true);
        const rows = compactStatus(status).s;

        entries.forEach((e, i) => {
          const s = stations[i];
          assert.equal(s.isInstalled, isFlag(e.is_installed));
          assert.equal(s.isRenting, isFlag(e.is_renting));
          assert.equal(s.isReturning, isFlag(e.is_returning));
          for (const k of [
            'bikesAvailable',
            'ebikesAvailable',
            'classicBikesAvailable',
            'docksAvailable',
            'bikesDisabled',
            'docksDisabled'
          ]) {
            assert.ok(isWholeCount(s[k]), k + ' = ' + String(s[k]));
          }
          assert.equal(s.classicBikesAvailable, Math.max(0, s.bikesAvailable - s.ebikesAvailable));

          const l = legacy.results[i];
          assert.equal(l.status, s.isInstalled && s.isRenting ? 'Active' : 'Not In Service');
          assert.equal(l.availableBikes, s.bikesAvailable);
          assert.equal(l.availableEbikes, s.ebikesAvailable);
          assert.equal(l.availableDocks, s.docksAvailable);

          // The Worker's row for the same entry agrees on "active".
          const row = rows.find((r) => r[0] === i);
          assert.equal(row[4], s.isInstalled && s.isRenting ? 1 : 0);
        });
        assert.equal(
          legacy.activeStations,
          stations.filter((s) => s.isInstalled && s.isRenting).length
        );
      }),
      PROPS
    );
  });

  it('nearest({ available }) skips a station whose flags are the strings "false" and "0"', async () => {
    const { client } = scripted({
      station_information: INFO,
      station_status: feed([
        Object.assign({}, STATUS.data.stations[0], {
          is_installed: 'false',
          is_renting: '0',
          is_returning: 'false'
        })
      ])
    });
    const point = { latitude: 40.7, longitude: -74 };
    assert.deepEqual(await client.nearest(point, { available: 'bikes' }), []);
    assert.deepEqual(await client.nearest(point, { available: 'docks', fresh: true }), []);
    assert.equal((await client.nearest(point)).length, 1);
  });
});

// ---------------------------------------------------------------------------
// The Worker: whatever the upstream says, only a good feed is cached.

const upstreamAnswer = fc.constantFrom(
  'throw',
  '500',
  '200 html',
  '200 empty',
  '200 json not feed',
  '200 bad stations',
  '200 good'
);

function answer(kind) {
  if (kind === 'throw') throw new TypeError('fetch failed');
  if (kind === '500') return new Response('{"data":{"stations":[]}}', { status: 500 });
  if (kind === '200 html') return new Response('<html>maintenance</html>');
  if (kind === '200 empty') return new Response('');
  if (kind === '200 json not feed') return new Response('{"error":"rate limited"}');
  if (kind === '200 bad stations') return new Response('{"ttl":60,"data":{"stations":{}}}');
  return new Response(JSON.stringify(STATUS));
}

describe('Worker cache', () => {
  it('stores only good answers and asks upstream again after every failure', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(upstreamAnswer, { minLength: 1, maxLength: 8 }),
        fc.array(fc.constantFrom('GET', 'HEAD'), { minLength: 8, maxLength: 8 }),
        async (answers, methods) => {
          const store = new Map();
          const cache = {
            match: async (req) => (store.has(req.url) ? store.get(req.url).clone() : undefined),
            put: async (req, res) => {
              store.set(req.url, res);
            }
          };
          let upstreamCalls = 0;
          const pending = [];
          const ctx = { waitUntil: (p) => pending.push(p) };
          const log = console.log;
          const error = console.error;
          console.log = () => {};
          console.error = () => {};
          try {
            let cachedGood = false;
            for (let i = 0; i < answers.length; i++) {
              const kind = answers[i];
              const res = await handle(
                new Request('https://worker.test/station_status', { method: methods[i] }),
                ctx,
                {
                  cache,
                  fetch: async () => {
                    upstreamCalls++;
                    return answer(kind);
                  }
                }
              );
              await Promise.all(pending);
              if (cachedGood) {
                assert.equal(res.status, 200, 'served from the cache');
                continue;
              }
              assert.equal(upstreamCalls, i + 1, 'a request after a failure goes upstream');
              if (kind === '200 good') {
                assert.equal(res.status, 200);
                cachedGood = true;
              } else {
                assert.equal(res.status, 502, kind);
                assert.equal(res.headers.get('cache-control'), 'no-store');
                assert.equal(store.size, 0, kind + ' must not be cached');
              }
              assert.equal(
                res.headers.get('access-control-allow-origin'),
                'https://cascadiacollections.github.io'
              );
            }
          } finally {
            console.log = log;
            console.error = error;
          }
        }
      ),
      PROPS
    );
  });

  it('marks a station with string flags inactive', () => {
    const rows = compactStatus(
      feed([
        { station_id: 'a', legacy_id: '1', is_installed: 'false', is_renting: '0' },
        { station_id: 'b', legacy_id: '2', is_installed: 1, is_renting: true },
        { station_id: 'c', legacy_id: '3', is_installed: '1', is_renting: 'true' }
      ])
    ).s;
    assert.deepEqual(
      rows.map((r) => r[4]),
      [0, 1, 0]
    );
  });
});

// ---------------------------------------------------------------------------
// Distance and nearest-station math at the edges.

describe('distance at the edges', () => {
  it('is near zero across the antimeridian and between points at a pole', async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: -89.9, max: 89.9, noNaN: true }),
        fc.double({ min: -180, max: 180, noNaN: true }),
        (lat, lon) => {
          const across = Citibike.distance(
            { latitude: lat, longitude: 180 },
            { latitude: lat, longitude: -180 }
          );
          assert.ok(across < 1e-6, String(across));
          for (const pole of [90, -90]) {
            const d = Citibike.distance(
              { latitude: pole, longitude: lon },
              { latitude: pole, longitude: 0 }
            );
            assert.ok(d < 1e-3, String(d));
          }
          const half = Citibike.distance(
            { latitude: 90, longitude: lon },
            { latitude: -90, longitude: lon }
          );
          assert.ok(Math.abs(half - Math.PI * EARTH_RADIUS_M) < 1e-3);
        }
      ),
      PROPS
    );
  });

  it('rejects NaN, infinities, out-of-range and non-number coordinates', () => {
    const bad = [NaN, Infinity, -Infinity, -180.5, '40', null, undefined, {}, [40]];
    for (const v of bad.concat(90.000001, -90.5)) {
      assert.throws(
        () => Citibike.distance({ latitude: v, longitude: 0 }, { lat: 0, lon: 0 }),
        TypeError
      );
    }
    for (const v of bad.concat(180.000001)) {
      assert.throws(
        () => Citibike.distance({ lat: 0, lon: 0 }, { latitude: 0, longitude: v }),
        TypeError
      );
    }
  });

  it('nearest() rejects bad limits and radii before any request', async () => {
    const { client, calls } = scripted({ station_information: INFO, station_status: STATUS });
    const p = { latitude: 40.7, longitude: -74 };
    for (const limit of [0, -1, 1.5, NaN, Infinity, '5', true]) {
      await assert.rejects(client.nearest(p, { limit }), TypeError);
    }
    for (const radius of [-1, NaN, '100', -Infinity]) {
      await assert.rejects(client.nearest(p, { radius }), TypeError);
    }
    await assert.rejects(client.nearest({ latitude: NaN, longitude: 0 }), TypeError);
    assert.equal(calls.station_status, 0);
    // A huge whole limit and an infinite radius are fine.
    const all = await client.nearest(p, { limit: Number.MAX_SAFE_INTEGER, radius: Infinity });
    assert.equal(all.length, 1);
    assert.equal(all[0].distance, 0);
  });
});

// ---------------------------------------------------------------------------
// Byte-level fuzz loop over the recorded fixtures: truncate, delete, insert
// and replace characters (seeded), then feed the result to every reader.

const FIXTURES = new URL('./fixtures/', import.meta.url);
const fs = await import('node:fs');
const RAW_INFO = fs.readFileSync(new URL('station_information.json', FIXTURES), 'utf8');
const RAW_STATUS = fs.readFileSync(new URL('station_status.json', FIXTURES), 'utf8');

/** mulberry32: a small seeded PRNG, so a failing iteration replays. */
function prng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOKENS = [
  '"',
  ',',
  '{',
  '}',
  '[',
  ']',
  ':',
  'null',
  'true',
  '"0"',
  '-1',
  '1e400',
  '0.5',
  '"x"',
  ' '
];

function mutate(text, rand) {
  let out = text;
  const edits = 1 + Math.floor(rand() * 4);
  for (let k = 0; k < edits; k++) {
    const at = Math.floor(rand() * (out.length + 1));
    const op = Math.floor(rand() * 4);
    const token = TOKENS[Math.floor(rand() * TOKENS.length)];
    if (op === 0) out = out.slice(0, at);
    else if (op === 1) out = out.slice(0, at) + out.slice(at + 1 + Math.floor(rand() * 8));
    else if (op === 2) out = out.slice(0, at) + token + out.slice(at);
    else out = out.slice(0, at) + token + out.slice(at + token.length);
  }
  return out;
}

describe('fuzz loop over the fixtures', () => {
  it('every reader resolves, or fails with its documented error', async () => {
    const rand = prng(SEED);
    const log = console.log;
    const error = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      for (let i = 0; i < RUNS * 5; i++) {
        const info = rand() < 0.5 ? mutate(RAW_INFO, rand) : RAW_INFO;
        const status = mutate(RAW_STATUS, rand);
        const where = 'iteration ' + i + ' (FC_SEED=' + SEED + ')';
        const { client } = scripted({ station_information: info, station_status: status });

        try {
          const stations = await client.stations();
          for (const s of stations) {
            assert.equal(typeof s.id, 'string', where);
            assert.ok(isWholeCount(s.bikesAvailable) && isWholeCount(s.docksAvailable), where);
            assert.equal(typeof s.isRenting, 'boolean', where);
          }
        } catch (e) {
          assert.equal(e && e.name, 'CitibikeError', where + ': ' + (e && e.stack));
        }

        const legacy = await callback((cb) => client.getStations({ updateOnly: rand() < 0.3 }, cb));
        if (!legacy.ok) assert.ok(['EPARSE', 'EPAYLOAD'].includes(legacy.code), where);

        let parsed;
        try {
          parsed = JSON.parse(status);
        } catch {
          parsed = undefined;
        }
        if (parsed !== undefined) {
          try {
            const compact = compactStatus(parsed);
            for (const row of compact.s) {
              assert.equal(row.length, 5, where);
              assert.ok(row.slice(1).every(isWholeCount), where);
              assert.ok(row[4] === 0 || row[4] === 1, where);
            }
          } catch (e) {
            assert.equal(e.message, 'Unexpected station_status payload', where);
          }
        }

        const res = await handle(
          new Request('https://worker.test/station_status'),
          { waitUntil() {} },
          {
            cache: { match: async () => undefined, put: async () => {} },
            fetch: async () => new Response(status)
          }
        );
        assert.ok(res.status === 200 || res.status === 502, where);
        if (res.status === 502) assert.equal(res.headers.get('cache-control'), 'no-store', where);
      }
    } finally {
      console.log = log;
      console.error = error;
    }
  });
});

// ---------------------------------------------------------------------------
// The snapshot writer reads the same counts.

describe('snapshot rows', () => {
  it('keep every count between 0 and 2^31 - 1 instead of wrapping', async () => {
    const { default: script } = await import('../scripts/snapshot-stations.js');
    const huge = fc.oneof(
      fc.constantFrom(2 ** 31, 3e9, 2 ** 32 + 5, 1e20, Number.MAX_VALUE, -1, -3e9, 0.5),
      fc.double({ noNaN: false }),
      fc.integer()
    );
    await fc.assert(
      fc.property(huge, huge, huge, (bikes, ebikes, docks) => {
        const [row] = script.buildRows([
          {
            id: 'a',
            legacyId: 1,
            name: 'A',
            latitude: 40.7,
            longitude: -74,
            bikesAvailable: bikes,
            ebikesAvailable: ebikes,
            docksAvailable: docks,
            isInstalled: true,
            isRenting: true
          }
        ]);
        for (const n of row.slice(4, 7)) {
          assert.ok(Number.isInteger(n) && n >= 0 && n <= 2147483647, String(n));
        }
      }),
      PROPS
    );
    const [row] = script.buildRows([
      {
        id: 'a',
        legacyId: 1,
        name: 'A',
        latitude: 40.7,
        longitude: -74,
        bikesAvailable: 3e9,
        ebikesAvailable: 2,
        docksAvailable: 2 ** 32 + 5,
        isInstalled: true,
        isRenting: true
      }
    ]);
    assert.deepEqual(row.slice(4, 7), [2147483647, 2, 2147483647]);
  });
});
