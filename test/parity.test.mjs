/**
 * Bug-hunting round of 2026-12-18: the two APIs against each other, the URLs
 * the client builds, and error responses on a real socket.
 *
 * - A `restBase` ending in a slash requested "…/en//station_status.json".
 *   Citi Bike's and Lyft's hosts answer that with 403, so every call failed.
 * - An error status was reported only after its body had been read: a 503
 *   whose body stalled became ETIMEDOUT after the whole timeout, and one cut
 *   short became ENETWORK. Neither carried the status.
 * - A station listed twice in a feed came out twice: from stations() for
 *   station_information, from getStations() for station_status, where it was
 *   also counted twice and named among its own nearbyStations.
 * - station(id) returned the first station matching on any of id, legacy id
 *   or short name, so a short name hid another station's id, and station("")
 *   returned the first station with an empty short name.
 * - get(url, params) appended the parameters after a "#fragment", where they
 *   are never sent.
 *
 * Runner: node:test. Assertions: node:assert/strict. Generator: fast-check,
 * seeded: FC_SEED picks the seed and FC_RUNS the number of cases (default 100).
 * No network: feeds come from a `fetch` option or a server on a loopback port.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import querystring from 'node:querystring';
import * as fc from 'fast-check';

import Citibike from '../lib/citibike.js';

const SEED = Number(process.env.FC_SEED || 20261218);
const RUNS = Number(process.env.FC_RUNS || 100);
const PROPS = { seed: SEED, numRuns: RUNS };
const BASE = 'https://feeds.test/gbfs/en';

function feed(stations) {
  return { last_updated: 1761955230, ttl: 60, version: '2.3', data: { stations: stations } };
}

/** A client whose two station feeds are the given values, and the URLs it asked for. */
function clientFor(info, status, options) {
  const requested = [];
  const client = new Citibike(
    Object.assign(
      {
        restBase: BASE,
        fetch: (url) => {
          requested.push(url);
          const body = String(url).includes('station_status') ? status : info;
          return Promise.resolve(new Response(JSON.stringify(body)));
        }
      },
      options
    )
  );
  return { client: client, requested: requested };
}

/** The one value a 2.x method calls back with. */
function called(invoke) {
  return new Promise((resolve) => {
    invoke(resolve);
  });
}

/** The entry that counts for each id: the last one, in the place of the first. */
function lastById(entries) {
  const byId = new Map();
  entries.forEach((entry) => byId.set(String(entry.station_id), entry));
  return byId;
}

// A small pool, so ids repeat within a feed and overlap between the two.
// 72 and "72" are one station: ids are read as strings.
const stationId = fc.constantFrom('a', 'b', 'c', 'd', '72', 72, 'e5f0-uuid');
const flag = fc.constantFrom(true, false, 1, 0);
const infoEntry = fc.record({
  station_id: stationId,
  name: fc.string({ maxLength: 8 }),
  short_name: fc.constantFrom('', 'a', '72', '6926.01', 'JC013'),
  lat: fc.double({ min: 40.6, max: 40.9, noNaN: true }),
  lon: fc.double({ min: -74.1, max: -73.8, noNaN: true }),
  capacity: fc.nat({ max: 80 })
});
const statusEntry = fc.record({
  station_id: stationId,
  num_bikes_available: fc.nat({ max: 40 }),
  num_ebikes_available: fc.nat({ max: 40 }),
  num_docks_available: fc.nat({ max: 40 }),
  is_installed: flag,
  is_renting: flag,
  is_returning: flag,
  last_reported: fc.nat()
});
const feedPair = fc.record({
  info: fc.array(infoEntry, { maxLength: 12 }),
  status: fc.array(statusEntry, { maxLength: 12 })
});

