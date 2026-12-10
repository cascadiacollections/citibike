'use strict';

// Cases found by fuzzing the client against generated feeds.
const test = require('node:test');
const assert = require('node:assert/strict');
const Citibike = require('..');

function feed( stations ) {
    return JSON.stringify({ last_updated: 1, ttl: 60, data: { stations: stations } });
}

function client( info, status, extra ) {
    return new Citibike(Object.assign({
        restBase: 'http://x',
        fetch: async function( url ) {
            return { ok: true, status: 200, text: async function() { return url.includes('information') ? feed(info) : feed(status); } };
        }
    }, extra));
}

const status = function( id ) {
    return { station_id: id, num_bikes_available: 1, num_docks_available: 1, is_installed: 1, is_renting: 1, is_returning: 1, last_reported: 1 };
};

test('a null station entry is an EPAYLOAD error, not a TypeError', async function() {
    const c = client([null, { station_id: 's1', name: 's1', lat: 40.7, lon: -74 }], [status('s1')]);
    await assert.rejects(c.stations(), { name: 'CitibikeError', code: 'EPAYLOAD' });
});

test('a timeout of Infinity, a numeric string or a fraction still fetches', async function() {
    for (const timeout of [Infinity, '5000', 2500.5, 2 ** 40]) {
        const c = client([{ station_id: 's1', name: 's1', lat: 40.7, lon: -74 }], [status('s1')], { timeout: timeout });
        assert.equal((await c.stations()).length, 1, String(timeout));
    }
});

test('status-only ids that are Object.prototype keys stay out of the 2.x join', async function() {
    const c = client([{ station_id: 's1', name: 's1', lat: 40.7, lon: -74 }], [status('s1'), status('toString'), status('constructor')]);
    const result = await new Promise(function( resolve ) { c.getStations(resolve); });
    assert.deepEqual(result.results.map(function( s ) { return s.stationId; }), ['s1']);
});

test('fresh and clearCache() are not undone by a request already in flight', async function() {
    let version = 1;
    let release;
    const gate = new Promise(function( resolve ) { release = resolve; });
    let calls = 0;
    const c = new Citibike({
        restBase: 'http://x',
        fetch: async function() {
            calls += 1;
            const seen = version;
            if (calls === 1) await gate;
            return { ok: true, status: 200, text: async function() { return JSON.stringify({ last_updated: 1, ttl: 60, data: { v: seen } }); } };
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
