/**
 * Edge cache in front of Citi Bike's station_status feed.
 *
 * Browsers cannot read the GBFS host (no CORS). This Worker fetches one
 * station_status URL, stores a compact JSON in the Cache API for the feed
 * ttl, and answers every other request in the colo from that cache.
 * Upstream sees about one request per minute per colo. Each viewer request
 * still invokes the Worker; see README.md for the free-tier arithmetic.
 *
 * No secrets. No other upstream hosts. No second try on failure.
 */

// GBFS 1.1. The 2.3 station_status file drops legacy_id, which is the id
// the map matches. One host, no fallback fetch.
// Not exported. A string export on the Worker entry is not a handler, and
// workerd refuses to start.
const UPSTREAM = 'https://gbfs.lyft.com/gbfs/1.1/bkn/en/station_status.json';
const PAGES_ORIGIN = 'https://cascadiacollections.github.io';
const MAX_BODY = 5 * 1024 * 1024;
const TTL = 60;
const COUNT_MAX = 2147483647;

// A whole number from 0 to `max` read from the feed, or 0. The feed is a third
// party's: `| 0` threw on an object such as {"toString":0}, failing the whole
// response over one station, and wrapped values past 2^31 - 1 to negative
// numbers (last_updated does that in January 2038).
function whole(value, max) {
  if (typeof value !== 'number' && typeof value !== 'string') return 0;
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(Math.trunc(n), max)) : 0;
}

// A GBFS flag: true (2.x) or 1 (1.1). The strings "false" and "0" are
// truthy, so `&&` marked a closed station as renting.
function flag(value) {
  return value === true || value === 1;
}

// A string or finite number. String() on an object can throw, and JSON
// writes an infinite id (1e400) as null.
function idOf(value) {
  return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))
    ? value
    : null;
}

export function compactStatus(feed) {
  const list = feed && feed.data && Array.isArray(feed.data.stations) ? feed.data.stations : null;
  if (!list) throw new Error('Unexpected station_status payload');

  // Match getStations: stale rows must not contribute legacy IDs or collisions.
  const latest = new Map();
  for (let i = 0; i < list.length; i++) {
    const key = idOf(list[i]?.station_id);
    if (key !== null && key !== '') latest.set(String(key), i);
  }

  // Track unsafe numeric legacy_ids by canonical digit string so distinct
  // values that round to the same IEEE 754 double fall back to station_id
  // instead of colliding and dropping a station. Non-colliding unsafe IDs
  // stay numeric so live rows still join against site/data/stations.json.
  const unsafeRaw = new Map();
  const collided = new Set();
  const parsed = [];
  for (let i = 0; i < list.length; i++) {
    const st = list[i];
    if (!st) continue;
    const key = idOf(st.station_id);
    if (key !== null && key !== '' && latest.get(String(key)) !== i) continue;
    const legacy = idOf(st.legacy_id);
    const legacyText = legacy !== null ? String(legacy) : '';
    const parsedLegacy = /^\d+$/.test(legacyText) ? Number(legacyText) : Number.NaN;
    if (Number.isFinite(parsedLegacy) && !Number.isSafeInteger(parsedLegacy)) {
      const canonical = legacyText.replace(/^0+(?=\d)/, '');
      const prev = unsafeRaw.get(parsedLegacy);
      if (prev === undefined) unsafeRaw.set(parsedLegacy, canonical);
      else if (prev !== canonical) collided.add(parsedLegacy);
    }
    parsed.push([st, parsedLegacy]);
  }

  const byId = new Map();
  for (let i = 0; i < parsed.length; i++) {
    const st = parsed[i][0];
    const parsedLegacy = parsed[i][1];
    const fallback = idOf(st.station_id);
    const id =
      Number.isFinite(parsedLegacy) && !collided.has(parsedLegacy)
        ? parsedLegacy
        : fallback !== null && fallback !== ''
          ? String(fallback)
          : null;
    if (id === null) continue;
    byId.set(id, [
      id,
      whole(st.num_bikes_available, COUNT_MAX),
      whole(st.num_ebikes_available, COUNT_MAX),
      whole(st.num_docks_available, COUNT_MAX),
      flag(st.is_installed) && flag(st.is_renting) ? 1 : 0
    ]);
  }

  // Numeric ids first, in numeric order, then string ids in code-unit order.
  // Comparing a number with a string as text was not a consistent order
  // (9 < 10 as numbers, 10 < "10a" and "10a" < 9 as text), so the rows came
  // out in an order that depended on the feed's.
  const s = Array.from(byId.values());
  s.sort(function (a, b) {
    const an = typeof a[0] === 'number';
    const bn = typeof b[0] === 'number';
    if (an && bn) return a[0] - b[0];
    if (an !== bn) return an ? -1 : 1;
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });

  return { t: whole(feed.last_updated, Number.MAX_SAFE_INTEGER), ttl: TTL, s: s };
}