describe('stations() and getStations() on the same feeds', () => {
  it('list each station once, with the last entry for its id', async () => {
    await fc.assert(
      fc.asyncProperty(feedPair, async ({ info, status }) => {
        const infoById = lastById(info);
        const statusById = lastById(status);
        const expected = [...infoById.keys()].filter((key) => statusById.has(key));

        const stations = await clientFor(feed(info), feed(status)).client.stations();
        assert.deepEqual(
          stations.map((s) => s.id),
          expected,
          'stations() lists each joined id once, in station_information order'
        );
        stations.forEach((s) => {
          const meta = infoById.get(s.id);
          const st = statusById.get(s.id);
          assert.equal(s.name, meta.name);
          assert.equal(s.capacity, meta.capacity);
          assert.equal(s.bikesAvailable, st.num_bikes_available);
          assert.equal(s.docksAvailable, st.num_docks_available);
          assert.equal(s.lastReported, st.last_reported);
        });

        const { client } = clientFor(feed(info), feed(status));
        const legacy = await called((cb) => client.getStations(cb));
        assert.equal(legacy.ok, true);
        assert.deepEqual(
          legacy.results.map((s) => s.stationId),
          [...statusById.keys()].filter((key) => infoById.has(key)),
          'getStations() lists each joined id once, in station_status order'
        );
        assert.equal(legacy.totalStations, stations.length);
        assert.equal(
          legacy.activeStations,
          stations.filter((s) => s.isInstalled && s.isRenting).length
        );
        legacy.results.forEach((s) => {
          const twin = stations.find((other) => other.id === s.stationId);
          assert.equal(s.label, twin.name);
          assert.equal(s.availableBikes, twin.bikesAvailable);
          assert.equal(s.availableEbikes, twin.ebikesAvailable);
          assert.equal(s.availableDocks, twin.docksAvailable);
          assert.equal(s.lastReported, twin.lastReported);
          assert.equal(s.status === 'Active', twin.isInstalled && twin.isRenting);
          // Its neighbours are the other stations: never itself, never one twice.
          const near = s.nearbyStations.map((n) => n.id);
          assert.ok(!near.includes(s.id), JSON.stringify(near));
          assert.equal(new Set(near).size, near.length, JSON.stringify(near));
          assert.equal(near.length, Math.min(5, stations.length - 1));
        });

        const live = await called((cb) => client.getStations({ updateOnly: true }, cb));
        assert.deepEqual(
          live.results.map((s) => [s.stationId, s.availableBikes]),
          [...statusById].map(([key, st]) => [key, st.num_bikes_available])
        );
        assert.equal(live.totalStations, statusById.size);
      }),
      PROPS
    );
  });

  it('keep status entries that have no id in the availability-only result', async () => {
    const status = [
      { num_bikes_available: 1, is_installed: 1, is_renting: 1 },
      { station_id: null, num_bikes_available: 2 },
      { station_id: 'a', num_bikes_available: 3 },
      { station_id: 'a', num_bikes_available: 4 }
    ];
    const { client } = clientFor(feed([]), feed(status));
    const live = await called((cb) => client.getStations({ updateOnly: true }, cb));
    assert.deepEqual(
      live.results.map((s) => s.availableBikes),
      [1, 2, 4]
    );
    assert.equal(live.activeStations, 1);
  });

  it('station(id) finds every station stations() lists, by its own id', async () => {
    await fc.assert(
      fc.asyncProperty(feedPair, async ({ info, status }) => {
        const { client } = clientFor(feed(info), feed(status));
        const stations = await client.stations();
        for (const s of stations) {
          const found = await client.station(s.id);
          assert.equal(found && found.id, s.id, 'station(' + JSON.stringify(s.id) + ')');
        }
        assert.equal(await client.station(''), null, 'an empty id names no station');
      }),
      PROPS
    );
  });

  it('station(id) prefers the id, then the legacy id, then the short name', async () => {
    const live = { num_bikes_available: 1, num_docks_available: 1 };
    const info = [
      { station_id: 'first', name: 'Short name 72', short_name: '72', lat: 40.7, lon: -74 },
      { station_id: 'second', name: 'Legacy 72', short_name: '', lat: 40.7, lon: -74 },
      { station_id: '72', name: 'Id 72', short_name: 'x', lat: 40.7, lon: -74 },
      { station_id: 'fourth', name: 'Short name 9', short_name: '9', lat: 40.7, lon: -74 },
      { station_id: 'fifth', name: 'Legacy 9', short_name: 'y', lat: 40.7, lon: -74 }
    ];
    const status = [
      Object.assign({ station_id: 'first' }, live),
      Object.assign({ station_id: 'second', legacy_id: '72' }, live),
      Object.assign({ station_id: '72' }, live),
      Object.assign({ station_id: 'fourth' }, live),
      Object.assign({ station_id: 'fifth', legacy_id: '9' }, live)
    ];
    const { client } = clientFor(feed(info), feed(status));
    assert.equal((await client.station('72')).name, 'Id 72');
    assert.equal((await client.station(72)).name, 'Id 72');
    assert.equal((await client.station(9)).name, 'Legacy 9');
    assert.equal((await client.station('x')).name, 'Id 72');
    assert.equal(await client.station(''), null);
  });
});

