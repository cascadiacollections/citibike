/**
 * Property-based tests: the nearest-station math against a brute-force
 * reference, and feed handling against arbitrary feed bodies. The feeds are
 * published by a third party, so every field in them is untrusted.
 * Runner: node:test. Assertions: node:assert/strict. Generator: fast-check.
 * FC_RUNS raises the number of cases (default 100).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('fast-check');

const Citibike = require('..');
const support = require('./support/server');

const BASE = 'https://feeds.test/gbfs/en';
const RUNS = Number(process.env.FC_RUNS || 100);
const EARTH_RADIUS_M = 6371008.8;
const METERS_PER_MILE = 1609.344;
// Distances compared across two computations of the same formula; allow
// float noise, nothing more.
const EPSILON_M = 1e-6;

function feed(stations) {
  return { last_updated: 1761955230, ttl: 60, version: '2.3', data: { stations: stations } };
}

function clientFor(bodies) {
  return new Citibike({
    restBase: BASE,
    fetch: (url) => {
      const name = url.slice(BASE.length + 1);
      if (!(name in bodies)) return Promise.resolve(new Response('not found', { status: 404 }));
      const body = bodies[name];
      return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body)));
    }
  });
}

// Coordinates: mostly a dense city (duplicates and near-ties included), some
// anywhere on Earth, including the poles and the antimeridian.
const latitude = fc.oneof(
  fc.double({ min: 40.6, max: 40.9, noNaN: true }),
  fc.double({ min: -90, max: 90, noNaN: true }),
  fc.constantFrom(-90, 0, 40.7, 90)
);
const longitude = fc.oneof(
  fc.double({ min: -74.1, max: -73.8, noNaN: true }),
  fc.double({ min: -180, max: 180, noNaN: true }),
  fc.constantFrom(-180, 0, -74, 180)
);
const point = fc.record({ latitude: latitude, longitude: longitude });

// Station sets keyed by index, so ids are unique and legacy ids numeric.
const stationSet = fc.array(point, { minLength: 0, maxLength: 40 }).map((points) => ({
  info: feed(
    points.map((p, i) => ({
      station_id: 's' + i,
      name: 'S' + i,
      lat: p.latitude,
      lon: p.longitude
    }))
  ),
  status: feed(
    points.map((p, i) => ({
      station_id: 's' + i,
      legacy_id: String(i),
      num_bikes_available: i % 3,
      num_docks_available: i % 2,
      is_installed: 1,
      is_renting: 1,
      is_returning: 1
    }))
  )
}));

function bruteForceNearby(points, index) {
  return points
    .map((p, i) => ({ i: i, meters: Citibike.distance(points[index], p) }))
    .filter((n) => n.i !== index)
    .toSorted((a, b) => a.meters - b.meters)
    .slice(0, 5);
}

describe('properties', () => {
  it('distance() is a metric on the sphere', async () => {
    await fc.assert(
      fc.property(point, point, point, (a, b, c) => {
        const ab = Citibike.distance(a, b);
        assert.ok(ab >= 0 && ab <= Math.PI * EARTH_RADIUS_M + EPSILON_M, String(ab));
        assert.equal(Citibike.distance(a, a), 0);
        assert.ok(Math.abs(ab - Citibike.distance(b, a)) <= EPSILON_M);
        // Triangle inequality. When c lies on the great circle through a and b
        // the two sides are equal, and haversine loses precision near antipodal
        // points (asin near 1): up to about sqrt(2^-52) of half the
        // circumference, 0.3 m. Bike stations are never that far apart.
        const detour = Citibike.distance(a, c) + Citibike.distance(c, b);
        assert.ok(ab <= detour + 0.5, ab + ' > ' + detour);
      }),
      { numRuns: RUNS }
    );
  });

  it('nearbyStations are the five closest stations, nearest first', async () => {
    await fc.assert(
      fc.asyncProperty(stationSet, async ({ info, status }) => {
        const client = clientFor({
          'station_information.json': info,
          'station_status.json': status
        });
        const points = info.data.stations.map((s) => ({ latitude: s.lat, longitude: s.lon }));
        const legacy = await support.called((cb) => client.getStations(cb));
        assert.equal(legacy.results.length, points.length);
        legacy.results.forEach((station, index) => {
          const expected = bruteForceNearby(points, index);
          const got = station.nearbyStations;
          // Ties may be broken either way, so compare distances, then check
          // each id really is at the distance it claims.
          assert.equal(got.length, expected.length, 'station ' + index);
          got.forEach((n, k) => {
            assert.ok(
              Math.abs(n.distance * METERS_PER_MILE - expected[k].meters) <= EPSILON_M,
              'station ' +
                index +
                ' neighbour ' +
                k +
                ': ' +
                n.distance * METERS_PER_MILE +
                ' vs ' +
                expected[k].meters
            );
            assert.notEqual(n.id, index);
            const meters = Citibike.distance(points[index], points[n.id]);
            assert.ok(Math.abs(meters - expected[k].meters) <= EPSILON_M);
          });
        });
      }),
      { numRuns: RUNS }
    );
  });

  it('nearest() matches a brute-force filter and sort', async () => {
    await fc.assert(
      fc.asyncProperty(
        stationSet,
        point,
        fc.integer({ min: 1, max: 50 }),
        fc.option(fc.double({ min: 0, max: 2e7, noNaN: true }), { nil: undefined }),
        async ({ info, status }, origin, limit, radius) => {
          const client = clientFor({
            'station_information.json': info,
            'station_status.json': status
          });
          const got = await client.nearest(origin, { limit: limit, radius: radius });
          const expected = info.data.stations
            .map((s) => Citibike.distance(origin, { latitude: s.lat, longitude: s.lon }))
            .filter((meters) => radius === undefined || meters <= radius)
            .toSorted((a, b) => a - b)
            .slice(0, limit);
          assert.deepEqual(
            got.map((s) => s.distance),
            expected
          );
        }
      ),
      { numRuns: RUNS }
    );
  });

  it('arbitrary feed bodies resolve to stations or reject with a CitibikeError', async () => {
    // JSON can spell objects whose conversion to a primitive throws.
    const hostile = fc.constantFrom({ toString: 0 }, [{ toString: 0 }], {
      valueOf: 0,
      toString: 0
    });
    const num = fc.oneof(fc.integer(), fc.double(), fc.string(), fc.constant(null), hostile);
    const entry = fc.oneof(
      fc.anything(),
      fc.record(
        {
          station_id: fc.oneof(fc.string(), fc.integer(), fc.constant(null)),
          name: fc.oneof(fc.string(), fc.anything()),
          lat: num,
          lon: num,
          legacy_id: fc.oneof(fc.string(), fc.integer(), fc.constant(undefined), hostile),
          capacity: num,
          num_bikes_available: num,
          num_ebikes_available: num,
          num_docks_available: num,
          num_bikes_disabled: num,
          num_docks_disabled: num,
          is_installed: fc.oneof(fc.anything(), hostile),
          last_reported: num
        },
        { requiredKeys: [] }
      )
    );
    const body = fc.oneof(
      fc.string(),
      // JSON.stringify writes Infinity as null, so overflowing numbers have
      // to be spelled in the body: JSON.parse reads 1e400 as Infinity.
      fc.constantFrom(
        '{"ttl":1e400,"data":{"stations":[{"station_id":"a","lat":1e400,"lon":-1e400,"num_bikes_available":1e400}]}}',
        '{"ttl":-1e400,"data":{"stations":[{"station_id":"a","num_ebikes_available":1e400,"legacy_id":1e400}]}}'
      ),
      fc.json(),
      fc.array(entry, { maxLength: 6 }).map(feed),
      fc.record({ data: fc.anything(), ttl: fc.oneof(fc.anything(), hostile), last_updated: num }),
      fc
        .tuple(fc.array(entry, { maxLength: 6 }), num, num)
        .map(([stations, ttl, updated]) =>
          Object.assign(feed(stations), { ttl: ttl, last_updated: updated })
        )
    );
    await fc.assert(
      fc.asyncProperty(body, body, async (info, status) => {
        const client = clientFor({
          'station_information.json': info,
          'station_status.json': status
        });
        for (const call of [
          () => client.stations(),
          () => client.nearest({ latitude: 40.7, longitude: -74 })
        ]) {
          try {
            const stations = await call();
            assert.ok(Array.isArray(stations));
          } catch (error) {
            assert.equal(error && error.name, 'CitibikeError', String(error && error.stack));
          }
        }
        // The 2.x callback API reads the same feeds through its own join and
        // neighbour search: it reports a failure only with a CitibikeError code.
        const legacy = await support.called((cb) => client.getStations(cb));
        if (legacy.ok) {
          legacy.results.forEach((station) =>
            (station.nearbyStations || []).forEach((n) => {
              assert.ok(Number.isFinite(n.distance), JSON.stringify(n));
            })
          );
        } else {
          assert.ok(['EPAYLOAD', 'EPARSE', 'EHTTP'].includes(legacy.code), legacy.error);
        }
      }),
      { numRuns: RUNS }
    );
  });
});
