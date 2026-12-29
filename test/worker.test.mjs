/**
 * Tests for the Cloudflare Worker in worker/src/index.js, which caches a
 * compact copy of station_status for the landing page. The Worker takes its
 * cache and its fetch as arguments, so both are faked here with Node built-ins.
 * Runner: node:test. Assertions: node:assert/strict.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import worker, { handle, compactStatus } from '../worker/src/index.js';

const PAGES_ORIGIN = 'https://cascadiacollections.github.io';
const UPSTREAM = 'https://gbfs.lyft.com/gbfs/1.1/bkn/en/station_status.json';
const HOST = 'https://citibike-status.example';

const FEED = {
  last_updated: 1761955230,
  ttl: 60,
  data: {
    stations: [
      {
        station_id: 'u-20',
        legacy_id: '20',
        num_bikes_available: 1,
        num_ebikes_available: 0,
        num_docks_available: 3,
        is_installed: 1,
        is_renting: 1
      },
      {
        station_id: 'u-3',
        legacy_id: '3',
        num_bikes_available: 4,
        num_ebikes_available: 2,
        num_docks_available: 5,
        is_installed: 0,
        is_renting: 1
      }
    ]
  }
};
const COMPACT = {
  t: 1761955230,
  ttl: 60,
  s: [
    [3, 4, 2, 5, 0],
    [20, 1, 0, 3, 1]
  ]
};

/** The Cache API, as far as the Worker uses it. */
function memoryCache() {
  const store = new Map();
  return {
    store: store,
    match: async (request) => {
      const hit = store.get(request.url);
      return hit ? hit.clone() : undefined;
    },
    put: async (request, response) => {
      store.set(request.url, response);
    }
  };
}

/** One Worker "isolate": a cache, an upstream that can be swapped, and logs. */
function harness(t, upstream) {
  const cache = memoryCache();
  const calls = [];
  const state = {
    cache: cache,
    calls: calls,
    upstream:
      upstream ||
      (() =>
        new Response(JSON.stringify(FEED), { headers: { 'content-type': 'application/json' } })),
    info: t.mock.method(console, 'log', () => {}),
    errors: t.mock.method(console, 'error', () => {}),
    async request(path, init) {
      const pending = [];
      const response = await handle(
        new Request(HOST + path, init),
        { waitUntil: (p) => pending.push(p) },
        {
          cache: cache,
          fetch: async (url, options) => {
            calls.push([url, options]);
            return state.upstream();
          }
        }
      );
      await Promise.all(pending);
      return response;
    },
    logged(mock) {
      return mock.mock.calls.map((call) => JSON.parse(call.arguments[0]));
    }
  };
  return state;
}

