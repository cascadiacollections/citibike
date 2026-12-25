/**
 * Fuzz tests over the committed station snapshot (site/data/stations.json).
 * The snapshot is turned back into the two GBFS station feeds, then mutated:
 * stations dropped, duplicated or added, fields set to hostile values, and
 * numbers spelled 1e400 in the body. Every reader of those feeds must keep
 * its contract: the promise API, the 2.x callback API, the snapshot writer,
 * the Worker's compactStatus() and the page's readers.
 *
 * Also a model-based check of the feed cache against requests that start and
 * finish in any order, and properties of the page's pure helpers.
 *
 * Runner: node:test. Assertions: node:assert/strict. Generator: fast-check.
 * FC_RUNS raises the number of cases (default 100). FC_STATIONS sets how many
 * snapshot stations each case starts from (default 60, at most all of them).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as fc from 'fast-check';

import Citibike from '../lib/citibike.js';
import snapshotScript from '../scripts/snapshot-stations.js';
import { compactStatus } from '../worker/src/index.js';
import { decodeStations, totals } from '../site/assets/stations.js';
import { bikeDeltas } from '../site/assets/diff.js';

const RUNS = Number(process.env.FC_RUNS || 100);
const SNAPSHOT = JSON.parse(
  fs.readFileSync(new URL('../site/data/stations.json', import.meta.url), 'utf8')
);
const ALL = decodeStations(SNAPSHOT);
const WINDOW = Math.min(ALL.length, Number(process.env.FC_STATIONS || 60));
const BASE = 'https://feeds.test/gbfs/en';
const INF = '__1e400__';
const COUNT_MAX = 2147483647;

/** The two GBFS feeds that would have produced these snapshot stations. */
function feedsFor(stations) {
  return {
    info: {
      last_updated: 1761955230,
      ttl: 60,
      data: {
        stations: stations.map((s) => ({
          station_id: 'id-' + s.id,
          name: s.name,
          short_name: String(s.id),
          lat: s.lat,
          lon: s.lon,
          capacity: s.bikes + s.docks
        }))
      }
    },
    status: {
      last_updated: 1761955230,
      ttl: 60,
      data: {
        stations: stations.map((s) => ({
          station_id: 'id-' + s.id,
          legacy_id: typeof s.id === 'number' ? String(s.id) : undefined,
          num_bikes_available: s.bikes,
          num_ebikes_available: s.ebikes,
          num_docks_available: s.docks,
          is_installed: s.active ? 1 : 0,
          is_renting: s.active ? 1 : 0,
          is_returning: 1,
          last_reported: 1761955200
        }))
      }
    }
  };
}

// JSON.stringify writes Infinity as null, so 1e400 goes in as a marker string.
function text(body) {
  return JSON.stringify(body)
    .split('"' + INF + '"')
    .join('1e400');
}

function clientFor(info, status) {
  return new Citibike({
    restBase: BASE,
    fetch: async (url) => new Response(url.endsWith('/station_information.json') ? info : status)
  });
}

/** Resolves with the one value a 2.x method calls back with; fails if it calls back twice. */
function calledOnce(invoke) {
  return new Promise((resolve, reject) => {
    let calls = 0;
    let value;
    invoke((data) => {
      calls += 1;
      value = data;
    });
    // Callbacks run in a microtask after the result; give a repeat time to show.
    setTimeout(() => {
      if (calls === 1) resolve(value);
      else reject(new Error('callback ran ' + calls + ' times'));
    }, 5);
  });
}

const hostile = fc.constantFrom(
  { toString: 0 },
  [{ toString: 0 }],
  { valueOf: 0, toString: 0 },
  INF,
  '-' + INF,
  null,
  true,
  '',
  '5',
  -1,
  2.5,
  1e21,
  4070,
  -181,
  '__proto__',
  'toString',
  []
);
const anyValue = fc.oneof(hostile, fc.jsonValue({ maxDepth: 1 }));

