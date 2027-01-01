'use strict';

// Cases found by fuzzing the client against generated feeds.
const test = require('node:test');
const assert = require('node:assert/strict');
const Citibike = require('..');

function feed(stations) {
  return JSON.stringify({ last_updated: 1, ttl: 60, data: { stations: stations } });
}

function client(info, status, extra) {
  return new Citibike(
    Object.assign(
      {
        restBase: 'http://x',
        fetch: async function (url) {
          return {
            ok: true,
            status: 200,
            text: async function () {
              return url.includes('information') ? feed(info) : feed(status);
            }
          };
        }
      },
      extra
    )
  );
}

function tick() {
  return new Promise(function (resolve) {
    setImmediate(resolve);
  });
}

const status = function (id) {
  return {
    station_id: id,
    num_bikes_available: 1,
    num_docks_available: 1,
    is_installed: 1,
    is_renting: 1,
    is_returning: 1,
    last_reported: 1
  };
};

test('a null station entry is an EPAYLOAD error, not a TypeError', async function () {
  const c = client([null, { station_id: 's1', name: 's1', lat: 40.7, lon: -74 }], [status('s1')]);
  await assert.rejects(c.stations(), { name: 'CitibikeError', code: 'EPAYLOAD' });
});

test('a timeout of Infinity, a numeric string or a fraction still fetches', async function () {
  for (const timeout of [Infinity, '5000', 2500.5, 2 ** 40]) {
    const c = client([{ station_id: 's1', name: 's1', lat: 40.7, lon: -74 }], [status('s1')], {
      timeout: timeout
    });
    assert.equal((await c.stations()).length, 1, String(timeout));
  }
});

test('status-only ids that are Object.prototype keys stay out of the 2.x join', async function () {
  const c = client(
    [{ station_id: 's1', name: 's1', lat: 40.7, lon: -74 }],
    [status('s1'), status('toString'), status('constructor')]
  );
  const result = await new Promise(function (resolve) {
    c.getStations(resolve);
  });
  assert.deepEqual(
    result.results.map(function (s) {
      return s.stationId;
    }),
    ['s1']
  );
});

test('fresh and clearCache() are not undone by a request already in flight', async function () {
  let version = 1;
  let release;
  const gate = new Promise(function (resolve) {
    release = resolve;
  });
  let calls = 0;
  const c = new Citibike({
    restBase: 'http://x',
    fetch: async function () {
      calls += 1;
      const seen = version;
      if (calls === 1) await gate;
      return {
        ok: true,
        status: 200,
        text: async function () {
          return JSON.stringify({ last_updated: 1, ttl: 60, data: { v: seen } });
        }
      };
    }
  });

  const first = c.feed('a');
  version = 2;
  const fresh = await c.feed('a', { fresh: true });
  assert.equal(fresh.data.v, 2);

  c.clearCache();
  release();
  assert.equal((await first).data.v, 1);
  version = 3;
  assert.equal((await c.feed('a')).data.v, 3);
});

test('an older request landing after a fresh one does not put its older answer back', async function () {
  let version = 0;
  const gates = [];
  const c = new Citibike({
    restBase: 'http://x',
    fetch: async function () {
      const seen = ++version;
      await new Promise(function (resolve) {
        gates.push(resolve);
      });
      return {
        ok: true,
        status: 200,
        text: async function () {
          return JSON.stringify({ last_updated: 1, ttl: 60, data: { v: seen } });
        }
      };
    }
  });
  const first = c.feed('a');
  await tick();
  const fresh = c.feed('a', { fresh: true });
  await tick();
  gates[1]();
  assert.equal((await fresh).data.v, 2);
  gates[0]();
  assert.equal((await first).data.v, 1);
  assert.equal((await c.feed('a')).data.v, 2);

  // The other order: a fresh call started first and answered last.
  const c2Gates = [];
  let v2 = 0;
  const c2 = new Citibike({
    restBase: 'http://x',
    fetch: async function () {
      const seen = ++v2;
      await new Promise(function (resolve) {
        c2Gates.push(resolve);
      });
      return {
        ok: true,
        status: 200,
        text: async function () {
          return JSON.stringify({ last_updated: 1, ttl: 60, data: { v: seen } });
        }
      };
    }
  });
  const early = c2.feed('a', { fresh: true });
  await tick();
  const late = c2.feed('a');
  await tick();
  c2Gates[1]();
  assert.equal((await late).data.v, 2);
  c2Gates[0]();
  assert.equal((await early).data.v, 1);
  assert.equal((await c2.feed('a')).data.v, 2);
});

