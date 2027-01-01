/*!
 *  CitibikeNYC API Node.js library
 *  Author: Kevin Coughlin @kevintcoughlin
 *  MIT Licensed
 */

/*
 * src/citibike.ts is the source of the package. `npm run build` compiles it
 * with tsc to lib/citibike.js (CommonJS) and lib/citibike.d.ts, so edit the
 * source and not the files in lib/.
 *
 * `npm run docs` (scripts/build-docs.js) reads the doc comments in the source
 * that carry a `@class`, `@method` or `@typedef` tag and turns them into the
 * API reference page. It reads the source as text, with no install and no build,
 * so keep those blocks in JSDoc form (`@param {Type} name`).
 *
 *   const Citibike = require("citibike");
 *   import Citibike from "citibike";
 *
 * The default import needs `esModuleInterop`, which `module: nodenext` and
 * `module: node16` enable. `require("citibike")` and
 * `import Citibike = require("citibike")` work without it.
 */

/**
 * Module Dependencies
 */
import querystring = require('querystring');

const pkg: { version: string } = require('../package.json');

/**
 * Error message used by methods whose data Citi Bike no longer publishes.
 *
 * @private
 */
const DISCONTINUED =
  'is not available: Citi Bike retired the appservices.citibikenyc.com API ' +
  'and its GBFS feeds have no equivalent data.';

const EARTH_RADIUS_M = 6371008.8;
const METERS_PER_MILE = 1609.344;

/** How many neighbours 2.x listed in each station's `nearbyStations`. @private */
const NEARBY_COUNT = 5;

/**
 * What every promise method rejects with. `code` says what went wrong:
 *
 * `ETIMEDOUT` the request took longer than `options.timeout`.
 * `EABORTED` the `signal` you passed was aborted.
 * `ENETWORK` the connection failed, or closed before the response finished.
 * `EHTTP` the server answered with a non-2xx status (see `status`).
 * `EPARSE` the response was not valid JSON.
 * `EPAYLOAD` the JSON was valid but not shaped like the GBFS feed that was asked for.
 */
class CitibikeError extends Error {
  // Declared, not initialised, so the compiled class assigns these in the
  // constructor only and has no class fields.
  declare name: 'CitibikeError';

  /** What went wrong. */
  declare code: Citibike.ErrorCode;

  /** The URL that was requested, if there was one. */
  declare url: string | null;

  /** The HTTP status, when `code` is `"EHTTP"`. */
  declare status: number | null;

  constructor(
    code: Citibike.ErrorCode,
    message: string,
    details?: { url?: string; status?: number; cause?: unknown }
  ) {
    super(message, details && details.cause ? { cause: details.cause } : undefined);
    this.name = 'CitibikeError';
    this.code = code;
    this.url = details && details.url != null ? details.url : null;
    this.status = details && details.status != null ? details.status : null;
  }
}

/**
 * A client for Citi Bike's public GBFS feeds. Create one with
 * `new Citibike(options)` or `Citibike(options)`.
 *
 * The promise methods (`stations`, `station`, `nearest`, `feed`) are the 3.x
 * API. The callback methods (`getStations`, `get`, `getBranches`, `getHelmets`)
 * keep the 2.x signatures and result shapes.
 */
interface Citibike {
  /** Default client options. Passing options to the constructor does not change this. */
  defaults: Citibike.ResolvedOptions;

  /** Defaults merged with the options passed to the constructor. `headers` are merged, not replaced. */
  options: Citibike.ResolvedOptions;

  /**
   * Every Citi Bike station with its live availability: the GBFS
   * `station_information` and `station_status` feeds joined by station id.
   * Stations that appear in only one of the two feeds are left out.
   *
   * Both feeds are cached for as long as their own `ttl` says (60 seconds at the
   * time of writing), so calling this in a loop does not hammer Citi Bike.
   *
   * @method stations
   * @param {RequestOptions} [options] Per-call options.
   * @returns {Promise<Station[]>} Resolves with every station. Rejects with a {@link CitibikeError}.
   * @example
   * const stations = await citibike.stations();
   * const renting = stations.filter((s) => s.isRenting && s.bikesAvailable > 0);
   * console.log(renting.length + ' stations have a bike right now');
   */
  stations(options?: Citibike.RequestOptions): Promise<Citibike.Station[]>;

  /**
   * Looks up one station. `id` can be the GBFS `station_id`, the numeric legacy
   * id that 2.x used (`72`), or the short name printed on the dock (`"6926.01"`).
   *
   * @method station
   * @param {String|Number}  id        Station id, legacy id or short name.
   * @param {RequestOptions} [options] Per-call options.
   * @returns {Promise<Station|null>} Resolves with the station, or `null` if there is no match. Rejects with a {@link CitibikeError}.
   * @example
   * const station = await citibike.station(72);
   * if (station) console.log(station.name, station.bikesAvailable);
   */
  station(id: string | number, options?: Citibike.RequestOptions): Promise<Citibike.Station | null>;

  /**
   * The stations closest to a point, nearest first. Each one has a `distance`
   * in meters, measured in a straight line.
   *
   * @method nearest
   * @param {Object}  point                Where to measure from.
   * @param {Number}  point.latitude       Latitude in decimal degrees. `lat` is accepted too.
   * @param {Number}  point.longitude      Longitude in decimal degrees. `lon` is accepted too.
   * @param {Object}  [options]            Per-call options. Takes everything in {@link RequestOptions} as well.
   * @param {Number}  [options.limit=5]    The most stations to return.
   * @param {Number}  [options.radius]     Leave out stations further away than this many meters.
   * @param {String}  [options.available]  `"bikes"`, `"ebikes"` or `"docks"`: only stations that can hand
   *                                       one out (or take one back) right now.
   * @returns {Promise<NearbyStation[]>} Resolves with the matching stations. Rejects with a {@link CitibikeError},
   *                                     or a `TypeError` if `point` or an option is invalid.
   * @example
   * const [closest] = await citibike.nearest(
   *   { latitude: 40.7527, longitude: -73.9772 },
   *   { available: 'ebikes', radius: 800 }
   * );
   * if (closest) console.log(closest.name + ' is ' + Math.round(closest.distance) + ' m away');
   */
  nearest(
    point: Citibike.Point,
    options?: Citibike.NearestOptions
  ): Promise<Citibike.NearbyStation[]>;

  /** The `station_information` feed, exactly as served. See the general overload for details. */
  feed(
    name: 'station_information',
    options?: Citibike.RequestOptions
  ): Promise<Citibike.Feed<{ stations: Citibike.GbfsStationInformation[] }>>;

  /** The `station_status` feed, exactly as served. See the general overload for details. */
  feed(
    name: 'station_status',
    options?: Citibike.RequestOptions
  ): Promise<Citibike.Feed<{ stations: Citibike.GbfsStationStatus[] }>>;

  /**
   * Any GBFS feed Citi Bike publishes, exactly as served:
   * `{ last_updated, ttl, version, data }`. Use it for feeds this library has no
   * dedicated method for, such as `system_information`, `system_regions`,
   * `system_alerts`, `system_pricing_plans` or `ebikes_at_stations`.
   *
   * The result is cached for the feed's `ttl` and shared between callers, so
   * treat it as read-only.
   *
   * @method feed
   * @param {String}         name      Feed name (`"system_alerts"`), a path under `restBase`
   *                                   (`"/system_alerts.json"`) or an absolute URL.
   * @param {RequestOptions} [options] Per-call options.
   * @returns {Promise<Object>} Resolves with the feed. Rejects with a {@link CitibikeError}.
   * @example
   * const info = await citibike.feed('system_information');
   * console.log(info.data.name, info.data.timezone);
   */
  feed<T extends object = { [field: string]: unknown }>(
    name: string,
    options?: Citibike.RequestOptions
  ): Promise<Citibike.Feed<T>>;

  /**
   * Forgets every cached feed, so the next call fetches fresh data.
   *
   * @method clearCache
   * @returns {Citibike} The client, for chaining.
   */
  clearCache(): this;

  /**
   * `get()` without query string parameters. See the other overload for details.
   *
   * @param url URL, or a path starting with `/` that is resolved against `restBase`.
   * @param callback Called once with the parsed JSON body, or an `ErrorResult`.
   * @returns The client, for chaining.
   */
  get(url: string, callback: (data: any) => void): this;