const infoFields = ['station_id', 'name', 'short_name', 'lat', 'lon', 'capacity', 'region_id'];
const statusFields = [
  'station_id',
  'legacy_id',
  'num_bikes_available',
  'num_ebikes_available',
  'num_docks_available',
  'num_bikes_disabled',
  'is_installed',
  'is_renting',
  'is_returning',
  'last_reported'
];

const mutation = fc.oneof(
  fc.record({
    op: fc.constant('set'),
    feed: fc.constantFrom('info', 'status'),
    at: fc.nat(),
    field: fc.constantFrom(...infoFields, ...statusFields),
    value: anyValue
  }),
  fc.record({ op: fc.constant('delete'), feed: fc.constantFrom('info', 'status'), at: fc.nat() }),
  fc.record({ op: fc.constant('drop'), feed: fc.constantFrom('info', 'status'), at: fc.nat() }),
  fc.record({ op: fc.constant('dup'), feed: fc.constantFrom('info', 'status'), at: fc.nat() }),
  fc.record({ op: fc.constant('swap'), feed: fc.constantFrom('info', 'status'), at: fc.nat() }),
  fc.record({
    op: fc.constant('entry'),
    feed: fc.constantFrom('info', 'status'),
    at: fc.nat(),
    value: anyValue
  }),
  fc.record({
    op: fc.constant('top'),
    feed: fc.constantFrom('info', 'status'),
    field: fc.constantFrom('ttl', 'last_updated'),
    value: anyValue
  })
);

function mutate(feeds, mutations) {
  for (const m of mutations) {
    const list = feeds[m.feed].data.stations;
    if (m.op === 'top') {
      feeds[m.feed][m.field] = m.value;
      continue;
    }
    if (list.length === 0) continue;
    const i = m.at % list.length;
    const entry = list[i];
    if (m.op === 'set' && entry && typeof entry === 'object') entry[m.field] = m.value;
    else if (m.op === 'delete' && entry && typeof entry === 'object') delete entry[m.field];
    else if (m.op === 'drop') list.splice(i, 1);
    else if (m.op === 'dup') list.splice(i, 0, structuredClone(entry));
    else if (m.op === 'swap') list.splice(i, 1, list[(i + 1) % list.length], entry);
    else if (m.op === 'entry') list.splice(i, 1, m.value);
  }
  return feeds;
}

const snapshotCase = fc.record({
  start: fc.nat({ max: ALL.length - WINDOW }),
  mutations: fc.array(mutation, { maxLength: 12 })
});