test('a caller arriving after a fresh ttl:0 response does not join an older in-flight request', async function () {
  let version = 0;
  const gates = [];
  const c = new Citibike({
    restBase: 'http://x',
    fetch: async function () {
      const seen = ++version;
      await new Promise(function (resolve) {
        gates.push(resolve);
      });
      return {
        ok: true,
        status: 200,
        text: async function () {
          return JSON.stringify({ last_updated: seen, ttl: 0, data: { v: seen } });
        }
      };
    }
  });

  const first = c.feed('a');
  await tick();
  const fresh = c.feed('a', { fresh: true });
  await tick();
  gates[1]();
  assert.equal((await fresh).data.v, 2);

  const afterFresh = c.feed('a');
  await tick();
  assert.equal(gates.length, 3);
  gates[2]();
  assert.equal((await afterFresh).data.v, 3);
  gates[0]();
  assert.equal((await first).data.v, 1);
});

test('getStations() leaves out stations with infinite or out-of-range coordinates', async function () {
  // JSON.parse reads 1e400 as Infinity. An infinite latitude walked the
  // neighbour search off the end of its list and failed the whole call;
  // an infinite longitude gave neighbours a NaN distance.
  const located = [
    { station_id: 'a', name: 'a', lat: 40.7, lon: -74 },
    { station_id: 'b', name: 'b', lat: 40.71, lon: -74 }
  ];
  for (const bad of [
    '"lat":1e400,"lon":-74',
    '"lat":-1e400,"lon":-74',
    '"lat":40.7,"lon":1e400',
    '"lat":4070,"lon":-74'
  ]) {
    // Spelled as text: JSON.stringify writes Infinity as null.
    const info =
      '{"ttl":0,"data":{"stations":[' +
      located
        .map(function (s) {
          return JSON.stringify(s);
        })
        .join(',') +
      ',{"station_id":"x","name":"x",' +
      bad +
      '}]}}';
    const statuses = JSON.stringify({
      ttl: 0,
      data: { stations: [status('a'), status('b'), status('x')] }
    });
    const c = new Citibike({
      restBase: 'http://x',
      fetch: async function (url) {
        return {
          ok: true,
          status: 200,
          text: async function () {
            return url.includes('information') ? info : statuses;
          }
        };
      }
    });
    const result = await new Promise(function (resolve) {
      c.getStations(resolve);
    });
    assert.equal(result.ok, true, bad + ': ' + result.error);
    const byId = new Map(
      result.results.map(function (s) {
        return [s.stationId, s];
      })
    );
    assert.deepEqual(byId.get('x').nearbyStations, [], bad);
    assert.deepEqual(
      byId.get('a').nearbyStations.map(function (n) {
        return n.id;
      }),
      ['b'],
      bad
    );
    assert.ok(Number.isFinite(byId.get('a').nearbyStations[0].distance), bad);
    assert.deepEqual(
      (await c.nearest({ latitude: 40.7, longitude: -74 })).map(function (s) {
        return s.id;
      }),
      ['a', 'b'],
      bad
    );
  }
});

