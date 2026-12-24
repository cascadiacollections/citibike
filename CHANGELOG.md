3.0.2 / 2026-12-23
==================

- Include coincident stations at the antimeridian in zero-radius searches (#63).
- Clamp `timeoutMs` to `2^31 - 1` to avoid Node timer overflow (#64).
- Consolidate legacy-ID, haversine, header, and Cloudflare Worker fixes (#64-#69).

3.0.1 / 2026-12-21
==================

- Reject unsafe numeric legacy IDs during station lookup without changing the
  station data returned by the API.
- Fix station lookup priority and duplicate station handling; validate station
  fields and coordinates before returning them.
- Keep malformed or stale responses out of the cache and enforce timeouts even
  when an injected fetch ignores its abort signal.
- Build the npm package and its declarations from TypeScript source.

3.0.0 / 2026-11-25
==================

Citi Bike shut down the `appservices.citibikenyc.com` API that 2.x depended on
(the host no longer resolves), so every network call in 2.x hung or failed.
3.0.0 moves to Citi Bike's GBFS feeds, adds a promise API, and keeps the 2.x
callback API working on top of the new feeds.

**New: promise API**

- `stations()` resolves with every station: `station_information` and
  `station_status` joined by id, with camelCase fields (`bikesAvailable`,
  `ebikesAvailable`, `docksAvailable`, `isRenting`, `legacyId`, ...).
- `station(id)` looks one station up by GBFS id, legacy numeric id or short name.
- `nearest(point, { limit, radius, available })` resolves with the closest
  stations, nearest first, each with a `distance` in meters. `available` keeps
  only stations with a bike, an e-bike or a free dock.
- `feed(name)` resolves with any GBFS feed exactly as served (`system_alerts`,
  `system_regions`, `system_information`, ...).
- Feeds are cached in memory for as long as their own `ttl` says, and
  concurrent callers share one request. `{ fresh: true }` per call or
  `cache: false` per client opts out; `clearCache()` empties it.
- Every promise method takes `{ signal }` (an `AbortSignal`).
- Failures reject with a `CitibikeError` carrying `code` (`ETIMEDOUT`,
  `EABORTED`, `ENETWORK`, `EHTTP`, `EPARSE`, `EPAYLOAD`), `url` and `status`.
- `Citibike.distance(a, b)` returns the meters between two points.
- TypeScript declarations are bundled (`lib/citibike.d.ts`).
- Named exports (`Citibike`, `CitibikeError`, `distance`) work from both
  `require` and `import`. The package stays CommonJS.
- New options: `cache`, and `fetch` to supply your own `fetch` implementation.

**2.x compatibility**

The callback methods keep their 2.x signatures, and `getStations()` keeps its
2.x result shape:

- Station `id` is the same number 2.x reported, read from the feed's
  `legacy_id`. A station with no legacy id gets its GBFS `station_id` string.
  The GBFS id is always available as the new `stationId` field.
- `nearbyStations` is back: the five closest stations as `{ id, distance }`
  with `distance` in miles. The library computes it from the coordinates, so
  values can differ from 2.x in the fifth decimal place.
- New fields on each station: `stationId`, `availableEbikes`, `shortName`,
  `capacity`, `lastReported`. `stationAddress` is always `""`.
- `getStations()` shares the feed cache, so two calls inside one `ttl`
  make one round of requests. `get()` is never cached.

**Breaking changes**

- `getBranches()` and `getHelmets()` are discontinued: Citi Bike no longer
  publishes this data and GBFS has no equivalent. They make no request and
  call back asynchronously with `{ ok: false, results: [], error, code }`.
- Errors are now reported to the callback as
  `{ ok: false, meta: [], results: [], error, code }` instead of being logged
  to the console with the callback never called.
- Requests time out after `options.timeout` ms (default 10000), measured from
  the start of the request to the end of the body.
- Default options changed: `restBase` is now `https://gbfs.citibikenyc.com/gbfs/en`;
  `helmetsURL`/`branchesURL` are replaced by `stationInformationURL`/`stationStatusURL`.
- User options now override defaults (previously defaults always won, so options
  such as `restBase` were silently ignored). `headers` are merged and actually sent.
- Requires Node.js 22 or newer (`engines.node`).
- Removed the `lodash` runtime dependency. Requests use Node's built-in `fetch`.
- `package.json` now has an `exports` map: `citibike`, `citibike/lib/citibike.js`
  and `citibike/package.json` resolve; other deep paths do not.

**Other**

- Fix: a connection dropped after the response headers but before the body
  finished never called the callback. It now calls back with
  `{ ok: false, error: 'Connection closed before response ... finished' }`.
- Fix: a feed value that cannot be converted to a primitive, such as
  `{"toString":0}` in `ttl`, a count or `legacy_id`, rejected with a bare
  `TypeError`. Counts that are not finite numbers now read as `0` (so a
  string count such as `"5"` is `0`, not `"5"`), a `legacy_id` that is not a
  string or number is `null`, and a `ttl` that is not a finite number,
  including `1e400`, is not cached.
- Fix: a station whose coordinates are infinite (JSON's `1e400`) or out of
  range made `getStations()` call back with `{ ok: false }` and a bare
  `TypeError` message, or gave its neighbours a `NaN` distance. Such a station
  now has no `nearbyStations` and is left out of everyone else's, and
  `nearest()` skips it.
- Fix: a request that started before a `{ fresh: true }` call but finished
  after it put its older answer back in the cache.
- Fix: an option set to `undefined`, as in `{ timeout: config.timeout }`,
  replaced its default. `timeout` and `cache` were turned off, and an
  undefined URL option made `stations()` and `getStations()` throw a
  `TypeError` instead of rejecting or calling back. Options set to `undefined`
  now keep their defaults, and a URL option that is not a string fails with
  `ENETWORK`.
- Fix: `timeout` relied on `fetch` honouring its `signal`. A `fetch` option
  that ignored it never timed out, and every later call for the same feed
  joined the hung request. The timeout now applies whatever `fetch` does.
- Fix: `getStations()` passed `num_bikes_available`, `num_ebikes_available`
  and `num_docks_available` through as served, so a virtual station (no
  `num_docks_available`, as GBFS 2.x allows) had `availableDocks: undefined`.
  They now read as `stations()` reads them: `0` unless a finite number.
- Fix: a `station_information` entry and a `station_status` entry that both
  lacked a `station_id` (or had `null`) were joined as one station whose `id`
  was `undefined`. Entries without an id are now left out of the join.
- Fix: `get(url, params)` added a second `?` when `url` already had a query
  string. It now appends the params with `&`.
- Fix: a 200 that was a feed but not a station feed (`{"ttl":3600,"data":{}}`,
  or a `stations` list with a `null` in it) was cached for its `ttl`, so
  `stations()`, `getStations()` and `feed('station_status')` failed with
  `EPAYLOAD` for that long without asking the server again. It is no longer
  cached.
- Fix: a `station_id` written as a number in one feed and as a string in the
  other dropped the station from the join, and a numeric id came out as a
  number. Ids are now read as strings, so `Station.id` is always a string and
  `station(72)` finds a station whose `station_id` is `72`.
- Fix: the flags were read with `!!`, so `"false"` and `"0"` meant true and a
  closed station counted as renting. Only `true` and `1` are true now, in the
  library and in the Worker.
- Fix: negative and fractional counts came through as served. Counts are now
  whole numbers, and negative ones read as `0`, as the Worker already did.
- Fix: `capacity`, `name`, `short_name`, `region_id` and `last_reported` came
  through `stations()` as served, so `"capacity": "39"` or an object broke the
  declared types. `capacity` is now a whole number or `null`, `lastReported` a
  finite number or `null`, `shortName` and `regionId` a string or `null`
  (a numeric one becomes its string), and `name` a string.
- Fix: a `signal` that is not an `AbortSignal` (`{}`) threw inside the shared
  request after it had started, so a failing feed became an unhandled
  rejection, which ends a Node process. It now rejects with a `TypeError`
  before any request.
- Fix: `station(id)` threw synchronously for an id `String()` cannot convert,
  such as `Object.create(null)`. It now rejects with a `TypeError`.
- Fix: a `timeout` with no primitive value (`Object.create(null)`, a Symbol)
  made every request reject with a `TypeError`. It now means no timeout, like
  any other unusable value.
- Fix: `feed('HTTPS://...')` was read as a path under `restBase`. The scheme
  is matched case-insensitively.
- Fix: `get(url, params, callback)` threw a `TypeError` when `url` was not a
  string. It now calls back with `ENETWORK`, as it already did without params.
- Fix: a `restBase` that ends in a slash (`'https://gbfs.citibikenyc.com/gbfs/en/'`)
  requested `…/en//station_status.json`, which Citi Bike's and Lyft's hosts
  answer with 403, so every call failed with `EHTTP`. Trailing slashes are
  now dropped before a path is appended.
- Fix: an error status was reported only after its body had been read. A 503
  whose body stalled rejected with `ETIMEDOUT` after the whole timeout, and
  one cut short with `ENETWORK`, neither carrying the status. A non-2xx
  response now rejects with `EHTTP` as soon as its headers arrive, and its
  body is not read.
- Fix: a station listed twice in a feed came out twice: from `stations()`
  when `station_information` repeated it, and from `getStations()` when
  `station_status` did, where it was also counted twice and named among its
  own `nearbyStations`. Each station is now listed once, with its last entry.
- Fix: `station(id)` returned the first station that matched on any of id,
  legacy id or short name, so a station with the short name `"72"` hid the
  station whose id is `72`. It now looks for the GBFS id first, then the
  legacy id, then the short name. `station('')` resolved with the first
  station the feed gave an empty `short_name`; it now resolves with `null`.
- Fix: `get(url, params)` appended the params after a `#fragment` in `url`,
  where they were never sent. They now go before it.
- Responses are requested with compression, which `fetch` handles itself.
- Tests run against a local HTTP server with GBFS-shaped fixtures; no network access.
- The source is now TypeScript (`src/citibike.ts`); `npm run build` compiles it to the
  `lib/citibike.js` and `lib/citibike.d.ts` the package ships. `lib/` is no longer committed.
- CI runs on Node 22.x and 24.x with current `actions/checkout` and `actions/setup-node`,
  and type-checks the bundled declarations. The tests use Node's built-in runner
  (`node:test` and `node:assert`); mocha, should and supertest are removed.
  `npm run coverage` fails if coverage drops below its thresholds, and
  `npm run test:bun` runs the same suite under Bun.

2.2.0 - 2.2.3 / 2013-07-27
==========================

- David Mazza added parameter support

2.1.3 / 2013-06-22
==================

- Minor Formatting
- Added documentation for sample JSON responses

2.1.2 / 2013-06-20
==================

- Fixed tests (capitalization error)

2.1.1 / 2013-06-20
==================

- Minor formatting
- Added Travis CI support for Node v0.9
- Added documentation

2.1.0 / 2013-06-19
==================

- Revised Example
- Revised Tests
- Added Travis CI implementation

2.0.1 / 2013-06-19
==================

- Mocha tests included

2.0.0 / 2013-06-18
==================

- Initial Working Release