describe('fuzz: mutated copies of the station snapshot', () => {
  it('an unmutated snapshot round-trips through stations() and buildRows()', async () => {
    const { info, status } = feedsFor(ALL);
    const client = clientFor(text(info), text(status));
    const stations = await client.stations();
    assert.equal(stations.length, ALL.length);
    // The snapshot itself was written by buildRows() from stations(), so
    // reading it back through the feeds must give the same rows.
    assert.deepEqual(snapshotScript.buildRows(stations), SNAPSHOT.stations);
    // And the Worker's rows for the same status feed match the snapshot ids
    // and counts that the page joins them against.
    const compact = compactStatus(JSON.parse(text(status)));
    const live = new Map(compact.s.map((row) => [row[0], row]));
    for (const s of ALL) {
      const id = typeof s.id === 'number' ? s.id : 'id-' + s.id;
      assert.deepEqual(live.get(id), [id, s.bikes, s.ebikes, s.docks, s.active ? 1 : 0]);
    }
  });

  it('every reader keeps its contract', async () => {
    await fc.assert(
      fc.asyncProperty(snapshotCase, async ({ start, mutations }) => {
        const feeds = mutate(feedsFor(ALL.slice(start, start + WINDOW)), mutations);
        const infoText = text(feeds.info);
        const statusText = text(feeds.status);
        const client = clientFor(infoText, statusText);

        // Promise API: stations or a CitibikeError, never anything else.
        let stations = null;
        try {
          stations = await client.stations();
        } catch (error) {
          assert.equal(error && error.name, 'CitibikeError', String(error && error.stack));
        }

        // 2.x API: one callback, ok exactly when stations() resolved.
        const legacy = await calledOnce((cb) => client.getStations(cb));
        assert.equal(legacy.ok, stations !== null, legacy.error);

        if (stations) {
          const infoIds = new Set(JSON.parse(infoText).data.stations.map((s) => s.station_id));
          const statusIds = new Set(JSON.parse(statusText).data.stations.map((s) => s.station_id));
          for (const s of stations) {
            assert.ok(infoIds.has(s.id) && statusIds.has(s.id), 'joined on both feeds');
            for (const field of [
              'bikesAvailable',
              'ebikesAvailable',
              'classicBikesAvailable',
              'docksAvailable',
              'bikesDisabled',
              'docksDisabled'
            ]) {
              assert.ok(Number.isFinite(s[field]), field + ' ' + s[field]);
            }
            assert.ok(s.classicBikesAvailable >= 0);
            assert.ok(s.legacyId === null || Number.isInteger(s.legacyId));
          }
          // The callback join covers the same stations (it walks status
          // order, the promise join walks information order).
          assert.deepEqual(
            new Set(legacy.results.map((s) => s.stationId)),
            new Set(stations.map((s) => s.id))
          );
          assert.ok(legacy.activeStations <= legacy.totalStations);
          for (const s of legacy.results) {
            for (const n of s.nearbyStations) assert.ok(Number.isFinite(n.distance));
            assert.ok(s.nearbyStations.length <= 5);
          }

          // nearest(): finite distances, nearest first, within the radius.
          const near = await client.nearest(
            { latitude: 40.73, longitude: -73.99 },
            { limit: 20, radius: 5000 }
          );
          for (let k = 0; k < near.length; k++) {
            assert.ok(Number.isFinite(near[k].distance) && near[k].distance <= 5000);
            if (k > 0) assert.ok(near[k - 1].distance <= near[k].distance);
          }

          // The snapshot writer refuses only a duplicate id, and whatever it
          // writes, the page reads back as finite coordinates in range.
          let rows = null;
          try {
            rows = snapshotScript.buildRows(stations);
          } catch (error) {
            assert.match(error.message, /^Duplicate station id /);
          }
          if (rows) {
            const decoded = decodeStations(
              JSON.parse(
                JSON.stringify({ lat0: SNAPSHOT.lat0, lon0: SNAPSHOT.lon0, stations: rows })
              )
            );
            for (const s of decoded) {
              assert.ok(Number.isFinite(s.lat) && Math.abs(s.lat) <= 90, String(s.lat));
              assert.ok(Number.isFinite(s.lon) && Math.abs(s.lon) <= 180, String(s.lon));
              assert.equal(typeof s.name, 'string');
            }
            const sum = totals(decoded);
            assert.ok(Number.isInteger(sum.bikes) && Number.isInteger(sum.ebikes));
          }
        } else {
          assert.ok(['EPAYLOAD', 'EPARSE'].includes(legacy.code), legacy.error);
        }

        // The Worker reads station_status on its own. Any feed with a
        // stations array becomes rows; one bad station never fails it.
        const parsed = JSON.parse(statusText);
        const compact = compactStatus(parsed);
        assert.ok(Number.isSafeInteger(compact.t) && compact.t >= 0);
        const ids = new Set();
        for (const row of compact.s) {
          assert.ok(Number.isFinite(row[0]) || (typeof row[0] === 'string' && row[0] !== ''));
          assert.ok(!ids.has(row[0]), 'unique id ' + row[0]);
          ids.add(row[0]);
          for (const n of row.slice(1, 4))
            assert.ok(Number.isInteger(n) && n >= 0 && n <= COUNT_MAX);
          assert.ok(row[4] === 0 || row[4] === 1);
        }
      }),
      { numRuns: RUNS }
    );
  });
});