function log(level, fields) {
  const line = JSON.stringify(fields);
  if (level === 'error') console.error(line);
  else console.log(line);
}

// Workers often hide the socket error on Error.cause. Keep that chain in
// the logs. The client only ever sees a fixed sentence.
function errorText(err) {
  const parts = [];
  const seen = new Set();
  let current = err;
  while (current != null && parts.length < 4 && !seen.has(current)) {
    seen.add(current);
    if (typeof current === 'string') {
      parts.push(current);
      break;
    }
    try {
      const name = current.name ? String(current.name) : 'Error';
      const message = current instanceof Error ? current.message : String(current);
      parts.push(name + ': ' + message);
      current = current.cause;
    } catch {
      // A cause can be any value, including an object without a prototype.
      parts.push('[unprintable error]');
      break;
    }
  }
  return parts.join(' | ');
}

function errorMessage(err) {
  try {
    return String(err instanceof Error ? err.message : err);
  } catch {
    return '[unprintable error]';
  }
}

function corsHeaders(extra) {
  const headers = new Headers(extra || {});
  headers.set('Access-Control-Allow-Origin', PAGES_ORIGIN);
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set('Access-Control-Max-Age', '86400');
  // Add Origin to a Vary the response already has (a cached copy can carry
  // Accept-Encoding), rather than replacing it.
  const vary = headers.get('Vary');
  if (!vary) headers.set('Vary', 'Origin');
  else if (!/(^|,)\s*(origin|\*)\s*(,|$)/i.test(vary)) headers.set('Vary', vary + ', Origin');
  // Every body is JSON. Never let a browser sniff it as anything else.
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

function jsonResponse(body, status, cacheControl) {
  const headers = corsHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheControl
  });
  return new Response(body === null ? null : JSON.stringify(body), {
    status: status,
    headers: headers
  });
}

function withCors(response) {
  const headers = corsHeaders(response.headers);
  return new Response(response.body, { status: response.status, headers: headers });
}

function cacheKeyFor(request) {
  const url = new URL(request.url);
  url.pathname = '/station_status';
  url.search = '';
  return new Request(url.toString(), { method: 'GET' });
}

function allowedPath(pathname) {
  return pathname === '/' || pathname === '/station_status';
}

const TEXT_ENCODER = new TextEncoder();

// Release an unread upstream body without letting a locked or failing stream
// throw synchronously or raise an unhandled rejection.
function discardBody(response) {
  try {
    const body = response.body;
    if (body && typeof body.cancel === 'function') {
      Promise.resolve(body.cancel()).catch(() => {});
    }
  } catch {
    /* ignore */
  }
}

// Check UTF-8 byte length against MAX_BODY without encoding small bodies:
// each UTF-16 code unit encodes to between 1 and 3 UTF-8 bytes.
function exceedsMaxBody(text) {
  if (text.length > MAX_BODY) return true;
  if (text.length * 3 <= MAX_BODY) return false;
  return TEXT_ENCODER.encode(text).byteLength > MAX_BODY;
}