  /**
   * Issues an HTTP(S) GET request and parses the JSON response. 2.x-compatible;
   * new code should use {@link Citibike#feed}.
   *
   * The callback always receives a single object. On failure (network error,
   * non-2xx status, timeout or invalid JSON) it is `{ ok: false, error, results: [] }`.
   * On success it is the parsed JSON body, unchanged. Responses are never cached.
   *
   * Throws synchronously if `url` is null or `callback` is not a function.
   *
   * @method get
   * @param {String}      url         URL, or a path starting with `/` that is resolved against `restBase`.
   * @param {Object}      [params]    Query string parameters to append to the request.
   * @param {Function}    callback    Called once with the parsed JSON body, or an {@link ErrorResult}.
   * @returns {Citibike} The client, for chaining.
   * @example
   * citibike.get('/system_information.json', function (data) {
   *   if (data.ok === false) return console.error(data.error);
   *   console.log(data.data.name);
   * });
   */
  get(url: string, params: Citibike.QueryParams | null, callback: (data: any) => void): this;

  /**
   * `getStations()` for the full response. See the other overload for details.
   *
   * @param callback Called once with a `StationsResult` or an `ErrorResult`.
   * @returns The client, for chaining.
   */
  getStations(callback: (data: Citibike.StationsResult | Citibike.ErrorResult) => void): this;

  /**
   * Citi Bike station data in the shape 2.x returned. 2.x-compatible; new code
   * should use {@link Citibike#stations}.
   *
   * Joins the GBFS `station_information` and `station_status` feeds into the
   * `{ ok, meta, results, activeStations, totalStations, lastUpdate }` envelope.
   * Station `id` is the same number 2.x reported, and `nearbyStations` is back:
   * the old API is gone, so the library works it out from the coordinates.
   * Stations present in `station_status` but missing from `station_information`
   * are left out of the full response.
   *
   * Throws synchronously if `callback` is not a function.
   *
   * @method getStations
   * @param {Object}      [params]              Pass `null` or omit for the full response.
   * @param {Boolean}     [params.updateOnly]   If true, only `station_status` is fetched and each
   *                                            station has just the live availability fields.
   * @param {Function}    callback              Called once with a {@link StationsResult} or an {@link ErrorResult}.
   * @returns {Citibike} The client, for chaining.
   * @example
   * citibike.getStations(null, function (data) {
   *   if (!data.ok) return console.error(data.error);
   *   console.log(data.activeStations + ' of ' + data.totalStations + ' stations active');
   * });
   * @example
   * // Live availability only: one request, no names or coordinates.
   * citibike.getStations({ updateOnly: true }, function (data) {
   *   if (data.ok) console.log(data.results[0].availableBikes);
   * });
   */
  getStations(
    params: Citibike.GetStationsParams | null,
    callback: (data: Citibike.StationsResult | Citibike.ErrorResult) => void
  ): this;

  /**
   * `getBranches()` without the ignored `params`. See the other overload for details.
   *
   * @deprecated Citi Bike no longer publishes this data and GBFS has no equivalent.
   * @param callback Called once with an `ErrorResult`.
   * @returns The client, for chaining.
   */
  getBranches(callback: (data: Citibike.ErrorResult) => void): this;

  /**
   * Citi Bank branch locations. No longer published by Citi Bike, so this makes
   * no request and always calls back (asynchronously) with an {@link ErrorResult}.
   * It is kept so code written for 2.x does not crash.
   *
   * @method getBranches
   * @deprecated Citi Bike no longer publishes this data and GBFS has no equivalent.
   * @param {Object}      [params]    Ignored.
   * @param {Function}    callback    Called once with an {@link ErrorResult}.
   * @returns {Citibike} The client, for chaining.
   */
  getBranches(params: object | null, callback: (data: Citibike.ErrorResult) => void): this;

  /**
   * `getHelmets()` without the ignored `params`. See the other overload for details.
   *
   * @deprecated Citi Bike no longer publishes this data and GBFS has no equivalent.
   * @param callback Called once with an `ErrorResult`.
   * @returns The client, for chaining.
   */
  getHelmets(callback: (data: Citibike.ErrorResult) => void): this;

  /**
   * Helmet retailer locations. No longer published by Citi Bike, so this makes
   * no request and always calls back (asynchronously) with an {@link ErrorResult}.
   * It is kept so code written for 2.x does not crash.
   *
   * @method getHelmets
   * @deprecated Citi Bike no longer publishes this data and GBFS has no equivalent.
   * @param {Object}      [params]    Ignored.
   * @param {Function}    callback    Called once with an {@link ErrorResult}.
   * @returns {Citibike} The client, for chaining.
   */
  getHelmets(params: object | null, callback: (data: Citibike.ErrorResult) => void): this;
}

/**
 * The type of the exported `Citibike` function: a constructor that also works
 * without `new`, plus the named exports as properties.
 */
interface CitibikeConstructor {
  /**
   * Client for Citi Bike's public GBFS feeds. Works with or without `new`.
   * Every option is optional; options you pass override the defaults, and an
   * option set to `undefined` keeps its default.
   *
   * The client has two sets of methods. The promise methods
   * ({@link Citibike#stations}, {@link Citibike#station}, {@link Citibike#nearest}
   * and {@link Citibike#feed}) are the 3.x API. The callback methods
   * ({@link Citibike#getStations}, {@link Citibike#get}, {@link Citibike#getBranches}
   * and {@link Citibike#getHelmets}) keep the 2.x signatures and result shapes,
   * so code written for 2.x keeps working.
   *
   * @class Citibike
   * @param {Options} [options] Client options.
   * @example
   * const Citibike = require('citibike');
   * const citibike = new Citibike({
   *   timeout: 5000,
   *   headers: { 'User-Agent': 'my-app/1.0' }
   * });
   */
  new (options?: Citibike.Options): Citibike;

  /**
   * Client for Citi Bike's public GBFS feeds. The same as `new Citibike(options)`.
   * Every option is optional; options you pass override the defaults.
   */
  (options?: Citibike.Options): Citibike;

  readonly prototype: Citibike;

  /** The client again, for `const { Citibike } = require("citibike")` and `import { Citibike } from "citibike"`. */
  Citibike: CitibikeConstructor;

  /** What every promise method rejects with. */
  CitibikeError: typeof CitibikeError;

  /**
   * Straight-line (great-circle) distance between two points, in meters.
   * Throws a `TypeError` unless both points have numeric coordinates in range.
   */
  distance(a: Citibike.Point, b: Citibike.Point): number;

  /** The client again, for `import Citibike from "citibike"`. */
  default: CitibikeConstructor;
}

// Names for the two declarations above that the namespace below can refer to.
// Inside `namespace Citibike`, `Citibike` and `CitibikeError` mean its own members.
type CitibikeClient = Citibike;
type CitibikeErrorInstance = CitibikeError;

/** The public types, reachable as `Citibike.Station`, `Citibike.Options` and so on. */
namespace Citibike {
  /** A client instance. The same type as the top-level `Citibike`. */
  export type Citibike = CitibikeClient;

  /** What every promise method rejects with. An instance of the `CitibikeError` class. */
  export type CitibikeError = CitibikeErrorInstance;

  /**
   * `ETIMEDOUT`: the request took longer than `options.timeout`.
   * `EABORTED`: the `signal` you passed was aborted.
   * `ENETWORK`: the connection failed, or closed before the response finished.
   * `EHTTP`: the server answered with a non-2xx status.
   * `EPARSE`: the response was not valid JSON.
   * `EPAYLOAD`: valid JSON, but not shaped like the feed that was asked for.
   */
  export type ErrorCode = 'ETIMEDOUT' | 'EABORTED' | 'ENETWORK' | 'EHTTP' | 'EPARSE' | 'EPAYLOAD';

  /**
   * Client options. Pass any of these to `new Citibike(options)`.
   * Every field is optional.
   */
  export interface Options {
    /**
     * Base URL for feeds and for paths that start with `/`.
     * Lyft hosts the same feeds at `https://gbfs.lyft.com/gbfs/1.1/bkn/en`.
     * @default "https://gbfs.citibikenyc.com/gbfs/en"
     */
    restBase?: string;

    /**
     * Path of the station information feed, relative to `restBase`.
     * @default "/station_information.json"
     */
    stationInformationURL?: string;

    /**
     * Path of the station status feed, relative to `restBase`.
     * @default "/station_status.json"
     */
    stationStatusURL?: string;

    /**
     * How long one request may take, in milliseconds, from start to the end of the body.
     * `0` turns the timeout off.
     * @default 10000
     */
    timeout?: number;

    /**
     * Keep each feed in memory for as long as its own `ttl` says.
     * `false` fetches on every call.
     * @default true
     */
    cache?: boolean;

    /** A `fetch` implementation to use instead of the global one, for proxies, retries or tests. */
    fetch?: typeof fetch;

    /**
     * Extra request headers. Merged over the defaults
     * (`Accept: application/json` and `User-Agent: node-citibike/<version>`).
     */
    headers?: { [header: string]: string };

    /**
     * Stored on `client.options.apiKey` but not sent anywhere.
     * Kept for code written against 2.x.
     * @default null
     */
    apiKey?: string | null;
  }