function assertCors(response) {
  assert.equal(response.headers.get('access-control-allow-origin'), PAGES_ORIGIN);
  assert.equal(response.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');
  assert.equal(response.headers.get('access-control-max-age'), '86400');
  assert.equal(response.headers.get('vary'), 'Origin');
}

async function assertFailure(response, error) {
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assertCors(response);
  assert.deepEqual(await response.json(), { ok: false, error: error });
}

describe('compactStatus()', () => {
  it('should build [id, bikes, ebikes, docks, active] rows sorted by id', () => {
    assert.deepEqual(compactStatus(FEED), COMPACT);
  });

  it('should use the numeric legacy id, or the station id when there is none', () => {
    const compact = compactStatus({
      last_updated: 5,
      data: {
        stations: [
          { station_id: 'zeta' },
          { station_id: 'x', legacy_id: 100 },
          { station_id: 'alpha', legacy_id: 'not-a-number' },
          { station_id: 'y', legacy_id: '9' },
          { station_id: 'alpha2', legacy_id: '' },
          { station_id: 'overflow', legacy_id: '9'.repeat(309) },
          { station_id: 'unsafe-a', legacy_id: '9007199254740992' },
          { station_id: 'unsafe-b', legacy_id: '9007199254740993' },
          { station_id: 'unsafe-solo-1', legacy_id: '1786375069262703400', num_bikes_available: 1 },
          {
            station_id: 'unsafe-solo-2',
            legacy_id: '01786375069262703400',
            num_bikes_available: 3
          }
        ]
      }
    });
    // Numbers first, in order; then strings. Colliding unsafe legacy IDs fall
    // back to station_id, while non-colliding ones stay numeric (keeping the
    // last duplicate for the same canonical digit string).
    assert.deepEqual(
      compact.s.map((row) => row[0]),
      [9, 100, 1786375069262703400, 'alpha', 'alpha2', 'overflow', 'unsafe-a', 'unsafe-b', 'zeta']
    );
    assert.equal(compact.s[2][1], 3);
  });

  it('should stringify numeric station_id fallbacks so they match stations.json and do not collide with legacy_id', () => {
    const compact = compactStatus({
      data: {
        stations: [
          { station_id: 72, num_bikes_available: 1 },
          { station_id: 'other', legacy_id: '72', num_bikes_available: 5 },
          { station_id: 9007199254740992, legacy_id: '9007199254740992', num_bikes_available: 2 },
          { station_id: 'collide', legacy_id: '9007199254740993', num_bikes_available: 4 }
        ]
      }
    });
    assert.deepEqual(compact.s, [
      [72, 5, 0, 0, 0],
      ['72', 1, 0, 0, 0],
      ['9007199254740992', 2, 0, 0, 0],
      ['collide', 4, 0, 0, 0]
    ]);
  });

  it('should write whole numbers for counts and 0 for missing ones', () => {
    const compact = compactStatus({
      data: { stations: [{ station_id: 'a', num_bikes_available: 2.7, num_docks_available: '4' }] }
    });
    assert.deepEqual(compact, { t: 0, ttl: 60, s: [['a', 2, 0, 4, 0]] });
  });

  it('should read boolean counts and last_updated as 0 rather than coercing true to 1', () => {
    const compact = compactStatus({
      last_updated: true,
      data: {
        stations: [
          {
            station_id: 'a',
            num_bikes_available: true,
            num_ebikes_available: true,
            num_docks_available: true
          }
        ]
      }
    });
    assert.deepEqual(compact, { t: 0, ttl: 60, s: [['a', 0, 0, 0, 0]] });
  });

  it('should mark a station active only when installed and renting', () => {
    const flags = [
      [1, 1],
      [true, true],
      [1, 0],
      [0, 1],
      [undefined, undefined]
    ];
    const compact = compactStatus({
      data: {
        stations: flags.map((f, i) => {
          return {
            station_id: 's' + i,
            legacy_id: String(i),
            is_installed: f[0],
            is_renting: f[1]
          };
        })
      }
    });
    assert.deepEqual(
      compact.s.map((row) => row[4]),
      [1, 1, 0, 0, 0]
    );
  });

  it('should keep only the last status when a station changes legacy ID', () => {
    const stations = [
      { station_id: 'dup', legacy_id: '7' },
      { station_id: 'dup', legacy_id: '8' }
    ];
    assert.deepEqual(compactStatus({ data: { stations } }).s, [[8, 0, 0, 0, 0]]);
  });

  it('should skip empty entries and entries without an id, and keep the last duplicate', () => {
    const compact = compactStatus({
      data: {
        stations: [
          null,
          { num_bikes_available: 9 },
          { station_id: '' },
          { station_id: 'dup', num_bikes_available: 1 },
          { station_id: 'dup', num_bikes_available: 2 },
          { station_id: 'one', legacy_id: '7', num_bikes_available: 1 },
          { station_id: 'two', legacy_id: 7, num_bikes_available: 3 }
        ]
      }
    });
    assert.deepEqual(compact.s, [
      [7, 3, 0, 0, 0],
      ['dup', 2, 0, 0, 0]
    ]);
  });

  it('should read one hostile station as 0s or skip it, not fail the feed', () => {
    // JSON can spell objects whose conversion to a primitive throws. One of
    // them anywhere used to turn the whole response into a 502.
    const hostile = { toString: 0 };
    const compact = compactStatus({
      last_updated: hostile,
      data: {
        stations: [
          { station_id: 'a', legacy_id: hostile, num_bikes_available: hostile },
          { station_id: hostile, num_bikes_available: 1 },
          { station_id: ['b'], num_bikes_available: 1 },
          { station_id: 'c', legacy_id: '3', num_docks_available: [hostile] }
        ]
      }
    });
    assert.deepEqual(compact, {
      t: 0,
      ttl: 60,
      s: [
        [3, 0, 0, 0, 0],
        ['a', 0, 0, 0, 0]
      ]
    });
  });

  it('should keep counts and last_updated past 2^31 - 1 positive', () => {
    // `| 0` wrapped them: last_updated does that on 2038-01-19.
    const compact = compactStatus({
      last_updated: 2200000000,
      data: {
        stations: [{ station_id: 'a', num_bikes_available: 3e9, num_docks_available: -2 }]
      }
    });
    assert.equal(compact.t, 2200000000);
    assert.deepEqual(compact.s, [['a', 2147483647, 0, 0, 0]]);
  });

  it('should throw for anything that is not a station_status feed', () => {
    [null, undefined, 'feed', {}, { data: null }, { data: {} }, { data: { stations: {} } }].forEach(
      (feed) => {
        assert.throws(() => compactStatus(feed), { message: 'Unexpected station_status payload' });
      }
    );
  });
});

describe('handle()', () => {
  let app;

  beforeEach((t) => {
    app = harness(t);
  });

  describe('routing', () => {
    it('should answer OPTIONS with CORS headers and no upstream request', async () => {
      const response = await app.request('/station_status', { method: 'OPTIONS' });
      assert.equal(response.status, 204);
      assert.equal(response.body, null);
      assert.equal(response.headers.get('cache-control'), 'public, max-age=86400');
      assertCors(response);
      assert.equal(app.calls.length, 0);
    });

    it('should answer OPTIONS on any path', async () => {
      assert.equal((await app.request('/anything', { method: 'OPTIONS' })).status, 204);
    });

    it('should refuse methods other than GET and HEAD with 405', async () => {
      for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
        const response = await app.request('/station_status', { method: method });
        assert.equal(response.status, 405, method);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assertCors(response);
        assert.deepEqual(await response.json(), { ok: false, error: 'method not allowed' });
      }
      assert.equal(app.calls.length, 0);
    });

    it('should answer 404 for any other path without touching upstream', async () => {
      for (const path of [
        '/anything-else',
        '/station_status/',
        '/station_status.json',
        '/gbfs/en/station_status.json'
      ]) {
        const response = await app.request(path);
        assert.equal(response.status, 404, path);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assertCors(response);
        assert.deepEqual(await response.json(), { ok: false, error: 'not found' });
      }
      assert.equal(app.calls.length, 0);
      assert.equal(app.cache.store.size, 0);
    });

    it('should never reflect the request Origin', async () => {
      const response = await app.request('/station_status', {
        headers: { Origin: 'https://evil.example' }
      });
      assert.equal(
        response.headers.get('access-control-allow-origin'),
        'https://cascadiacollections.github.io'
      );
    });
  });

  describe('cache miss', () => {
    it('should fetch upstream once and answer with the compact feed', async () => {
      const response = await app.request('/station_status');
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
      assert.equal(response.headers.get('cache-control'), 'public, max-age=60');
      assertCors(response);
      assert.deepEqual(await response.json(), COMPACT);

      assert.equal(UPSTREAM, 'https://gbfs.lyft.com/gbfs/1.1/bkn/en/station_status.json');
      assert.deepEqual(app.calls, [
        [
          UPSTREAM,
          {
            headers: { Accept: 'application/json', 'User-Agent': 'citibike-status-worker' }
          }
        ]
      ]);
      assert.deepEqual(app.logged(app.info), [
        { message: 'station_status', cache: 'miss', stations: 2, t: 1761955230 }
      ]);
      assert.equal(app.errors.mock.callCount(), 0);
    });

    it('should store the response under one key, whatever the path or query', async () => {
      await app.request('/?utm=1');
      assert.deepEqual(Array.from(app.cache.store.keys()), [HOST + '/station_status']);
      const stored = app.cache.store.get(HOST + '/station_status');
      assert.equal(stored.status, 200);
      assert.deepEqual(await stored.clone().json(), COMPACT);
    });

    it('should answer HEAD with the headers and no body, and still fill the cache', async () => {
      const response = await app.request('/station_status', { method: 'HEAD' });
      assert.equal(response.status, 200);
      assert.equal(response.body, null);
      assert.equal(response.headers.get('cache-control'), 'public, max-age=60');
      assertCors(response);
      assert.equal(app.cache.store.size, 1);

      assert.deepEqual(await (await app.request('/station_status')).json(), COMPACT);
      assert.equal(app.calls.length, 1);
    });
  });

  describe('cache hit', () => {
    it('should replay the stored response without another upstream request', async () => {
      await app.request('/station_status');
      app.upstream = () => {
        throw new Error('upstream must not be called on a hit');
      };

      for (const path of ['/station_status', '/', '/station_status?cachebust=1']) {
        const response = await app.request(path);
        assert.equal(response.status, 200, path);
        assert.equal(response.headers.get('cache-control'), 'public, max-age=60');
        assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
        assertCors(response);
        assert.deepEqual(await response.json(), COMPACT);
      }
      assert.equal(app.calls.length, 1);
      assert.deepEqual(app.logged(app.info).slice(1), [
        { message: 'station_status', cache: 'hit' },
        { message: 'station_status', cache: 'hit' },
        { message: 'station_status', cache: 'hit' }
      ]);
    });

    it('should answer HEAD from the cache with no body', async () => {
      await app.request('/station_status');
      const response = await app.request('/station_status', { method: 'HEAD' });
      assert.equal(response.status, 200);
      assert.equal(response.body, null);
      assert.equal(response.headers.get('cache-control'), 'public, max-age=60');
      assert.equal(app.calls.length, 1);
    });

    it('should discard the cached response body on a HEAD hit', async () => {
      let cancelled = 0;
      const pending = [];
      const response = await handle(
        new Request(HOST + '/station_status', { method: 'HEAD' }),
        { waitUntil: (p) => pending.push(p) },
        {
          cache: {
            match: async () => ({
              status: 200,
              headers: new Headers({ 'cache-control': 'public, max-age=60' }),
              body: {
                cancel: () => {
                  cancelled++;
                }
              }
            }),
            put: async () => {}
          },
          fetch: async () => {
            throw new Error('upstream must not be called on a hit');
          }
        }
      );
      await Promise.all(pending);
      assert.equal(response.status, 200);
      assert.equal(response.body, null);
      assert.equal(cancelled, 1);
    });

    it('should keep separate caches per host', async () => {
      await app.request('/station_status');
      const pending = [];
      await handle(
        new Request('https://other.example/station_status'),
        { waitUntil: (p) => pending.push(p) },
        {
          cache: app.cache,
          fetch: async () => new Response(JSON.stringify(FEED))
        }
      );
      await Promise.all(pending);
      assert.deepEqual(Array.from(app.cache.store.keys()), [
        HOST + '/station_status',
        'https://other.example/station_status'
      ]);
    });
  });

  async function assertNotCached() {
    assert.equal(app.cache.store.size, 0);
    app.upstream = () => new Response(JSON.stringify(FEED));
    const retry = await app.request('/station_status');
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), COMPACT);
  }

  describe('upstream failures', () => {
    it('should answer 502 when the upstream request throws', async () => {
      app.upstream = () => {
        throw new Error('connect ECONNREFUSED');
      };
      const response = await app.request('/station_status');
      await assertFailure(response, 'upstream unavailable');
      assert.equal(app.calls.length, 1);
      assert.deepEqual(app.logged(app.errors), [
        {
          message: 'upstream failed',
          host: 'gbfs.lyft.com',
          error: 'Error: connect ECONNREFUSED'
        }
      ]);
      await assertNotCached();
    });

    it('should return 502 when a fetch cause cannot be converted to text', async () => {
      app.upstream = () => {
        throw new TypeError('fetch failed', { cause: Object.create(null) });
      };
      await assertFailure(await app.request('/station_status'), 'upstream unavailable');
      await assertNotCached();
    });

    it('should log a fetch cause without sending it to the client', async () => {
      const cause = new Error('connect ECONNREFUSED 2600:9000:27c2::1:443');
      const err = new TypeError('Network connection lost.');
      err.cause = cause;
      app.upstream = () => {
        throw err;
      };
      const response = await app.request('/station_status');
      await assertFailure(response, 'upstream unavailable');
      assert.equal(app.calls.length, 1);
      assert.equal(app.calls[0][0], UPSTREAM);
      assert.deepEqual(app.logged(app.errors), [
        {
          message: 'upstream failed',
          host: 'gbfs.lyft.com',
          error:
            'TypeError: Network connection lost. | Error: connect ECONNREFUSED 2600:9000:27c2::1:443'
        }
      ]);
    });

    it('should log whatever was thrown, even if it is not an Error', async () => {
      app.upstream = () => {
        throw 'offline';
      };
      await assertFailure(await app.request('/station_status'), 'upstream unavailable');
      assert.deepEqual(app.logged(app.errors), [
        {
          message: 'upstream failed',
          host: 'gbfs.lyft.com',
          error: 'offline'
        }
      ]);

      app.errors.mock.resetCalls();
      app.upstream = () => {
        throw { message: 'reset' };
      };
      await assertFailure(await app.request('/station_status'), 'upstream unavailable');
      assert.deepEqual(app.logged(app.errors), [
        {
          message: 'upstream failed',
          host: 'gbfs.lyft.com',
          error: 'Error: [object Object]'
        }
      ]);
    });

    it('should stop walking a cause cycle and a long chain', async () => {
      const loop = new Error('loop');
      loop.cause = loop;
      app.upstream = () => {
        throw loop;
      };
      await assertFailure(await app.request('/station_status'), 'upstream unavailable');
      assert.equal(app.logged(app.errors)[0].error, 'Error: loop');

      let deep = new Error('end');
      deep = Object.assign(new Error('c'), { cause: deep });
      deep = Object.assign(new Error('b'), { cause: deep });
      deep = Object.assign(new Error('a'), { cause: deep });
      deep = Object.assign(new Error('top'), { cause: deep });
      app.errors.mock.resetCalls();
      app.upstream = () => {
        throw deep;
      };
      await assertFailure(await app.request('/station_status'), 'upstream unavailable');
      assert.equal(app.logged(app.errors)[0].error, 'Error: top | Error: a | Error: b | Error: c');
    });

    it('should answer 502 with the upstream status, and drop its body', async () => {
      let cancelled = 0;
      const upstream = new Response('service unavailable', { status: 503 });
      const cancel = upstream.body.cancel.bind(upstream.body);
      upstream.body.cancel = () => {
        cancelled++;
        return cancel();
      };
      app.upstream = () => upstream;

      await assertFailure(await app.request('/station_status'), 'upstream HTTP 503');
      assert.equal(cancelled, 1);
      assert.deepEqual(app.logged(app.errors), [{ message: 'upstream status', status: 503 }]);
      await assertNotCached();
    });

    it('should cope with an upstream error that has no body, or whose body will not cancel', async () => {
      app.upstream = () => new Response(null, { status: 500 });
      await assertFailure(await app.request('/station_status'), 'upstream HTTP 500');

      app.upstream = () => ({
        ok: false,
        status: 429,
        body: {
          cancel: () => {
            throw new Error('locked');
          }
        }
      });
      await assertFailure(await app.request('/station_status'), 'upstream HTTP 429');

      app.upstream = () => ({ ok: false, status: 404, body: {} });
      await assertFailure(await app.request('/station_status'), 'upstream HTTP 404');

      const unhandled = [];
      const onUnhandled = (reason) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        app.upstream = () => ({
          ok: false,
          status: 503,
          body: {
            cancel: () => Promise.reject(new Error('stream locked'))
          }
        });
        await assertFailure(await app.request('/station_status'), 'upstream HTTP 503');
        await new Promise((resolve) => setTimeout(resolve, 0));
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
      assert.deepEqual(unhandled, []);
    });

    it('should refuse a body declared larger than 5 MB without reading it', async () => {
      let cancelled = 0;
      let read = 0;
      const declared = String(5 * 1024 * 1024 + 1);
      app.upstream = () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': declared }),
        body: {
          cancel: () => {
            cancelled++;
          }
        },
        text: async () => {
          read++;
          return '{}';
        }
      });
      await assertFailure(await app.request('/station_status'), 'upstream payload too large');
      assert.equal(cancelled, 1);
      assert.equal(read, 0);
      assert.deepEqual(app.logged(app.errors), [
        { message: 'upstream too large', bytes: 5 * 1024 * 1024 + 1 }
      ]);

      app.upstream = () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': declared }),
        body: null
      });
      await assertFailure(await app.request('/station_status'), 'upstream payload too large');

      const unhandled = [];
      const onUnhandled = (reason) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        app.upstream = () => ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': declared }),
          body: {
            cancel: () => {
              throw new Error('locked');
            }
          }
        });
        await assertFailure(await app.request('/station_status'), 'upstream payload too large');

        app.upstream = () => ({
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': declared }),
          body: {
            cancel: () => Promise.reject(new Error('stream locked'))
          }
        });
        await assertFailure(await app.request('/station_status'), 'upstream payload too large');
        await new Promise((resolve) => setTimeout(resolve, 0));
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
      assert.deepEqual(unhandled, []);
      await assertNotCached();
    });

    it('should accept a body declared at exactly 5 MB', async () => {
      app.upstream = () =>
        new Response(JSON.stringify(FEED), {
          headers: { 'content-length': String(5 * 1024 * 1024) }
        });
      assert.equal((await app.request('/station_status')).status, 200);
    });

    it('should refuse a body that turns out larger than 5 MB', async () => {
      app.upstream = () => new Response(' '.repeat(5 * 1024 * 1024 + 1));
      await assertFailure(await app.request('/station_status'), 'upstream payload too large');
      await assertNotCached();
    });

    it('should refuse a multi-byte UTF-8 body exceeding 5 MB in bytes even when text.length <= 5 MB', async () => {
      const multibyte = JSON.stringify({
        last_updated: 1,
        data: { stations: [{ station_id: '€'.repeat(2 * 1024 * 1024) }] }
      }); // ~2M chars, ~6 MB UTF-8
      app.upstream = () => new Response(multibyte);
      await assertFailure(await app.request('/station_status'), 'upstream payload too large');
      await assertNotCached();
    });

    it('should answer 502 when the body cannot be read', async () => {
      app.upstream = () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => {
          throw new Error('terminated');
        }
      });
      await assertFailure(await app.request('/station_status'), 'upstream read failed');
      assert.deepEqual(app.logged(app.errors), [
        { message: 'upstream read failed', error: 'terminated' }
      ]);

      app.upstream = () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => {
          throw 'reset';
        }
      });
      await assertFailure(await app.request('/station_status'), 'upstream read failed');
      assert.deepEqual(app.logged(app.errors)[1], {
        message: 'upstream read failed',
        error: 'reset'
      });

      app.upstream = () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => {
          throw Object.create(null);
        }
      });
      await assertFailure(await app.request('/station_status'), 'upstream read failed');
      assert.deepEqual(app.logged(app.errors)[2], {
        message: 'upstream read failed',
        error: '[unprintable error]'
      });

      app.upstream = () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => {
          throw {
            toString() {
              throw new Error('cannot stringify');
            }
          };
        }
      });
      await assertFailure(await app.request('/station_status'), 'upstream read failed');
      assert.deepEqual(app.logged(app.errors)[3], {
        message: 'upstream read failed',
        error: '[unprintable error]'
      });

      app.upstream = () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => {
          throw Object.assign(new Error('outer'), { message: Object.create(null) });
        }
      });
      await assertFailure(await app.request('/station_status'), 'upstream read failed');
      assert.deepEqual(app.logged(app.errors)[4], {
        message: 'upstream read failed',
        error: '[unprintable error]'
      });

      app.upstream = () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => {
          throw Object.assign(new Error('outer'), { message: 1n });
        }
      });
      await assertFailure(await app.request('/station_status'), 'upstream read failed');
      assert.deepEqual(app.logged(app.errors)[5], {
        message: 'upstream read failed',
        error: '1'
      });
      await assertNotCached();
    });

    it('should answer 502 for a body that is not JSON', async () => {
      app.upstream = () => new Response('<html>maintenance</html>');
      await assertFailure(
        await app.request('/station_status'),
        'unexpected station_status payload'
      );
      const logged = app.logged(app.errors);
      assert.equal(logged.length, 1);
      assert.equal(logged[0].message, 'upstream parse failed');
      assert.equal(typeof logged[0].error, 'string');
      await assertNotCached();
    });

    it('should answer 502 for JSON that is not a station_status feed', async () => {
      app.upstream = () => new Response(JSON.stringify({ data: { bikes: [] } }));
      await assertFailure(
        await app.request('/station_status'),
        'unexpected station_status payload'
      );
      assert.deepEqual(app.logged(app.errors), [
        { message: 'upstream parse failed', error: 'Unexpected station_status payload' }
      ]);
      await assertNotCached();
    });

    it('should answer HEAD with 502 too', async () => {
      app.upstream = () => new Response('nope', { status: 503 });
      const response = await app.request('/station_status', { method: 'HEAD' });
      assert.equal(response.status, 502);
      assert.equal(response.body, null);
    });
  });
});