describe('the URLs the client asks for', () => {
  it('are the same whether or not restBase ends in a slash', async () => {
    await fc.assert(
      fc.asyncProperty(fc.nat({ max: 4 }), async (slashes) => {
        const { client, requested } = clientFor(feed([]), feed([]), {
          restBase: BASE + '/'.repeat(slashes),
          cache: false
        });
        await client.stations();
        await client.feed('system_alerts');
        await client.feed('/system_regions.json');
        await called((cb) => client.getStations(cb));
        await called((cb) => client.get('/gbfs.json', cb));
        await called((cb) => client.get('/gbfs.json', { a: 1 }, cb));
        assert.deepEqual(requested, [
          BASE + '/station_information.json',
          BASE + '/station_status.json',
          BASE + '/system_alerts.json',
          BASE + '/system_regions.json',
          BASE + '/station_status.json',
          BASE + '/station_information.json',
          BASE + '/gbfs.json',
          BASE + '/gbfs.json?a=1'
        ]);
      }),
      PROPS
    );
  });

  it('pass a restBase that is not a string on to fetch as before', async () => {
    const { client, requested } = clientFor(feed([]), feed([]), { restBase: null });
    await client.feed('system_alerts');
    assert.deepEqual(requested, ['null/system_alerts.json']);
    const slashes = clientFor(feed([]), feed([]), { restBase: '///' });
    await slashes.client.feed('system_alerts');
    assert.deepEqual(slashes.requested, ['/system_alerts.json']);
  });

  it('get() sends every parameter, before any fragment and after any query', async () => {
    const text = fc.string({ maxLength: 6 });
    const word = fc.stringMatching(/^[a-z0-9]{1,6}$/);
    const query = fc.constantFrom('', '?', '?x=1', '?x=1&', '?x=1&y=a%20b');
    const fragment = fc.constantFrom('', '#', '#top', '#a?b=c', '#a&b');
    const params = fc.dictionary(word, fc.oneof(text, fc.integer(), fc.boolean()), {
      minKeys: 1,
      maxKeys: 4
    });
    await fc.assert(
      fc.asyncProperty(word, query, fragment, params, async (name, q, frag, sent) => {
        const { client, requested } = clientFor(feed([]), feed([]));
        await called((cb) => client.get('/' + name + '.json' + q + frag, sent, cb));
        const url = new URL(requested[0]);
        assert.equal(url.origin + url.pathname, BASE + '/' + name + '.json');
        assert.equal(url.hash, frag === '#' ? '' : frag, requested[0]);
        // What the server reads is the query that was there, then the parameters.
        const expected = Object.assign(
          {},
          querystring.parse(q.slice(1)),
          querystring.parse(querystring.stringify(sent))
        );
        assert.deepEqual(
          Object.assign({}, querystring.parse(url.search.slice(1))),
          expected,
          requested[0]
        );
      }),
      PROPS
    );
  });
});

