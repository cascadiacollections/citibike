#!/usr/bin/env node
'use strict';

/*
 * Writes site/data/stations.json from the live GBFS feeds.
 *
 * Station names, coordinates and counts come from stations(). Each row uses
 * the station's legacyId, a short numeric id, so the file can stay under
 * ~150 KB. (The UUID station id alone is about 80 KB.)
 *
 * {
 *   generatedAt,          // ISO time, updated only when rows change
 *   lat0, lon0,           // integer degrees * 1e5
 *   stations: [
 *     [id, name, dlat, dlon, bikes, ebikes, docks, active]
 *   ]
 * }
 * lat = (lat0 + dlat) / 1e5, lon = (lon0 + dlon) / 1e5, both already
 * rounded to 5 decimal places. active is 1 or 0. id is the numeric
 * legacy_id, or the UUID string when a station has no legacy id.
 *
 * Re-running with the same rows leaves the file untouched.
 *
 * Two environment variables exist for tests and dry runs. The scheduled
 * workflow sets neither.
 *   CITIBIKE_GBFS_BASE     feed base URL (default: the client's restBase)
 *   CITIBIKE_SNAPSHOT_OUT  output file (default: site/data/stations.json)
 */

var fs = require('fs');
var path = require('path');
var Citibike = require('../lib/citibike');

var OUT = path.join(__dirname, '..', 'site', 'data', 'stations.json');
var LAT0 = 4060000; // 40.60000°
var LON0 = -7410000; // -74.10000°
var TARGET_BYTES = 150000;
var MIN_STATIONS = 2000;
var COUNT_MAX = 2147483647;

// A whole count from 0 to 2^31 - 1, as the Worker writes them. `| 0` wrapped
// a count past 2^31 - 1 to a negative number (3e9 became -1294967296).
function whole(n) {
  return typeof n === 'number' && Number.isFinite(n)
    ? Math.max(0, Math.min(Math.trunc(n), COUNT_MAX))
    : 0;
}

function cmpId(a, b) {
  var na = typeof a === 'number';
  var nb = typeof b === 'number';
  if (na && nb) return a - b;
  if (na) return -1;
  if (nb) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

// Finite and in range. JSON.stringify writes Infinity and NaN as null, which
// the page reads back as the corner (lat0, lon0); an out-of-range latitude
// stretched the map until the city was a dot.
function hasCoordinates(lat, lon) {
  return (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180
  );
}

/**
 * Turns what stations() resolves with into the snapshot rows, sorted by id:
 * numeric ids first, in order, then string ids. Stations without a name, an
 * id or usable coordinates are left out. Throws if two stations share an id.
 */
function buildRows(all) {
  var usable = all.filter(function (s) {
    return (
      hasCoordinates(s.latitude, s.longitude) &&
      (typeof s.id === 'string' || typeof s.id === 'number') &&
      Boolean(s.id) &&
      typeof s.name === 'string' &&
      Boolean(s.name)
    );
  });

  // Fall back to station_id when distinct stations share an unsafe integer
  // legacyId (which may be distinct raw IDs rounded to the same IEEE 754
  // double). Non-colliding unsafe IDs stay numeric to match the Worker.
  var unsafeOwner = new Map();
  var collidedUnsafe = new Set();
  usable.forEach(function (s) {
    if (typeof s.legacyId !== 'number' || Number.isSafeInteger(s.legacyId)) return;
    var owner = unsafeOwner.get(s.legacyId);
    if (owner === undefined) unsafeOwner.set(s.legacyId, s.id);
    else if (owner !== s.id) collidedUnsafe.add(s.legacyId);
  });

  var stations = [];
  // A Set: in a plain object, ids such as "toString" were already "seen", and
  // the refresh failed with "Duplicate station id".
  var seen = new Set();
  usable.forEach(function (s) {
    var id = s.legacyId !== null && !collidedUnsafe.has(s.legacyId) ? s.legacyId : s.id;
    var key = String(id);
    if (seen.has(key)) throw new Error('Duplicate station id ' + key);
    seen.add(key);
    stations.push([
      id,
      s.name,
      Math.round(s.latitude * 1e5) - LAT0,
      Math.round(s.longitude * 1e5) - LON0,
      whole(s.bikesAvailable),
      whole(s.ebikesAvailable),
      whole(s.docksAvailable),
      s.isInstalled && s.isRenting ? 1 : 0
    ]);
  });

  stations.sort(function (a, b) {
    return cmpId(a[0], b[0]);
  });
  return stations;
}

/**
 * Fetches the stations and writes the snapshot. Resolves with
 * `{ written, stations, bytes }`, where `written` is false when the rows on
 * disk were already the same. Rejects without touching the file when the
 * feeds fail, two stations share an id, or fewer than 2000 stations come back.
 *
 * @param {Object} [options]
 * @param {String} [options.restBase]  Feed base URL.
 * @param {String} [options.out]       Output file.
 * @param {Object} [options.log]       Where messages go. Defaults to `console`.
 */
function snapshot(options) {
  options = options || {};
  var out = options.out || OUT;
  var log = options.log || console;
  var clientOptions = { timeout: 30000 };
  if (options.restBase) clientOptions.restBase = options.restBase;

  return new Citibike(clientOptions).stations().then(function (all) {
    var stations = buildRows(all);

    if (stations.length < MIN_STATIONS) {
      throw new Error('Only ' + stations.length + ' stations; refusing to overwrite the snapshot.');
    }

    var previous = null;
    try {
      previous = JSON.parse(fs.readFileSync(out, 'utf8'));
    } catch {
      /* first write */
    }

    var same =
      previous &&
      previous.lat0 === LAT0 &&
      previous.lon0 === LON0 &&
      JSON.stringify(previous.stations) === JSON.stringify(stations);

    if (same) {
      log.log('Snapshot unchanged (' + stations.length + ' stations).');
      return { written: false, stations: stations.length, bytes: 0 };
    }

    var payload = {
      generatedAt: new Date().toISOString(),
      lat0: LAT0,
      lon0: LON0,
      stations: stations
    };
    var json = JSON.stringify(payload);
    if (json.length > TARGET_BYTES) {
      log.warn('Snapshot is ' + json.length + ' bytes, over the ' + TARGET_BYTES + ' byte target.');
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, json);
    log.log('Wrote ' + stations.length + ' stations, ' + json.length + ' bytes.');
    return { written: true, stations: stations.length, bytes: json.length };
  });
}

module.exports = { snapshot: snapshot, buildRows: buildRows, LAT0: LAT0, LON0: LON0 };

if (require.main === module) {
  snapshot({
    restBase: process.env.CITIBIKE_GBFS_BASE,
    out: process.env.CITIBIKE_SNAPSHOT_OUT
  }).catch(function (error) {
    console.error(error && error.message ? error.message : 'stations() failed');
    process.exit(1);
  });
}