  /**
   * `client.options` and `client.defaults` after defaults are applied.
   * `defaults` is the built-in set. `options` is that set merged with
   * what was passed to the constructor.
   */
  export interface ResolvedOptions {
    restBase: string;
    stationInformationURL: string;
    stationStatusURL: string;
    timeout: number;
    cache: boolean;
    headers: { [header: string]: string };
    apiKey: string | null;
    fetch?: typeof fetch;
  }

  /** Per-call options accepted by every promise method. */
  export interface RequestOptions {
    /** Abort the call. The promise rejects with a `CitibikeError` whose `code` is `"EABORTED"`. */
    signal?: AbortSignal;

    /**
     * Skip the cache and fetch the feeds again.
     * @default false
     */
    fresh?: boolean;
  }

  /** Options for `nearest()`. */
  export interface NearestOptions extends RequestOptions {
    /**
     * The most stations to return.
     * @default 5
     */
    limit?: number;

    /** Leave out stations further away than this many meters. */
    radius?: number;

    /** Only stations that can hand one out (or, for `"docks"`, take a bike back) right now. */
    available?: 'bikes' | 'ebikes' | 'docks';
  }

  /** A coordinate. The GBFS spelling `{ lat, lon }` is accepted too. */
  export type Point = { latitude: number; longitude: number } | { lat: number; lon: number };

  /** One station, as returned by `stations()`, `station()` and `nearest()`. */
  export interface Station {
    /** GBFS `station_id`. */
    id: string;

    /** The numeric id 2.x used, or `null` if the feed has none for this station. */
    legacyId: number | null;

    /** Station name, for example `"W 52 St & 11 Ave"`. */
    name: string;

    /** Short station code, for example `"6926.01"`. */
    shortName: string | null;

    /** Latitude in decimal degrees. */
    latitude: number;

    /** Longitude in decimal degrees. */
    longitude: number;

    /** Total docks at the station. */
    capacity: number | null;

    /** GBFS `region_id`. Look it up in the `system_regions` feed. */
    regionId: string | null;

    /** Bikes ready to rent, including e-bikes. */
    bikesAvailable: number;

    /** E-bikes ready to rent. */
    ebikesAvailable: number;

    /** `bikesAvailable` minus `ebikesAvailable`. */
    classicBikesAvailable: number;

    /** Empty docks that accept a return. */
    docksAvailable: number;

    /** Bikes at the station that cannot be rented. */
    bikesDisabled: number;

    /** Docks that are out of service. */
    docksDisabled: number;

    /** The station is on the street. */
    isInstalled: boolean;

    /** The station is letting bikes out. */
    isRenting: boolean;

    /** The station is taking bikes back. */
    isReturning: boolean;

    /** When the station last reported, as a Unix timestamp in seconds. */
    lastReported: number | null;
  }

  /** A `Station` with its distance from the point passed to `nearest()`. */
  export interface NearbyStation extends Station {
    /** Straight-line distance from the point, in meters. */
    distance: number;
  }

  /** A GBFS feed, exactly as served. */
  export interface Feed<T extends object = { [field: string]: unknown }> {
    /** When the feed was last updated, as a Unix timestamp in seconds. */
    last_updated: number;

    /** How many seconds the feed stays current. */
    ttl: number;

    /** GBFS version, when the feed says. */
    version?: string;

    data: T;
  }

  /** One entry of the `station_information` feed. Fields this library does not read are `unknown`. */
  export interface GbfsStationInformation {
    station_id: string;
    name: string;
    short_name?: string;
    lat: number;
    lon: number;
    region_id?: string;
    capacity?: number;
    [field: string]: unknown;
  }

  /** One entry of the `station_status` feed. Fields this library does not read are `unknown`. */
  export interface GbfsStationStatus {
    station_id: string;
    legacy_id?: string;
    num_bikes_available: number;
    num_ebikes_available?: number;
    num_bikes_disabled?: number;
    num_docks_available: number;
    num_docks_disabled?: number;
    is_installed: boolean | number;
    is_renting: boolean | number;
    is_returning: boolean | number;
    last_reported: number;
    [field: string]: unknown;
  }

  /** Query string parameters appended by `get()`. */
  export interface QueryParams {
    [key: string]: string | number | boolean | null | undefined;
  }

  /** Argument to `getStations()`. Only `updateOnly` is read. */
  export interface GetStationsParams {
    /**
     * If true, only `station_status` is fetched and each station has just
     * the live availability fields (no name or coordinates).
     */
    updateOnly?: boolean;
  }

  /**
   * One station in a `StationsResult`, in the shape 2.x used. The first seven
   * fields are always present. The rest come from `station_information` and
   * are missing when you call `getStations({ updateOnly: true })`.
   */
  export interface LegacyStation {
    /**
     * The numeric station id 2.x reported. Falls back to the GBFS `station_id`
     * string for a station the feed gives no legacy id.
     */
    id: number | string;

    /** GBFS `station_id`. */
    stationId: string;

    /** `"Active"` if the station is installed and renting, otherwise `"Not In Service"`. */
    status: 'Active' | 'Not In Service';

    /** Bikes ready to rent, including e-bikes. */
    availableBikes: number;

    /** E-bikes ready to rent. `0` if the feed does not say. */
    availableEbikes: number;

    /** Empty docks. */
    availableDocks: number;

    /** When the station last reported, as a Unix timestamp in seconds. */
    lastReported: number;

    /** Station name, for example `"W 52 St & 11 Ave"`. */
    label?: string;

    /** Short station code. */
    shortName?: string;

    /** Latitude in decimal degrees. */
    latitude?: number;

    /** Longitude in decimal degrees. */
    longitude?: number;

    /** Total docks at the station. */
    capacity?: number;

    /** Street address, or `""` when the feed has none. */
    stationAddress?: string;

    /** The five closest stations, nearest first. */
    nearbyStations?: NearbyLegacyStation[];
  }

  /** One entry of a `LegacyStation`'s `nearbyStations`. */
  export interface NearbyLegacyStation {
    /** The neighbour's `id`, as in `LegacyStation`. */
    id: number | string;

    /** Straight-line distance in miles, as 2.x reported it. */
    distance: number;
  }

  /** What `getStations` passes to its callback on success. */
  export interface StationsResult {
    /** Always `true`. */
    ok: true;

    /** Always `[]`. Kept for 2.x compatibility. */
    meta: never[];

    /** The stations. */
    results: LegacyStation[];

    /** How many stations in `results` have `status: "Active"`. */
    activeStations: number;

    /** `results.length`. */
    totalStations: number;

    /** The `station_status` feed's `last_updated`, as a Unix timestamp in seconds. */
    lastUpdate: number;
  }

  /**
   * What every callback method passes to its callback when something goes wrong:
   * network error, timeout, non-2xx status, invalid JSON, an unexpected
   * payload, or a discontinued method. Check `data.ok` first.
   */
  export interface ErrorResult {
    /** Always `false`. */
    ok: false;

    /** Always `[]`. */
    meta: never[];

    /** Always `[]`. */
    results: never[];

    /** What went wrong. */
    error: string;

    /** The matching `CitibikeError` code, or `"EDISCONTINUED"` for a discontinued method. */
    code?: ErrorCode | 'EDISCONTINUED';
  }
}

type StationInformationFeed = Citibike.Feed<{ stations: Citibike.GbfsStationInformation[] }>;
type StationStatusFeed = Citibike.Feed<{ stations: Citibike.GbfsStationStatus[] }>;

/**
 * A client as the implementation sees it: the public interface plus the feed
 * cache and the in-flight requests, both keyed by URL.
 *
 * @private
 */
interface Client extends Citibike {
  readonly _cache: Map<string, { value: Citibike.Feed<object>; expires: number }>;
  readonly _pending: Map<string, { promise: Promise<Citibike.Feed<object>>; sequence: number }>;
  readonly _generation: { value: number };
  readonly _applied: Map<string, number>;
}

// Callable and constructable. TypeScript has no single type for both, so the
// implementation is checked as a function and asserted at this boundary.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const Citibike: CitibikeConstructor = function (
  this: Client | undefined,
  options?: Citibike.Options
): Citibike | void {
  if (!(this instanceof Citibike)) return new Citibike(options);

  // Default Client Options
  this.defaults = {
    apiKey: null,

    headers: {
      Accept: 'application/json',
      'User-Agent': 'node-citibike/' + pkg.version
    },

    timeout: 10000,
    cache: true,

    restBase: 'https://gbfs.citibikenyc.com/gbfs/en',
    stationInformationURL: '/station_information.json',
    stationStatusURL: '/station_status.json'
  };

  options = definedOnly(options || {});
  this.options = Object.assign({}, this.defaults, options, {
    headers: mergeHeaders(this.defaults.headers, options.headers)
  });

  // Feed cache and in-flight requests, both keyed by URL. Not enumerable, so
  // logging or serialising a client shows only `defaults` and `options`.
  Object.defineProperty(this, '_cache', { value: new Map() });
  Object.defineProperty(this, '_pending', { value: new Map() });
  // Bumped by clearCache(), so a request started before it can't refill the cache.
  Object.defineProperty(this, '_generation', { value: { value: 0 } });
  // Per URL, the sequence number of the newest request whose answer was
  // stored (or that emptied the entry), so an older one can't overwrite it.
  Object.defineProperty(this, '_applied', { value: new Map() });
  // Called without `new`, the branch above already returned a client. Called
  // with `new`, returning `this` is the instance `new` would yield anyway.
  return this;
} as unknown as CitibikeConstructor;