function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('fuzz: the feed cache against requests finishing in any order', () => {
  // Each request answers with the order it started in. Whatever the order
  // they finish in, and whatever clearCache() and fresh calls happen between,
  // the cache never holds an answer older than one that finished after the
  // last clearCache().
  const op = fc.oneof(
    fc.record({ t: fc.constant('get'), fresh: fc.boolean(), abort: fc.boolean() }),
    fc.record({
      t: fc.constant('finish'),
      pick: fc.nat(),
      ok: fc.boolean(),
      ttl: fc.constantFrom(0, 60)
    }),
    fc.record({ t: fc.constant('clear') })
  );

  it('the cache never goes back to an older answer', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 30 }), async (ops) => {
        const open = [];
        let started = 0;
        let clears = 0;
        let newest = -1;
        const client = new Citibike({
          restBase: BASE,
          fetch: () => {
            const request = { v: started++, clears: clears };
            open.push(request);
            return new Promise((resolve) => {
              request.finish = (ok, ttl) => {
                if (ok && request.clears === clears) newest = Math.max(newest, request.v);
                resolve(
                  new Response(
                    JSON.stringify({ last_updated: 1, ttl: ttl, data: { v: request.v } }),
                    { status: ok ? 200 : 503 }
                  )
                );
              };
            });
          }
        });
        function check() {
          const hit = client._cache.get(BASE + '/a.json');
          if (hit) assert.ok(hit.value.data.v >= newest, hit.value.data.v + ' < ' + newest);
        }
        const calls = [];

        for (const o of ops) {
          if (o.t === 'get') {
            const controller = new AbortController();
            const call = client.feed('a', { fresh: o.fresh, signal: controller.signal });
            calls.push(call.catch((error) => assert.equal(error.name, 'CitibikeError')));
            if (o.abort) controller.abort();
          } else if (o.t === 'finish' && open.length > 0) {
            const [request] = open.splice(o.pick % open.length, 1);
            request.finish(o.ok, o.ttl);
          } else if (o.t === 'clear') {
            clears += 1;
            newest = -1;
            client.clearCache();
          }
          await settle();
          check();
        }
        while (open.length > 0) {
          open.shift().finish(true, 60);
          await settle();
          check();
        }
        await Promise.all(calls);
      }),
      { numRuns: RUNS }
    );
  });
});

describe('fuzz: page helpers', () => {
  const id = fc.oneof(
    fc.integer({ min: 1, max: 5000 }),
    fc.constantFrom('toString', '__proto__', 'constructor', 'valueOf', 'a', 'b')
  );
  const row = fc.tuple(
    id,
    fc.integer({ min: 0, max: 80 }),
    fc.integer({ min: 0, max: 80 }),
    fc.integer({ min: 0, max: 80 })
  );

  it('decodeStations() refuses a payload without a stations array', () => {
    for (const payload of [null, undefined, {}, { stations: {} }, 'stations']) {
      assert.throws(() => decodeStations(payload), { message: 'bad snapshot' });
    }
  });

  it('bikeDeltas() lists every changed row, biggest change first', async () => {
    await fc.assert(
      fc.property(
        fc.array(row, { maxLength: 30 }),
        fc.array(row, { maxLength: 30 }),
        (before, rows) => {
          const previous = {};
          for (const r of before) previous[r[0]] = r[1];
          // What the page's object really holds: "__proto__" is not stored.
          const known = new Map(Object.entries(previous));
          const out = bikeDeltas(previous, rows);
          for (let k = 0; k < out.length; k++) {
            const d = out[k];
            assert.ok(Number.isInteger(d.delta) && d.delta !== 0, JSON.stringify(d));
            assert.ok(known.has(String(d.id)), 'only stations seen before: ' + String(d.id));
            assert.equal(d.delta, d.bikes - known.get(String(d.id)));
            if (k > 0) assert.ok(Math.abs(out[k - 1].delta) >= Math.abs(d.delta));
          }
          const expected = rows.filter(
            (r) => known.has(String(r[0])) && known.get(String(r[0])) !== r[1]
          );
          assert.equal(out.length, expected.length);
        }
      ),
      { numRuns: RUNS }
    );
  });
});