describe('the Worker entry point', () => {
  it('should serve from caches.default and the global fetch', async (t) => {
    const cache = memoryCache();
    const fetched = t.mock.method(
      globalThis,
      'fetch',
      async () => new Response(JSON.stringify(FEED))
    );
    t.mock.method(console, 'log', () => {});
    globalThis.caches = { default: cache };
    t.after(() => {
      delete globalThis.caches;
    });

    const pending = [];
    const ctx = { waitUntil: (p) => pending.push(p) };
    const first = await worker.fetch(new Request(HOST + '/station_status'), {}, ctx);
    await Promise.all(pending);
    const second = await worker.fetch(new Request(HOST + '/'), {}, ctx);

    assert.deepEqual(await first.json(), COMPACT);
    assert.deepEqual(await second.json(), COMPACT);
    assert.equal(fetched.mock.callCount(), 1);
    assert.equal(fetched.mock.calls[0].arguments[0], UPSTREAM);
    assert.equal(cache.store.size, 1);
  });

  it('should call the runtime fetch as a function, not as a method', async (t) => {
    const cache = memoryCache();
    const previousFetch = globalThis.fetch;
    const previousCaches = globalThis.caches;
    let receiver = 'unset';
    t.mock.method(console, 'log', () => {});
    globalThis.caches = { default: cache };
    // Workers fetch throws Illegal invocation when `this` is the deps object.
    // Node's fetch does not, so the fake has to.
    globalThis.fetch = function (input) {
      receiver = this;
      if (this != null && this !== globalThis) {
        throw new TypeError('Illegal invocation: function called with incorrect `this` reference.');
      }
      assert.equal(input, UPSTREAM);
      return Promise.resolve(new Response(JSON.stringify(FEED)));
    };
    t.after(() => {
      globalThis.fetch = previousFetch;
      if (previousCaches === undefined) delete globalThis.caches;
      else globalThis.caches = previousCaches;
    });

    const pending = [];
    const response = await worker.fetch(
      new Request(HOST + '/station_status'),
      {},
      {
        waitUntil: (p) => pending.push(p)
      }
    );
    await Promise.all(pending);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), COMPACT);
    assert.ok(receiver == null || receiver === globalThis);
    assert.equal(cache.store.size, 1);
  });
});