/**
 * A copy of `options` without the keys whose value is `undefined`, so
 * `{ timeout: config.timeout }` with no `config.timeout` keeps the default.
 * Copied over the defaults as is, `undefined` turned the timeout and the
 * cache off and made every station method throw a TypeError.
 *
 * @private
 */
function definedOnly<T extends object>(options: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(options)) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- key and value come from `options` itself
    if (value !== undefined) out[key as keyof T] = value as T[keyof T];
  }
  return out;
}

/**
 * Merges `extra` headers onto `base` case-insensitively so callers passing
 * lowercase names like `user-agent` or `accept` override the defaults instead
 * of sending duplicate combined header values.
 *
 * @private
 */
function mergeHeaders(
  base: { [header: string]: string },
  extra: unknown
): { [header: string]: string } {
  const out: { [header: string]: string } = Object.assign({}, base);
  if (!extra || typeof extra !== 'object') return out;
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    for (const existing of Object.keys(out)) {
      if (existing.toLowerCase() === lower && existing !== key) {
        delete out[existing];
      }
    }
    Object.defineProperty(out, key, {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- values come from caller-supplied headers
      value: value as string,
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  return out;
}

/**
 * `options.timeout` as AbortSignal.timeout accepts it: a whole number of
 * milliseconds up to 2^31 - 1 (Node's signed 32-bit timer limit), or 0 for
 * none. Values above 2^31 - 1 overflow setTimeout and fire after 1ms, and
 * Infinity, "5000" and 2500.5 used to fail every request with a RangeError
 * or TypeError from Node.
 *
 * @private
 */
function timeoutMs(value: unknown): number {
  let ms: number;
  try {
    ms = Number(value);
  } catch {
    // An object with no primitive value, or a Symbol: Number() throws, and
    // every request rejected with that TypeError instead of running.
    return 0;
  }
  if (!(ms > 0) || ms === Infinity) return 0;
  return Math.min(Math.floor(ms), 2147483647);
}

/**
 * Safely converts an unknown error value to a non-empty description string.
 *
 * @private
 */
function describeError(value: unknown): string {
  try {
    return String(value);
  } catch {
    return 'Unknown error';
  }
}

/**
 * Builds the result envelope passed to callbacks on failure.
 *
 * @private
 * @param {String|Error} error Description of what went wrong, or the error itself.
 */
function failure(error: unknown): Citibike.ErrorResult {
  // Callback envelopes stringify whatever was thrown, including the string "undefined".
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const e = error as { message?: unknown; code?: Citibike.ErrorResult['code'] } | null | undefined;
  const result: Citibike.ErrorResult = {
    ok: false,
    meta: [],
    results: [],
    error: describeError((e && e.message) || error)
  };
  if (e && e.code) result.code = e.code;
  return result;
}

/**
 * Hands a result to a 2.x-style callback outside the promise chain, so an
 * exception thrown by the callback surfaces as an ordinary uncaught exception
 * instead of an unhandled rejection.
 *
 * @private
 */
function deliver<T>(promise: Promise<T>, callback: (data: T | Citibike.ErrorResult) => void): void {
  // The chain is discarded: these methods report through the callback, and
  // the callback runs in its own microtask so a throw stays uncaught.
  void promise
    .then(function (data): T | Citibike.ErrorResult {
      return data;
    }, failure)
    .then(function (data) {
      queueMicrotask(function () {
        // oxlint-disable-next-line promise/no-callback-in-promise
        callback(data);
      });
    });
}

/**
 * Resolves a URL or a `/path` against `restBase`.
 *
 * @private
 */
function resolveURL(client: Citibike, url: string): string {
  // A URL option set to null (or anything but a string) is passed on to
  // fetch, which rejects. Reading it with charAt threw from the promise
  // methods synchronously, leaving the other feed's request unhandled.
  if (typeof url !== 'string' || url.charAt(0) != '/') return url;
  // A `restBase` that ends in a slash used to give "…/gbfs/en//station_status.json",
  // which Citi Bike's and Lyft's hosts answer with 403, so every call failed with EHTTP.
  let base = client.options.restBase;
  if (typeof base === 'string') {
    let end = base.length;
    while (end > 0 && base.charAt(end - 1) === '/') end--;
    base = base.slice(0, end);
  }
  return base + url;
}

/**
 * Settles like `promise`, unless `signal` aborts first.
 *
 * @private
 */
function abortedError(url: string, signal: AbortSignal): CitibikeError {
  return new CitibikeError('EABORTED', 'Request to ' + url + ' was aborted', {
    url: url,
    cause: signal.reason
  });
}

function withSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  url: string
): Promise<T> {
  if (!signal) return promise;
  const abortSignal = signal;
  return new Promise(function (resolve, reject) {
    function onAbort() {
      reject(abortedError(url, abortSignal));
    }
    // The request is shared with other callers. Its handlers go on first,
    // so nothing thrown below can leave its rejection unhandled.
    promise.then(
      function (value) {
        abortSignal.removeEventListener('abort', onAbort);
        return resolve(value);
      },
      function (error) {
        abortSignal.removeEventListener('abort', onAbort);
        return reject(error);
      }
    );
    abortSignal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Whether `signal` can be listened to. Anything else given as
 * `options.signal`, such as `{}`, used to throw from inside the shared
 * request's wrapper after the request had started, so a failing feed became
 * an unhandled rejection, which ends a Node process.
 *
 * @private
 */
function isSignal(signal: unknown): signal is AbortSignal {
  return (
    signal !== null &&
    typeof signal === 'object' &&
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- probing an unknown object
    typeof (signal as { addEventListener?: unknown }).addEventListener === 'function' &&
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- probing an unknown object
    typeof (signal as { removeEventListener?: unknown }).removeEventListener === 'function'
  );
}

/**
 * Lets go of a response whose body will not be read, so its connection is
 * not held open. A `fetch` option may return something with no stream to
 * cancel, and a failed cancel is nothing the caller can act on.
 *
 * @private
 */
function discardBody(res: Response): void {
  try {
    const body: unknown = res.body;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- probing what a `fetch` option returned
    const stream = body as { cancel?: () => unknown } | null | undefined;
    if (stream && typeof stream.cancel === 'function') {
      Promise.resolve(stream.cancel()).catch(function () {});
    }
  } catch {
    // Nothing to release.
  }
}

/**
 * Issues one GET request and parses the JSON body. Rejects with a CitibikeError.
 *
 * @private
 * @param {Citibike} client The client whose options apply.
 * @param {String}   url    Absolute URL.
 */
async function request(client: Citibike, url: string): Promise<unknown> {
  const timeout = timeoutMs(client.options.timeout),
    timer = timeout > 0 ? AbortSignal.timeout(timeout) : undefined,
    doFetch = client.options.fetch || globalThis.fetch;
  let res: Response, body: string;

  function transportError(error: unknown, duringBody: boolean) {
    if (timer && timer.aborted) {
      return new CitibikeError('ETIMEDOUT', 'Request timed out after ' + timeout + 'ms', {
        url: url,
        cause: error
      });
    }
    if (duringBody) {
      return new CitibikeError(
        'ENETWORK',
        'Connection closed before response from ' + url + ' finished',
        { url: url, cause: error }
      );
    }
    // fetch() reports "fetch failed" and keeps the useful part in `cause`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const e = error as { message?: unknown; cause?: { message?: unknown } } | null | undefined;
    const causeMessage = e && e.cause && typeof e.cause === 'object' ? e.cause.message : undefined;
    const message =
      (typeof causeMessage === 'string' && causeMessage) ||
      (e && typeof e.message === 'string' && e.message) ||
      describeError(error);
    return new CitibikeError('ENETWORK', message, { url: url, cause: error });
  }

  // The timer is raced as well as passed on: a `fetch` option that ignores
  // `signal` used to hang past the timeout, and every later call joined
  // that request, so the client never answered again.
  function beforeTimeout<V>(step: Promise<V>): Promise<V> {
    if (!timer) return step;
    const t = timer;
    return new Promise(function (resolve, reject) {
      function onTimeout() {
        reject(t.reason);
      }
      if (t.aborted) {
        // The caller receives the timeout error, so absorb any late rejection
        // from the already-started step instead of leaking an unhandled one.
        step.catch(function () {});
        onTimeout();
        return;
      }
      t.addEventListener('abort', onTimeout, { once: true });
      step.then(
        function (value) {
          t.removeEventListener('abort', onTimeout);
          return resolve(value);
        },
        function (error) {
          t.removeEventListener('abort', onTimeout);
          return reject(error);
        }
      );
    });
  }

  try {
    res = await beforeTimeout(
      Promise.resolve(doFetch(url, { headers: client.options.headers, signal: timer }))
    );
  } catch (e) {
    throw transportError(e, false);
  }

  // The status is known once the headers are in, so an error page is not
  // read. Reading it first reported a 503 whose body stalled as ETIMEDOUT,
  // after the whole timeout, and one cut short as ENETWORK, both without the
  // status.
  if (!res.ok) {
    discardBody(res);
    throw new CitibikeError('EHTTP', 'HTTP ' + res.status + ' from ' + url, {
      url: url,
      status: res.status
    });
  }

  try {
    body = await beforeTimeout(Promise.resolve(res.text()));
  } catch (e) {
    throw transportError(e, true);
  }

  try {
    return JSON.parse(body);
  } catch (e) {
    // JSON.parse throws a SyntaxError. The text is part of the public error.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    throw new CitibikeError('EPARSE', 'Invalid JSON from ' + url + ': ' + (e as Error).message, {
      url: url,
      cause: e
    });
  }
}

/**
 * A GBFS feed is an object whose `data` is an object. Anything else is EPAYLOAD.
 *
 * @private
 */
function isFeed(body: unknown): body is Citibike.Feed<object> {
  if (!body || typeof body !== 'object' || !('data' in body)) return false;
  const data = body.data;
  return !!data && typeof data === 'object';
}

/**
 * The cache is keyed by URL, so the value stored for that URL is the feed the
 * caller asked for. `T` is that name; the runtime value was checked by `isFeed`.
 *
 * @private
 */
function asFeed<T extends object>(feed: Citibike.Feed<object>): Citibike.Feed<T> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return feed as Citibike.Feed<T>;
}

/**
 * Numbers requests in the order they start, so the cache can tell an older
 * answer from a newer one.
 *
 * @private
 */
let requestSequence = 0;

/**
 * Fetches a GBFS feed, honouring the feed's own `ttl` and sharing one request
 * between callers that ask for the same URL at the same time.
 *
 * The feed is checked to be an object with an object `data`. That `data` has
 * the shape `T` is taken on trust.
 *
 * @private
 * @param {Citibike} client    The client.
 * @param {String}   url       Absolute feed URL.
 * @param {String}   name      Feed name, used in error messages.
 * @param {Object}   [options] `{ signal, fresh }`.
 */
function fetchFeed<T extends object>(
  client: Client,
  url: string,
  name: string,
  options?: Citibike.RequestOptions,
  validate?: (body: Citibike.Feed<object>) => boolean
): Promise<Citibike.Feed<T>> {
  const signal = options && options.signal,
    fresh = Boolean(options && options.fresh),
    useCache = client.options.cache,
    hit = useCache && !fresh ? client._cache.get(url) : null,
    generation = client._generation.value;

  if (signal && !isSignal(signal)) {
    return Promise.reject(new TypeError('options.signal must be an AbortSignal'));
  }
  if (signal && signal.aborted) return Promise.reject(abortedError(url, signal));
  if (hit && hit.expires > Date.now())
    return withSignal(Promise.resolve(asFeed<T>(hit.value)), signal, url);

  // `fresh` opts out of the shared request too: joining one already in
  // flight returned the data it was asked to skip.
  let pending = fresh ? undefined : client._pending.get(url)?.promise;
  if (!pending) {
    const sequence = ++requestSequence;
    const started: Promise<Citibike.Feed<object>> = request(client, url)
      .then(function (body): Citibike.Feed<object> {
        if (!isFeed(body) || (validate && !validate(body))) {
          throw new CitibikeError('EPAYLOAD', 'Unexpected ' + name + ' payload', { url: url });
        }
        // `ttl` comes from the publisher. Only a finite number is used:
        // comparing an object with 0 converts it to a primitive, which can
        // throw, and JSON.parse reads 1e400 as Infinity.
        const ttl = typeof body.ttl === 'number' && Number.isFinite(body.ttl) ? body.ttl : 0;
        // A request that was in flight when clearCache() ran must not
        // put its older answer back.
        if (generation !== client._generation.value) {
          return body;
        }
        // Nor may one that a newer request (a `fresh` call that started
        // later) has already answered: it would bring back older data.
        const applied = client._applied.get(url);
        if (applied !== undefined && applied > sequence) {
          return body;
        }
        client._applied.set(url, sequence);
        // Drop an older in-flight request so later callers cannot coalesce
        // onto data older than what this request just applied.
        const active = client._pending.get(url);
        if (active && active.sequence < sequence) client._pending.delete(url);
        const expires = Date.now() + ttl * 1000;
        if (useCache && ttl > 0 && Number.isFinite(expires)) {
          client._cache.set(url, { value: body, expires });
        } else {
          client._cache.delete(url);
        }
        return body;
      })
      .finally(function () {
        if (client._pending.get(url)?.promise === started) client._pending.delete(url);
      });
    if (!fresh) client._pending.set(url, { promise: started, sequence: sequence });
    pending = started;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- in-flight request for this same URL
  return withSignal(pending as Promise<Citibike.Feed<T>>, signal, url);
}

/**
 * Fetches a feed that must carry `data.stations`.
 *
 * @private
 */
function fetchStationFeed(
  client: Client,
  name: 'station_information',
  options?: Citibike.RequestOptions
): Promise<StationInformationFeed>;
function fetchStationFeed(
  client: Client,
  name: 'station_status',
  options?: Citibike.RequestOptions
): Promise<StationStatusFeed>;
function fetchStationFeed(
  client: Client,
  name: 'station_information' | 'station_status',
  options?: Citibike.RequestOptions
): Promise<StationInformationFeed | StationStatusFeed>;
function fetchStationFeed(
  client: Client,
  name: 'station_information' | 'station_status',
  options?: Citibike.RequestOptions
): Promise<StationInformationFeed | StationStatusFeed> {
  const path =
      name === 'station_status'
        ? client.options.stationStatusURL
        : client.options.stationInformationURL,
    url = resolveURL(client, path);
  return fetchFeed<{ stations: unknown }>(client, url, name, options, isStationFeed).then(
    function (feed) {
      // A generic feed() call for this URL may have cached a non-station
      // payload before a station reader ran. Evict only that entry.
      if (!isStationFeed(feed)) {
        const cached = client._cache.get(url);
        if (cached && cached.value === feed) client._cache.delete(url);
        throw new CitibikeError('EPAYLOAD', 'Unexpected ' + name + ' payload', { url: url });
      }
      // Field types are the GBFS trust boundary: the entry checks are what we can do here.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      return feed as StationInformationFeed | StationStatusFeed;
    }
  );
}

function isStationFeed(feed: Citibike.Feed<object>): boolean {
  // A null or non-object entry used to surface as a TypeError from the join
  // ("reading 'station_id'"), not the documented EPAYLOAD.
  return (
    'stations' in feed.data &&
    Array.isArray(feed.data.stations) &&
    feed.data.stations.every(isPlainEntry)
  );
}

function isPlainEntry(entry: unknown): boolean {
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry);
}

/**
 * Great-circle distance between two coordinates, in meters.
 *
 * @private
 */
function haversine(lat1: number, lon1: number, lat2: number, lon2: number): number {
  // At either pole longitude is degenerate, and both antimeridian longitudes
  // describe the same meridian. Avoid cos(π/2) and sin(π) roundoff.
  if (
    Math.abs(lat1) === 90 ||
    Math.abs(lat2) === 90 ||
    (Math.abs(lon1) === 180 && Math.abs(lon2) === 180)
  ) {
    lon2 = lon1;
  }

  const rad = Math.PI / 180,
    dLat = (lat2 - lat1) * rad,
    dLon = (lon2 - lon1) * rad,
    a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Reads `{ latitude, longitude }` (or the GBFS spelling `{ lat, lon }`) and
 * throws a TypeError unless both are finite numbers in range.
 *
 * @private
 */
function coordinates(point: Citibike.Point, what: string): { latitude: number; longitude: number } {
  // Callers without types can pass anything, so every field is looked up defensively.
  const p = point as
    | { latitude?: unknown; longitude?: unknown; lat?: unknown; lon?: unknown }
    | null
    | undefined;
  const lat = p && (p.latitude != null ? p.latitude : p.lat),
    lon = p && (p.longitude != null ? p.longitude : p.lon);
  if (
    typeof lat !== 'number' ||
    typeof lon !== 'number' ||
    !isFinite(lat) ||
    !isFinite(lon) ||
    Math.abs(lat) > 90 ||
    Math.abs(lon) > 180
  ) {
    throw new TypeError(what + ' must be { latitude, longitude } with numbers in range');
  }
  return { latitude: lat, longitude: lon };
}

/**
 * Whether a station from the feed has coordinates that can be measured from:
 * finite numbers in range, as `coordinates()` asks of the caller's point.
 * JSON.parse reads 1e400 as Infinity, and the haversine of anything out of
 * range is not a distance.
 *
 * @private
 */
function hasCoordinates(lat: unknown, lon: unknown): boolean {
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
 * Numeric legacy id of a `station_status` entry, or null when it has none.
 *
 * @private
 */
function legacyId(st: Citibike.GbfsStationStatus): number | null {
  // Only a string or number is converted: String() on an object from the
  // feed such as {"toString":0} throws. Reject digit strings that overflow
  // IEEE 754 doubles to Infinity.
  const id: unknown = st && st.legacy_id;
  if ((typeof id !== 'string' && typeof id !== 'number') || !/^\d+$/.test(String(id))) {
    return null;
  }
  const n = Number(id);
  return Number.isFinite(n) ? n : null;
}

/**
 * A count from `station_status`, or 0 unless it is a finite number. The feed
 * is published by a third party, and arithmetic or comparison on anything else
 * converts it to a primitive, which can throw.
 *
 * @private
 */
function count(value: unknown): number {
  // GBFS counts are non-negative integers. A negative or fractional one came
  // through as is (the Worker already clamps them), and a bike count of -4
  // made `classicBikesAvailable` and the 2.x `availableBikes` disagree.
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/**
 * A GBFS flag: `true` (2.x) or `1` (1.1). Anything else is false. `!!` read
 * the strings `"false"` and `"0"` as true, so a closed station was listed as
 * renting.
 *
 * @private
 */
function flag(value: unknown): boolean {
  return value === true || value === 1;
}

/**
 * A GBFS id as the string the join and the `Station` type use. Ids are
 * strings in the spec, but a feed that writes `72` in one file and `"72"` in
 * the other lost every station from the join, and `station("72")` never
 * matched a numeric id. Anything other than a string or finite number is no id.
 *
 * @private
 */
function stationKey(value: unknown): string | null {
  if (typeof value === 'string') return value;
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : null;
}

/**
 * `capacity` from `station_information`: a whole number of docks, or null
 * when the feed has none it can be read as. A string such as `"39"`, a
 * negative number or an object used to come through as served, so
 * `Station.capacity` was not the `number | null` it is declared as.
 *
 * @private
 */
function capacityOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : null;
}

/**
 * `last_reported`: a finite number of seconds, or null.
 *
 * @private
 */
function timestampOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Joins the two station feeds into {@link Station} objects, in
 * `station_information` order.
 *
 * @private
 */
function joinStations(info: StationInformationFeed, status: StationStatusFeed): Citibike.Station[] {
  const statusById = new Map<string, Citibike.GbfsStationStatus>();
  status.data.stations.forEach(function (st) {
    const key = stationKey(st.station_id);
    if (key !== null) statusById.set(key, st);
  });

  // A station listed twice in station_information used to come out twice.
  // The last entry wins, as it does for station_status above, and the station
  // keeps the place of its first entry. An entry with no station_id is no
  // station: two of them, one in each feed, used to be joined as if
  // `undefined` were an id.
  const infoById = new Map<string, Citibike.GbfsStationInformation>();
  info.data.stations.forEach(function (meta) {
    const key = stationKey(meta.station_id);
    if (key !== null) infoById.set(key, meta);
  });

  const stations: Citibike.Station[] = [];
  infoById.forEach(function (meta, key) {
    const st = statusById.get(key);
    if (!st) return; // no live status (yet) for this station
    const bikes = count(st.num_bikes_available),
      ebikes = count(st.num_ebikes_available);
    stations.push({
      id: key,
      legacyId: legacyId(st),
      // Text fields read like ids: a string, or a finite number as its string.
      // Anything else (an object, an array) is no value.
      name: stationKey(meta.name) ?? '',
      shortName: stationKey(meta.short_name),
      latitude: meta.lat,
      longitude: meta.lon,
      capacity: capacityOf(meta.capacity),
      regionId: stationKey(meta.region_id),
      bikesAvailable: bikes,
      ebikesAvailable: ebikes,
      classicBikesAvailable: Math.max(0, bikes - ebikes),
      docksAvailable: count(st.num_docks_available),
      bikesDisabled: count(st.num_bikes_disabled),
      docksDisabled: count(st.num_docks_disabled),
      isInstalled: flag(st.is_installed),
      isRenting: flag(st.is_renting),
      isReturning: flag(st.is_returning),
      lastReported: timestampOf(st.last_reported)
    });
  });
  return stations;
}

// The public methods are documented on the `Citibike` interface above.

Citibike.prototype.stations = function (this: Client, options?: Citibike.RequestOptions) {
  return Promise.all([
    fetchStationFeed(this, 'station_information', options),
    fetchStationFeed(this, 'station_status', options)
  ]).then(function (feeds) {
    return joinStations(feeds[0], feeds[1]);
  });
};

Citibike.prototype.station = function (
  this: Client,
  id: string | number,
  options?: Citibike.RequestOptions
) {
  let wanted: string;
  try {
    wanted = String(id);
  } catch {
    // String() throws for an object with no usable toString, such as
    // Object.create(null). A promise method rejects; it does not throw.
    return Promise.reject(new TypeError('id must be a string or a number'));
  }
  return this.stations(options).then(function (stations) {
    // The GBFS id first, then the legacy id, then the short name. One pass
    // over all three returned whichever station came first in the feed, so a
    // station whose short name was "72" hid the station whose id is 72. And
    // an empty id is no short name: station("") returned the first station
    // the feed gave an empty `short_name`.
    return (
      stations.find(function (s) {
        return s.id === wanted;
      }) ||
      stations.find(function (s) {
        // Keep legacy IDs in the station data for compatibility, but never
        // use a potentially rounded number to identify a station.
        return Number.isSafeInteger(s.legacyId) && String(s.legacyId) === wanted;
      }) ||
      stations.find(function (s) {
        return wanted !== '' && s.shortName === wanted;
      }) ||
      null
    );
  });
};

Citibike.prototype.nearest = function (
  this: Client,
  point: Citibike.Point,
  options?: Citibike.NearestOptions
) {
  let origin: { latitude: number; longitude: number },
    limit: number,
    radius: number,
    available: Citibike.NearestOptions['available'];
  try {
    origin = coordinates(point, 'point');
    options = options || {};
    limit = options.limit == null ? NEARBY_COUNT : options.limit;
    radius = options.radius == null ? Infinity : options.radius;
    available = options.available;
    if (!Number.isInteger(limit) || limit < 1)
      throw new TypeError('options.limit must be a positive integer');
    if (typeof radius !== 'number' || !(radius >= 0))
      throw new TypeError('options.radius must be a number of meters');
    if (available != null && ['bikes', 'ebikes', 'docks'].indexOf(available) === -1) {
      throw new TypeError('options.available must be "bikes", "ebikes" or "docks"');
    }
  } catch (e) {
    return Promise.reject(e);
  }

  return this.stations(options).then(function (stations) {
    return stations
      .filter(function (s) {
        if (!hasCoordinates(s.latitude, s.longitude)) return false;
        if (available === 'bikes') return s.isInstalled && s.isRenting && s.bikesAvailable > 0;
        if (available === 'ebikes') return s.isInstalled && s.isRenting && s.ebikesAvailable > 0;
        if (available === 'docks') return s.isInstalled && s.isReturning && s.docksAvailable > 0;
        return true;
      })
      .map(function (s): Citibike.NearbyStation {
        return Object.assign({}, s, {
          distance: haversine(origin.latitude, origin.longitude, s.latitude, s.longitude)
        });
      })
      .filter(function (s) {
        return s.distance <= radius;
      })
      .toSorted(function (a, b) {
        return a.distance - b.distance;
      })
      .slice(0, limit);
  });
};

Citibike.prototype.feed = function <T extends object>(
  this: Client,
  name: string,
  options?: Citibike.RequestOptions
): Promise<Citibike.Feed<T>> {
  if (typeof name !== 'string' || name === '') {
    return Promise.reject(new TypeError('feed name must be a non-empty string'));
  }
  if (name === 'station_information' || name === 'station_status') {
    // The overloads name the feed; the implementation returns the caller's T.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return fetchStationFeed(this, name, options) as Promise<Citibike.Feed<T>>;
  }
  // URL schemes are case-insensitive: "HTTPS://..." is an absolute URL too.
  const url = /^https?:/i.test(name)
    ? name
    : resolveURL(this, name.charAt(0) === '/' ? name : '/' + name + '.json');
  return fetchFeed<T>(this, url, name, options);
};

Citibike.prototype.clearCache = function (this: Client) {
  this._cache.clear();
  this._pending.clear();
  this._applied.clear();
  this._generation.value += 1;
  return this;
};

Citibike.prototype.get = function (
  this: Client,
  url: string,
  params: Citibike.QueryParams | null | ((data: any) => void),
  callback?: (data: any) => void
) {
  if (typeof params === 'function') {
    callback = params;
    params = null;
  }

  if (typeof callback !== 'function') {
    throw new Error('ERROR: Invalid callback function.');
  }

  if (url == null) {
    throw new Error('ERROR: Invalid URL called.');
  }

  url = resolveURL(this, url);

  // A URL that already has a query string gets `&`, not a second `?`. A URL
  // that is not a string is passed on as is and fails with ENETWORK through
  // the callback; with params it used to throw a TypeError from `indexOf`.
  // The query string goes before a `#fragment`: after it, the parameters
  // were part of the fragment, which is never sent.
  if (typeof url === 'string' && params != null && Object.keys(params).length > 0) {
    const hash = url.indexOf('#'),
      fragment = hash === -1 ? '' : url.slice(hash),
      target = hash === -1 ? url : url.slice(0, hash),
      separator = target.indexOf('?') === -1 ? '?' : /[?&]$/.test(target) ? '' : '&';
    url = target + separator + querystring.stringify(params) + fragment;
  }

  deliver(request(this, url), callback);

  return this;
};

Citibike.prototype.getStations = function (
  this: Client,
  params:
    | Citibike.GetStationsParams
    | null
    | ((data: Citibike.StationsResult | Citibike.ErrorResult) => void),
  callback?: (data: Citibike.StationsResult | Citibike.ErrorResult) => void
) {
  if (typeof params === 'function') {
    callback = params;
    params = null;
  }

  if (typeof callback !== 'function') {
    throw new Error('ERROR: Invalid callback function.');
  }

  const updateOnly = !!(params && params.updateOnly),
    status = fetchStationFeed(this, 'station_status'),
    info = updateOnly ? Promise.resolve(null) : fetchStationFeed(this, 'station_information');

  // Both requests are in flight; a station_status failure is reported first.
  info.catch(function () {});

  deliver(
    status.then(function (statusFeed) {
      return info.then(function (infoFeed) {
        return buildStations(statusFeed, infoFeed);
      });
    }),
    callback
  );

  return this;
};

/**
 * Maps GBFS station feeds onto the 2.x station result shape.
 *
 * @private
 * @param {Object} status  Parsed station_status feed.
 * @param {Object} info    Parsed station_information feed, or null for updateOnly.
 */
function buildStations(
  status: StationStatusFeed,
  info: StationInformationFeed | null
): Citibike.StationsResult {
  // A Map: ids like "toString" or "__proto__" found Object.prototype members.
  const infoById = new Map<string, Citibike.GbfsStationInformation>();
  if (info) {
    info.data.stations.forEach(function (s) {
      const key = stationKey(s.station_id);
      if (key !== null) infoById.set(key, s);
    });
  }

  // A station listed twice in station_status used to be in `results` twice,
  // counted twice, and named among its own `nearbyStations`. As in
  // stations(), the last entry wins and keeps the place of the first.
  const latest = new Map<string, Citibike.GbfsStationStatus>();
  status.data.stations.forEach(function (st) {
    const key = stationKey(st.station_id);
    if (key !== null) latest.set(key, st);
  });
  const listed = new Set<string>();

  // Track unsafe numeric legacy_ids by canonical digit string so distinct
  // values that round to the same IEEE 754 double fall back to station_id
  // instead of colliding in results and nearbyStations. Non-colliding unsafe
  // IDs stay numeric for compatibility with existing feeds and snapshots.
  const entries: {
    key: string | null;
    st: Citibike.GbfsStationStatus;
    meta: Citibike.GbfsStationInformation | undefined;
    legacy: number | null;
  }[] = [];
  const unsafeRaw = new Map<number, string>();
  const collided = new Set<number>();

  status.data.stations.forEach(function (entry) {
    const key = stationKey(entry.station_id);
    if (key !== null && listed.has(key)) return;
    if (key !== null) listed.add(key);
    const st = (key !== null && latest.get(key)) || entry;
    const meta = info && key !== null ? infoById.get(key) : undefined;
    if (info && !meta) return; // status for a station not (yet) in station_information
    const legacy = legacyId(st);
    if (legacy !== null && !Number.isSafeInteger(legacy)) {
      const canonical = String(st.legacy_id).replace(/^0+(?=\d)/, '');
      const prev = unsafeRaw.get(legacy);
      if (prev === undefined) unsafeRaw.set(legacy, canonical);
      else if (prev !== canonical) collided.add(legacy);
    }
    entries.push({ key: key, st: st, meta: meta, legacy: legacy });
  });

  let active = 0;
  const results: Citibike.LegacyStation[] = [];

  entries.forEach(function (item) {
    const key = item.key,
      st = item.st,
      meta = item.meta,
      legacy = item.legacy;
    const isActive = flag(st.is_installed) && flag(st.is_renting);
    const station: Citibike.LegacyStation = {
      // A numeric station_id becomes its string, as in stations(). Anything
      // that is no id at all is passed on as served, as before.
      id: legacy !== null && !collided.has(legacy) ? legacy : key !== null ? key : st.station_id,
      stationId: key !== null ? key : st.station_id,
      status: isActive ? 'Active' : 'Not In Service',
      // Read like stations() reads them: a virtual station has no
      // num_docks_available, and a count that is not a finite number
      // (null, "2", an object) used to come through as is.
      availableBikes: count(st.num_bikes_available),
      availableEbikes: count(st.num_ebikes_available),
      availableDocks: count(st.num_docks_available),
      lastReported: st.last_reported
    };

    if (meta) {
      station.label = meta.name;
      station.shortName = meta.short_name;
      station.latitude = meta.lat;
      station.longitude = meta.lon;
      // The same whole-number check as stations(): a string or negative
      // capacity from the feed is undefined here, not passed on as served.
      station.capacity = capacityOf(meta.capacity) ?? undefined;
      station.stationAddress = typeof meta.address === 'string' ? meta.address : '';
    }

    if (isActive) active++;
    results.push(station);
  });

  if (info) addNearbyStations(results);

  return {
    ok: true,
    meta: [],
    results: results,
    activeStations: active,
    totalStations: results.length,
    lastUpdate: status.last_updated
  };
}

/**
 * Gives every station the `nearbyStations` list 2.x had: its closest
 * neighbours as `{ id, distance }`, nearest first, with `distance` in miles.
 *
 * Stations are walked in latitude order, outwards from each one, and the walk
 * stops as soon as the latitude gap alone is wider than the furthest neighbour
 * kept so far. That keeps a few thousand stations well under a full pairwise scan.
 *
 * @private
 * @param {Object[]} stations 2.x-shaped stations; mutated in place.
 */
function addNearbyStations(stations: Citibike.LegacyStation[]): void {
  type Located = Citibike.LegacyStation & { latitude: number; longitude: number };

  const located = stations
    .filter(function (s): s is Located {
      s.nearbyStations = [];
      // An infinite latitude used to walk past the end of the list (a
      // TypeError that failed the whole call) and an infinite longitude
      // gave neighbours a NaN distance.
      return hasCoordinates(s.latitude, s.longitude);
    })
    .toSorted(function (a, b) {
      return a.latitude - b.latitude;
    });

  const metersPerDegree = (EARTH_RADIUS_M * Math.PI) / 180;

  located.forEach(function (s, pos) {
    const best: { id: number | string; meters: number }[] = [];
    let lo = pos - 1,
      hi = pos + 1;

    while (lo >= 0 || hi < located.length) {
      const gapLo = lo >= 0 ? s.latitude - located[lo].latitude : Infinity,
        gapHi = hi < located.length ? located[hi].latitude - s.latitude : Infinity,
        other = gapLo <= gapHi ? located[lo--] : located[hi++],
        gap = Math.min(gapLo, gapHi) * metersPerDegree;

      if (best.length === NEARBY_COUNT && gap > best[NEARBY_COUNT - 1].meters) break;

      const meters = haversine(s.latitude, s.longitude, other.latitude, other.longitude);
      let at = best.length;
      while (at > 0 && best[at - 1].meters > meters) at--;
      if (at < NEARBY_COUNT) {
        best.splice(at, 0, { id: other.id, meters: meters });
        if (best.length > NEARBY_COUNT) best.pop();
      }
    }

    s.nearbyStations = best.map(function (n) {
      return { id: n.id, distance: n.meters / METERS_PER_MILE };
    });
  });
}

type DiscontinuedCallback = (data: Citibike.ErrorResult) => void;

Citibike.prototype.getBranches = function (
  this: Client,
  params: object | null | DiscontinuedCallback,
  callback?: DiscontinuedCallback
) {
  return discontinued(this, 'getBranches()', params, callback);
};

Citibike.prototype.getHelmets = function (
  this: Client,
  params: object | null | DiscontinuedCallback,
  callback?: DiscontinuedCallback
) {
  return discontinued(this, 'getHelmets()', params, callback);
};

/** @private */
function isDiscontinuedCallback(
  value: object | null | DiscontinuedCallback
): value is DiscontinuedCallback {
  return typeof value === 'function';
}

function discontinued(
  client: Client,
  name: string,
  params: object | null | DiscontinuedCallback,
  callback?: DiscontinuedCallback
): Client {
  if (isDiscontinuedCallback(params)) callback = params;
  if (typeof callback !== 'function') {
    throw new Error('ERROR: Invalid callback function.');
  }
  const result = failure(name + ' ' + DISCONTINUED);
  result.code = 'EDISCONTINUED';
  process.nextTick(callback, result);
  return client;
}

/**
 * Straight-line (great-circle) distance between two points, in meters.
 * A static helper: call it as `Citibike.distance(a, b)`.
 *
 * @private
 * @param {Object} a `{ latitude, longitude }`.
 * @param {Object} b `{ latitude, longitude }`.
 */
function distance(a: Citibike.Point, b: Citibike.Point): number {
  const from = coordinates(a, 'a'),
    to = coordinates(b, 'b');
  return haversine(from.latitude, from.longitude, to.latitude, to.longitude);
}

/*
 * The types as the API reference page lists them. scripts/build-docs.js reads
 * the `@typedef` blocks below; the compiler ignores them. They describe the
 * interfaces in `namespace Citibike` above, so change both together.
 */

/**
 * Client options. Pass any of these to `new Citibike(options)`.
 *
 * @typedef {Object} Options
 * @property {String}  [restBase='https://gbfs.citibikenyc.com/gbfs/en']  Base URL for feeds and for paths that start with `/`.
 *   Lyft hosts the same feeds at `https://gbfs.lyft.com/gbfs/1.1/bkn/en`.
 * @property {String}  [stationInformationURL='/station_information.json']  Path of the station information feed, relative to `restBase`.
 * @property {String}  [stationStatusURL='/station_status.json']  Path of the station status feed, relative to `restBase`.
 * @property {Number}  [timeout=10000]  How long one request may take, in milliseconds, from start to the end of the body. `0` turns the timeout off.
 * @property {Boolean} [cache=true]  Keep each feed in memory for as long as its own `ttl` says. `false` fetches on every call.
 * @property {Object}  [headers]  Extra request headers. Merged over the defaults
 *   (`Accept: application/json` and `User-Agent: node-citibike/<version>`).
 * @property {Function} [fetch]  A `fetch` implementation to use instead of the global one, for proxies, retries or tests.
 * @property {String}  [apiKey=null]  Stored on `client.options.apiKey` but not sent anywhere. Kept for code written against 2.x.
 */

/**
 * Per-call options accepted by every promise method.
 *
 * @typedef {Object} RequestOptions
 * @property {AbortSignal} [signal]  Abort the call. The promise rejects with a {@link CitibikeError} whose `code` is `"EABORTED"`.
 * @property {Boolean}     [fresh=false]  Skip the cache and fetch the feeds again.
 */

/**
 * One station, as returned by {@link Citibike#stations}, {@link Citibike#station}
 * and {@link Citibike#nearest}.
 *
 * @typedef {Object} Station
 * @property {String}       id                     GBFS `station_id`.
 * @property {Number|null}  legacyId               The numeric id 2.x used, or `null` if the feed has none for this station.
 * @property {String}       name                   Station name, for example `"W 52 St & 11 Ave"`.
 * @property {String|null}  shortName              Short station code, for example `"6926.01"`.
 * @property {Number}       latitude               Latitude in decimal degrees.
 * @property {Number}       longitude              Longitude in decimal degrees.
 * @property {Number|null}  capacity               Total docks at the station.
 * @property {String|null}  regionId               GBFS `region_id`. Look it up in the `system_regions` feed.
 * @property {Number}       bikesAvailable         Bikes ready to rent, including e-bikes.
 * @property {Number}       ebikesAvailable        E-bikes ready to rent.
 * @property {Number}       classicBikesAvailable  `bikesAvailable` minus `ebikesAvailable`.
 * @property {Number}       docksAvailable         Empty docks that accept a return.
 * @property {Number}       bikesDisabled          Bikes at the station that cannot be rented.
 * @property {Number}       docksDisabled          Docks that are out of service.
 * @property {Boolean}      isInstalled            The station is on the street.
 * @property {Boolean}      isRenting              The station is letting bikes out.
 * @property {Boolean}      isReturning            The station is taking bikes back.
 * @property {Number|null}  lastReported           When the station last reported, as a Unix timestamp in seconds.
 */

/**
 * A {@link Station} with its distance from the point passed to {@link Citibike#nearest}.
 * It has every `Station` field, plus:
 *
 * @typedef {Object} NearbyStation
 * @property {Number}  distance  Straight-line distance from the point, in meters.
 */

/**
 * What every promise method rejects with. It is an `Error`, exported as
 * `Citibike.CitibikeError`, with these extra fields:
 *
 * @typedef {Object} CitibikeError
 * @property {String}       code     `"ETIMEDOUT"`, `"EABORTED"`, `"ENETWORK"`, `"EHTTP"`, `"EPARSE"` or `"EPAYLOAD"`.
 * @property {String}       message  What went wrong.
 * @property {String|null}  url      The URL that was requested.
 * @property {Number|null}  status   The HTTP status, when `code` is `"EHTTP"`.
 * @property {Error}        [cause]  The underlying error, when there is one.
 */

/**
 * One station in a {@link StationsResult}, in the shape 2.x used. The first
 * seven fields are always present. The rest come from `station_information`
 * and are missing when you call `getStations({ updateOnly: true })`.
 *
 * @typedef {Object} LegacyStation
 * @property {Number|String}  id       The numeric station id 2.x reported. Falls back to the GBFS `station_id` string
 *                                     for a station the feed gives no legacy id.
 * @property {String}  stationId       GBFS `station_id`.
 * @property {String}  status          `"Active"` if the station is installed and renting, otherwise `"Not In Service"`.
 * @property {Number}  availableBikes  Bikes ready to rent, including e-bikes.
 * @property {Number}  availableEbikes E-bikes ready to rent. `0` if the feed does not say.
 * @property {Number}  availableDocks  Empty docks.
 * @property {Number}  lastReported    When the station last reported, as a Unix timestamp in seconds.
 * @property {String}  [label]         Station name, for example `"W 52 St & 11 Ave"`.
 * @property {String}  [shortName]     Short station code.
 * @property {Number}  [latitude]      Latitude in decimal degrees.
 * @property {Number}  [longitude]     Longitude in decimal degrees.
 * @property {Number}  [capacity]      Total docks at the station.
 * @property {String}  [stationAddress] Street address, or `""` when the feed has none.
 * @property {Object[]} [nearbyStations] The five closest stations as `{ id, distance }`, nearest first, with `distance` in miles.
 */

/**
 * What {@link Citibike#getStations} passes to its callback on success.
 *
 * @typedef {Object} StationsResult
 * @property {Boolean}   ok              Always `true`.
 * @property {Array}     meta            Always `[]`. Kept for 2.x compatibility.
 * @property {LegacyStation[]} results   The stations.
 * @property {Number}    activeStations  How many stations in `results` have `status: "Active"`.
 * @property {Number}    totalStations   `results.length`.
 * @property {Number}    lastUpdate      The `station_status` feed's `last_updated`, as a Unix timestamp in seconds.
 */

/**
 * What every callback method passes to its callback when something goes wrong:
 * network error, timeout, non-2xx status, invalid JSON, an unexpected payload,
 * or a discontinued method. Check `data.ok` first.
 *
 * @typedef {Object} ErrorResult
 * @property {Boolean}  ok       Always `false`.
 * @property {Array}    meta     Always `[]`.
 * @property {Array}    results  Always `[]`.
 * @property {String}   error    What went wrong.
 * @property {String}   [code]   The matching {@link CitibikeError} code, or `"EDISCONTINUED"` for a discontinued method.
 */

// The package's value is the constructor itself, with the named exports as
// properties of it. Node finds a CommonJS module's named exports for
// `import { CitibikeError } from "citibike"` by scanning this file's compiled
// text for `module.exports.<name> =`, so they are written out in that form
// rather than as `Citibike.<name> =`. `export =` gives the declarations their
// shape and compiles to a second, identical `module.exports = Citibike`.
module.exports = Citibike;
module.exports.Citibike = Citibike;
module.exports.CitibikeError = CitibikeError;
module.exports.distance = distance;
module.exports.default = Citibike;

export = Citibike;