export async function handle(request, ctx, deps) {
  const method = request.method;
  const url = new URL(request.url);

  function errorResponse(status, error) {
    const body = method === 'HEAD' ? null : { ok: false, error };
    return jsonResponse(body, status, 'no-store');
  }

  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: corsHeaders({ 'Cache-Control': 'public, max-age=86400' })
    });
  }

  if (method !== 'GET' && method !== 'HEAD') {
    // RFC 9110 15.5.6: a 405 must say which methods are allowed.
    const refused = errorResponse(405, 'method not allowed');
    refused.headers.set('Allow', 'GET, HEAD, OPTIONS');
    return refused;
  }

  if (!allowedPath(url.pathname)) {
    return errorResponse(404, 'not found');
  }

  const cache = deps.cache;
  const key = cacheKeyFor(request);
  // A Cache API that throws is a miss, not an uncaught exception (a 500
  // with no CORS headers, which the page cannot even read).
  let hit;
  try {
    hit = await cache.match(key);
  } catch (err) {
    log('error', { message: 'cache match failed', error: errorText(err) });
  }
  if (hit) {
    log('info', { message: 'station_status', cache: 'hit' });
    // HEAD gets the same CORS headers as GET: the stored copy may predate them.
    if (method === 'HEAD') {
      discardBody(hit);
      return new Response(null, { status: hit.status, headers: corsHeaders(hit.headers) });
    }
    return withCors(hit);
  }

  let upstream;
  try {
    upstream = await deps.fetch(UPSTREAM, {
      headers: { Accept: 'application/json', 'User-Agent': 'citibike-status-worker' }
    });
  } catch (err) {
    log('error', {
      message: 'upstream failed',
      host: new URL(UPSTREAM).hostname,
      error: errorText(err)
    });
    return errorResponse(502, 'upstream unavailable');
  }

  if (!upstream.ok) {
    discardBody(upstream);
    log('error', { message: 'upstream status', status: upstream.status });
    return errorResponse(502, 'upstream HTTP ' + upstream.status);
  }

  const declared = Number(upstream.headers.get('content-length') || 0);
  if (declared > MAX_BODY) {
    discardBody(upstream);
    log('error', { message: 'upstream too large', bytes: declared });
    return errorResponse(502, 'upstream payload too large');
  }

  let text;
  try {
    text = await upstream.text();
  } catch (err) {
    log('error', {
      message: 'upstream read failed',
      error: errorMessage(err)
    });
    return errorResponse(502, 'upstream read failed');
  }
  if (exceedsMaxBody(text)) {
    return errorResponse(502, 'upstream payload too large');
  }

  let compact;
  try {
    compact = compactStatus(JSON.parse(text));
  } catch (err) {
    log('error', {
      message: 'upstream parse failed',
      error: errorMessage(err)
    });
    return errorResponse(502, 'unexpected station_status payload');
  }

  const response = jsonResponse(compact, 200, 'public, max-age=' + TTL);
  log('info', {
    message: 'station_status',
    cache: 'miss',
    stations: compact.s.length,
    t: compact.t
  });
  // Cloned for GET before the body goes out; HEAD stores `response` directly
  // so no unread tee'd stream is left behind. A put that throws or rejects is
  // logged: the viewer already has the answer.
  const stored = method === 'HEAD' ? response : response.clone();
  const headers = response.headers;
  ctx.waitUntil(
    Promise.resolve()
      .then(function () {
        return cache.put(key, stored);
      })
      .catch(function (err) {
        log('error', { message: 'cache put failed', error: errorText(err) });
      })
  );
  if (method === 'HEAD') return new Response(null, { status: 200, headers: headers });
  return response;
}

export default {
  async fetch(request, env, ctx) {
    // deps.fetch() would set `this` to deps. Workers fetch then throws
    // TypeError: Illegal invocation. Call it as a function.
    return handle(request, ctx, {
      cache: caches.default,
      fetch: (input, init) => fetch(input, init)
    });
  }
};