test('options set to undefined keep their defaults', async function () {
  // `{ timeout: config.timeout }` with no config.timeout turned the timeout
  // and the cache off, and an undefined URL option made stations() throw.
  const c = new Citibike({
    timeout: undefined,
    cache: undefined,
    restBase: undefined,
    stationInformationURL: undefined,
    stationStatusURL: undefined,
    fetch: undefined,
    headers: { 'User-Agent': undefined, 'X-Kept': 'yes' }
  });
  assert.deepEqual(
    c.options,
    Object.assign({}, c.defaults, {
      headers: Object.assign({}, c.defaults.headers, { 'X-Kept': 'yes' })
    })
  );

  const seen = [];
  const d = new Citibike({
    timeout: undefined,
    cache: undefined,
    restBase: 'http://x',
    fetch: async function (url, init) {
      seen.push(init.signal);
      return {
        ok: true,
        status: 200,
        text: async function () {
          return JSON.stringify({ last_updated: 1, ttl: 60, data: {} });
        }
      };
    }
  });
  await d.feed('a');
  await d.feed('a');
  assert.equal(seen.length, 1, 'the second call is answered from the cache');
  assert.ok(seen[0] instanceof AbortSignal, 'the request has a timeout');
});

test('a URL option that is not a string rejects instead of throwing', async function () {
  const fetched = [];
  const c = new Citibike({
    restBase: 'http://x',
    stationStatusURL: null,
    fetch: async function (url) {
      fetched.push(url);
      throw new TypeError('Invalid URL');
    }
  });
  let promise;
  assert.doesNotThrow(function () {
    promise = c.stations();
  });
  await assert.rejects(promise, { name: 'CitibikeError', code: 'ENETWORK' });
  const result = await new Promise(function (resolve) {
    c.getStations(resolve);
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'ENETWORK');
  assert.ok(fetched.includes(null));
});

test('a fetch option that ignores the signal still times out', async function () {
  // The timeout used to rely on fetch honouring `signal`. One that did not
  // hung, and every later call joined the hung request.
  const timers = [];
  function later(value) {
    return new Promise(function (resolve) {
      timers.push(setTimeout(resolve, 2000, value));
    });
  }
  const answer = {
    ok: true,
    status: 200,
    text: async function () {
      return JSON.stringify({ last_updated: 1, ttl: 60, data: {} });
    }
  };
  let calls = 0;
  const headers = new Citibike({
    restBase: 'http://x',
    timeout: 30,
    fetch: function () {
      calls += 1;
      return later(answer);
    }
  });
  const body = new Citibike({
    restBase: 'http://x',
    timeout: 30,
    fetch: async function () {
      return {
        ok: true,
        status: 200,
        text: function () {
          return later('{}');
        }
      };
    }
  });
  try {
    await assert.rejects(headers.feed('a'), { name: 'CitibikeError', code: 'ETIMEDOUT' });
    await assert.rejects(headers.feed('a'), { name: 'CitibikeError', code: 'ETIMEDOUT' });
    assert.equal(calls, 2, 'the second call starts its own request');
    await assert.rejects(body.feed('a'), { name: 'CitibikeError', code: 'ETIMEDOUT' });
  } finally {
    timers.forEach(clearTimeout);
  }
});

test('station() does not match a rounded legacy id', async function () {
  const bike = client([{ station_id: 'a' }], [{ station_id: 'a', legacy_id: '9007199254740993' }]);
  assert.equal(await bike.station('9007199254740992'), null);
});

test('overflowing digit legacy_id is ignored instead of producing Infinity', async function () {
  const huge = '9'.repeat(309);
  const c = client(
    [{ station_id: 'a', name: 'A', lat: 40.7, lon: -74 }],
    [Object.assign(status('a'), { legacy_id: huge })]
  );
  const stations = await c.stations();
  assert.equal(stations.length, 1);
  assert.equal(stations[0].legacyId, null);

  const legacy = await new Promise(function (resolve) {
    c.getStations(resolve);
  });
  assert.equal(legacy.ok, true);
  assert.equal(legacy.results[0].id, 'a');
});

test('nearest includes the same point across the antimeridian at zero radius', async function () {
  const c = client([{ station_id: 'a', lat: 0, lon: -180 }], [status('a')]);
  const nearby = await c.nearest({ lat: 0, lon: 180 }, { radius: 0 });
  assert.deepEqual(
    nearby.map((s) => s.id),
    ['a']
  );
});

test('distance and zero-radius nearest treat all longitudes at a pole as the same point', async function () {
  assert.equal(Citibike.distance({ lat: 90, lon: 0 }, { lat: 90, lon: 180 }), 0);
  assert.equal(Citibike.distance({ lat: -90, lon: -74 }, { lat: -90, lon: 90 }), 0);
  assert.equal(
    Citibike.distance({ lat: 90, lon: 0 }, { lat: 0, lon: 180 }),
    Citibike.distance({ lat: 90, lon: 0 }, { lat: 0, lon: 0 })
  );

  const c = client(
    [
      { station_id: 'north', lat: 90, lon: 180 },
      { station_id: 'south', lat: -90, lon: -120 }
    ],
    [status('north'), status('south')]
  );
  const atNorth = await c.nearest({ lat: 90, lon: 0 }, { radius: 0 });
  assert.deepEqual(
    atNorth.map((s) => s.id),
    ['north']
  );
  const atSouth = await c.nearest({ lat: -90, lon: 45 }, { radius: 0 });
  assert.deepEqual(
    atSouth.map((s) => s.id),
    ['south']
  );
});

test('a timeout above 2^31 - 1 does not overflow the timer and time out immediately', async function () {
  for (const timeout of [2 ** 31, 2 ** 32 - 1, 2 ** 40]) {
    const c = new Citibike({
      restBase: 'http://x',
      timeout: timeout,
      fetch: async function () {
        await new Promise(function (resolve) {
          setTimeout(resolve, 25);
        });
        return {
          ok: true,
          status: 200,
          text: async function () {
            return JSON.stringify({ last_updated: 1, ttl: 60, data: {} });
          }
        };
      }
    });
    const res = await c.feed('a');
    assert.deepEqual(res.data, {}, String(timeout));
  }
});

test('headers option overrides default headers case-insensitively without duplicating them', async function () {
  let sentHeaders;
  const c = new Citibike({
    restBase: 'http://x',
    headers: {
      'user-agent': 'my-app/1.0',
      accept: 'application/vnd.gbfs+json',
      'X-Custom': 'first',
      'x-custom': 'second'
    },
    fetch: async function (_url, init) {
      sentHeaders = init.headers;
      return {
        ok: true,
        status: 200,
        text: async function () {
          return JSON.stringify({ last_updated: 1, ttl: 60, data: {} });
        }
      };
    }
  });

  assert.deepEqual(c.options.headers, {
    'user-agent': 'my-app/1.0',
    accept: 'application/vnd.gbfs+json',
    'x-custom': 'second'
  });

  await c.feed('a');
  const resolved = new Headers(sentHeaders);
  assert.equal(resolved.get('user-agent'), 'my-app/1.0');
  assert.equal(resolved.get('accept'), 'application/vnd.gbfs+json');
  assert.equal(resolved.get('x-custom'), 'second');

  const keepDefault = new Citibike({
    headers: { 'user-agent': undefined, accept: undefined }
  });
  assert.deepEqual(keepDefault.options.headers, keepDefault.defaults.headers);
});

test('unprintable fetch rejections still reject with ENETWORK and deliver callback errors', async function () {
  const unprintable = [
    Object.create(null),
    {
      toString: function () {
        throw new Error('cannot stringify');
      }
    },
    new TypeError('fetch failed', { cause: { message: Object.create(null) } }),
    Object.assign(new Error('outer'), { message: Object.create(null) })
  ];

  for (const reason of unprintable) {
    const c = new Citibike({
      restBase: 'http://x',
      fetch: async function () {
        throw reason;
      }
    });

    await assert.rejects(c.feed('a'), function (err) {
      assert.equal(err.name, 'CitibikeError');
      assert.equal(err.code, 'ENETWORK');
      assert.equal(typeof err.message, 'string');
      assert.ok(err.message.length > 0);
      return true;
    });

    const result = await new Promise(function (resolve) {
      c.get('/a.json', resolve);
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'ENETWORK');
    assert.equal(typeof result.error, 'string');
    assert.ok(result.error.length > 0);
  }
});

test('getStations() falls back to station_id for colliding unsafe legacy_id values', async function () {
  const c = client(
    [
      { station_id: 'unsafe-a', name: 'A', lat: 40.7, lon: -74 },
      { station_id: 'unsafe-b', name: 'B', lat: 40.71, lon: -74 },
      { station_id: 'unsafe-solo-1', name: 'S1', lat: 40.72, lon: -74 },
      { station_id: 'unsafe-solo-2', name: 'S2', lat: 40.73, lon: -74 }
    ],
    [
      Object.assign(status('unsafe-a'), { legacy_id: '9007199254740992' }),
      Object.assign(status('unsafe-b'), { legacy_id: '9007199254740993' }),
      Object.assign(status('unsafe-solo-1'), { legacy_id: '1786375069262703400' }),
      Object.assign(status('unsafe-solo-2'), { legacy_id: '01786375069262703400' })
    ]
  );

  const full = await new Promise(function (resolve) {
    c.getStations(resolve);
  });
  assert.equal(full.ok, true);
  assert.deepEqual(
    full.results.map(function (s) {
      return s.id;
    }),
    ['unsafe-a', 'unsafe-b', 1786375069262703400, 1786375069262703400]
  );
  assert.equal(full.results[0].nearbyStations[0].id, 'unsafe-b');
  assert.equal(full.results[1].nearbyStations[0].id, 'unsafe-a');

  const live = await new Promise(function (resolve) {
    c.getStations({ updateOnly: true }, resolve);
  });
  assert.equal(live.ok, true);
  assert.deepEqual(
    live.results.map(function (s) {
      return s.id;
    }),
    ['unsafe-a', 'unsafe-b', 1786375069262703400, 1786375069262703400]
  );
});

test('getStations() ignores unmatched status entries when checking unsafe legacy_id collisions', async function () {
  const c = client(
    [{ station_id: 'matched', name: 'Matched', lat: 40.7, lon: -74 }],
    [
      Object.assign(status('matched'), { legacy_id: '9007199254740992' }),
      Object.assign(status('unmatched'), { legacy_id: '9007199254740993' })
    ]
  );

  const full = await new Promise(function (resolve) {
    c.getStations(resolve);
  });
  assert.equal(full.ok, true);
  assert.deepEqual(
    full.results.map(function (s) {
      return s.id;
    }),
    [9007199254740992]
  );

  const live = await new Promise(function (resolve) {
    c.getStations({ updateOnly: true }, resolve);
  });
  assert.equal(live.ok, true);
  assert.deepEqual(
    live.results.map(function (s) {
      return s.id;
    }),
    ['matched', 'unmatched']
  );
});

test('a finite ttl that overflows milliseconds to Infinity is not cached forever', async function () {
  let calls = 0;
  const c = new Citibike({
    restBase: 'http://x',
    fetch: async function () {
      calls += 1;
      return {
        ok: true,
        status: 200,
        text: async function () {
          return JSON.stringify({ last_updated: calls, ttl: 1e306, data: { v: calls } });
        }
      };
    }
  });

  assert.equal((await c.feed('a')).data.v, 1);
  assert.equal((await c.feed('a')).data.v, 2);
  assert.equal(calls, 2);
});

test('getStations() gives a capacity that is not a whole number as undefined, not as served', async function () {
  const c = client(
    [
      { station_id: 's1', name: 's1', lat: 40.7, lon: -74, capacity: '39' },
      { station_id: 's2', name: 's2', lat: 40.8, lon: -74, capacity: 39 }
    ],
    [status('s1'), status('s2')]
  );
  const data = await new Promise(function (resolve) {
    c.getStations(null, resolve);
  });
  assert.equal(data.ok, true);
  const byId = Object.fromEntries(
    data.results.map(function (s) {
      return [s.id, s.capacity];
    })
  );
  assert.equal(byId.s1, undefined);
  assert.equal(byId.s2, 39);
});