describe('an error status on a real connection', () => {
  let server;
  let base;

  before(async () => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const status = Number(url.searchParams.get('status'));
      const body = url.searchParams.get('body');
      if (body === 'whole') {
        res.writeHead(status, { 'Content-Type': 'text/html' });
        res.end('<html><body>Service Unavailable</body></html>');
      } else if (body === 'cut') {
        // Promises 1000 bytes, sends six, then drops the connection.
        res.writeHead(status, { 'Content-Length': 1000 });
        res.write('<html>');
        setTimeout(() => res.destroy(), 5);
      } else {
        // Starts a body and never finishes it.
        res.writeHead(status, { 'Content-Type': 'text/html' });
        res.write('<html>');
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + server.address().port;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  it('is EHTTP with that status, however the body ends, well inside the timeout', async () => {
    const status = fc.constantFrom(400, 401, 403, 404, 410, 429, 500, 502, 503, 504);
    const body = fc.constantFrom('whole', 'cut', 'stalled');
    const timeout = 5000;
    await fc.assert(
      fc.asyncProperty(status, body, status, body, async (s1, b1, s2, b2) => {
        const client = new Citibike({
          restBase: base,
          timeout: timeout,
          stationInformationURL: '/station_information.json?status=' + s1 + '&body=' + b1,
          stationStatusURL: '/station_status.json?status=' + s2 + '&body=' + b2
        });
        const started = Date.now();

        const one = await client.feed('/system_alerts.json?status=' + s1 + '&body=' + b1).then(
          () => assert.fail('resolved'),
          (error) => error
        );
        assert.equal(one.name, 'CitibikeError');
        assert.equal(one.code, 'EHTTP', one.message);
        assert.equal(one.status, s1);

        const both = await client.stations().then(
          () => assert.fail('resolved'),
          (error) => error
        );
        assert.equal(both.code, 'EHTTP', both.message);
        assert.ok(both.status === s1 || both.status === s2);

        // The 2.x methods say the same: station_status is reported first.
        const legacy = await called((cb) => client.getStations(cb));
        assert.equal(legacy.code, 'EHTTP', legacy.error);
        assert.match(legacy.error, new RegExp('^HTTP ' + s2 + ' from '));
        const raw = await called((cb) => client.get('/gbfs.json', { status: s1, body: b1 }, cb));
        assert.equal(raw.code, 'EHTTP', raw.error);
        assert.match(raw.error, new RegExp('^HTTP ' + s1 + ' from '));

        assert.ok(Date.now() - started < timeout / 2, 'answered without waiting for the timeout');
      }),
      // Each case opens eight connections; a quarter of the usual count is plenty.
      { seed: SEED, numRuns: Math.max(10, Math.ceil(RUNS / 4)) }
    );
  });
});

describe('an error status from a fetch option', () => {
  const answers = {
    'a response with no body': () => ({ ok: false, status: 502 }),
    'a null body': () => ({ ok: false, status: 502, body: null }),
    'a body that is not a stream': () => ({ ok: false, status: 502, body: 'Bad Gateway' }),
    'a body that throws when read': () => ({
      ok: false,
      status: 502,
      get body() {
        throw new Error('no body here');
      }
    }),
    'a body whose cancel() rejects': () => ({
      ok: false,
      status: 502,
      body: { cancel: () => Promise.reject(new Error('already closed')) }
    }),
    'a body whose cancel() throws': () => ({
      ok: false,
      status: 502,
      body: {
        cancel: () => {
          throw new Error('locked');
        }
      }
    }),
    'a Response': () => new Response('Bad Gateway', { status: 502 })
  };

  for (const [what, answer] of Object.entries(answers)) {
    it('is EHTTP for ' + what + ', and nothing is left unhandled', async () => {
      const unhandled = [];
      const onUnhandled = (reason) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const client = new Citibike({ restBase: BASE, fetch: () => Promise.resolve(answer()) });
        await assert.rejects(client.feed('system_alerts'), { code: 'EHTTP', status: 502 });
        const legacy = await called((cb) => client.getStations(cb));
        assert.equal(legacy.code, 'EHTTP');
        // Unhandled rejections are reported after the microtask queue drains.
        await new Promise((resolve) => setTimeout(resolve, 5));
        assert.deepEqual(unhandled, []);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });
  }

  it('cancels the body it does not read', async () => {
    let cancelled = 0;
    const client = new Citibike({
      restBase: BASE,
      fetch: () =>
        Promise.resolve({
          ok: false,
          status: 503,
          body: {
            cancel: () => {
              cancelled++;
            }
          },
          text: () => assert.fail('the error page was read')
        })
    });
    await assert.rejects(client.feed('system_alerts'), { code: 'EHTTP', status: 503 });
    assert.equal(cancelled, 1);
  });
});

describe('both APIs when a station feed fails', () => {
  // What one feed answers with, and the code that answer has in either API.
  const outcomes = {
    ok: { code: null, answer: () => new Response(JSON.stringify(feed([]))) },
    http: { code: 'EHTTP', answer: () => new Response('<html>', { status: 503 }) },
    html: { code: 'EPARSE', answer: () => new Response('<!DOCTYPE html><html>') },
    empty: { code: 'EPARSE', answer: () => new Response('') },
    notFeed: { code: 'EPAYLOAD', answer: () => new Response('[1,2]') },
    noStations: { code: 'EPAYLOAD', answer: () => new Response('{"ttl":60,"data":{}}') },
    rejects: { code: 'ENETWORK', answer: () => Promise.reject(new TypeError('fetch failed')) },
    throws: {
      code: 'ENETWORK',
      answer: () => {
        throw new Error('no route');
      }
    }
  };
  const outcome = fc.constantFrom(...Object.keys(outcomes));

  it('fail together, with the same code and message', async () => {
    await fc.assert(
      fc.asyncProperty(outcome, outcome, async (infoOutcome, statusOutcome) => {
        const make = () =>
          new Citibike({
            restBase: BASE,
            fetch: (url) =>
              outcomes[url.includes('station_status') ? statusOutcome : infoOutcome].answer()
          });
        const info = outcomes[infoOutcome].code;
        const status = outcomes[statusOutcome].code;

        const promised = await make()
          .stations()
          .then(
            (stations) => ({ ok: true, stations: stations }),
            (error) => ({ ok: false, error: error })
          );
        const legacy = await called((cb) => make().getStations(cb));

        assert.equal(promised.ok, info === null && status === null);
        assert.equal(legacy.ok, promised.ok);
        if (promised.ok) return;

        assert.equal(promised.error.name, 'CitibikeError');
        // getStations() reports station_status first. stations() reports
        // whichever feed failed first, so with two failures it may be either.
        assert.equal(legacy.code, status !== null ? status : info, legacy.error);
        assert.ok([info, status].includes(promised.error.code), promised.error.message);
        if (info === null || status === null) {
          assert.equal(promised.error.code, legacy.code);
          assert.equal(promised.error.message, legacy.error);
        }

        // The availability-only call asks for station_status alone.
        const live = await called((cb) => make().getStations({ updateOnly: true }, cb));
        assert.equal(live.ok, status === null);
        if (!live.ok) assert.equal(live.code, status);
      }),
      PROPS
    );
  });
});
