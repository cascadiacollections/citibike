/**
 * Tests for examples/history.js, which records station availability in a
 * SQLite file with node:sqlite. Runs against the local fixture server and
 * writes only to a temporary directory. Skipped where the runtime has no
 * node:sqlite.
 * Runner: node:test. Assertions: node:assert/strict.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const Citibike = require('..');
const support = require('./support/server');
const history = require('../examples/history');

let hasSqlite = true;
try {
  require('node:sqlite');
} catch {
  hasSqlite = false;
}

const status = JSON.parse(support.fixture('station_status.json'));
const first = status.data.stations[0];

// The same feed a minute later: one station reported again with one bike fewer.
const later = JSON.parse(JSON.stringify(status));
later.data.stations[0].last_reported = first.last_reported + 60;
later.data.stations[0].num_bikes_available = first.num_bikes_available - 1;

const ROUTES = {
  '/now/station_information.json': { body: support.fixture('station_information.json') },
  '/now/station_status.json': { body: JSON.stringify(status) },
  '/later/station_information.json': { body: support.fixture('station_information.json') },
  '/later/station_status.json': { body: JSON.stringify(later) }
};

describe(
  'examples/history.js',
  { skip: hasSqlite ? false : 'node:sqlite is not available' },
  () => {
    let server, dir, db, now, next;

    before(async () => {
      server = await support.start(ROUTES);
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'citibike-history-'));
      db = history.open(path.join(dir, 'history.db'));
      now = await new Citibike({ restBase: server.base + '/now', cache: false }).stations();
      next = await new Citibike({ restBase: server.base + '/later', cache: false }).stations();
    });

    after(async () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
      await support.stop(server);
    });

    it('records one sample for every station that has reported', () => {
      const reported = now.filter((s) => s.lastReported !== null).length;
      assert.ok(reported > 0);
      assert.deepEqual(history.record(db, now), { stations: now.length, added: reported });
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stations').get().n, reported);
    });

    it('adds nothing when no station has reported again', () => {
      assert.equal(history.record(db, now).added, 0);
    });

    it('adds a sample only for the station that reported again', () => {
      assert.equal(history.record(db, next).added, 1);
      const rows = db
        .prepare('SELECT at, bikes FROM samples WHERE station_id = ? ORDER BY at')
        .all(first.station_id);
      assert.deepEqual(
        rows.map((r) => ({ at: r.at, bikes: r.bikes })),
        [
          { at: first.last_reported, bikes: first.num_bikes_available },
          { at: first.last_reported + 60, bikes: first.num_bikes_available - 1 }
        ]
      );
    });

    it('ranks the station whose bike count moved first', () => {
      const top = history.busiest(db, 1)[0];
      assert.equal(top.high - top.low, 1);
      assert.equal(top.samples, 2);
    });

    it('keeps the history when the database is reopened', () => {
      const again = history.open(path.join(dir, 'history.db'));
      try {
        assert.equal(
          again
            .prepare('SELECT COUNT(*) AS n FROM samples WHERE station_id = ?')
            .get(first.station_id).n,
          2
        );
      } finally {
        again.close();
      }
    });

    it('rolls back a poll that fails part way', () => {
      const count = db.prepare('SELECT COUNT(*) AS n FROM samples').get().n;
      const bad = [
        Object.assign({}, now[0], { id: 'new-station', lastReported: 1 }),
        Object.assign({}, now[0], { id: 'broken-station', lastReported: 1, name: null })
      ];
      assert.throws(() => history.record(db, bad));
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM samples').get().n, count);
      assert.equal(
        db.prepare("SELECT COUNT(*) AS n FROM stations WHERE station_id = 'new-station'").get().n,
        0
      );
    });
  }
);

describe('examples/history.js options', () => {
  it('defaults to a one-minute poll into citibike-history.db', () => {
    assert.deepEqual(history.parse([]), { db: 'citibike-history.db', interval: 60, once: false });
  });

  it('reads --once, --db and --interval', () => {
    assert.deepEqual(history.parse(['--once', '--db', 'x.db', '--interval', '300']), {
      db: 'x.db',
      interval: 300,
      once: true
    });
  });

  it('rejects an unknown flag or a bad interval', () => {
    assert.throws(() => history.parse(['--nope']), /Usage/);
    assert.throws(() => history.parse(['--interval', '0']), /Usage/);
    assert.throws(() => history.parse(['--interval', 'Infinity']), /Usage/);
    assert.throws(() => history.parse(['--interval', '2147484']), /Usage/);
  });

  it(
    'fetches fresh feeds on each poll instead of serving the cached response',
    { skip: hasSqlite ? false : 'node:sqlite is not available' },
    async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'citibike-history-cli-'));
      const dbPath = path.join(tmp, 'history.db');
      const preloadPath = path.join(tmp, 'preload.js');
      const infoBody = support.fixture('station_information.json');
      const firstBody = JSON.stringify(status);
      const secondBody = JSON.stringify(later);

      // Stub globalThis.fetch so the CLI runs offline against two sequential
      // responses that both carry ttl: 60. With caching mistakenly left on,
      // the second poll at 0.05 s returns the cached first response instead of
      // fetching the updated status.
      fs.writeFileSync(
        preloadPath,
        [
          'const infoBody = ' + JSON.stringify(infoBody) + ';',
          'const statuses = [' +
            JSON.stringify(firstBody) +
            ', ' +
            JSON.stringify(secondBody) +
            '];',
          'let statusCalls = 0;',
          'globalThis.fetch = async (url) => {',
          '  if (String(url).includes("station_information")) {',
          '    return new Response(infoBody, { status: 200, headers: { "content-type": "application/json" } });',
          '  }',
          '  const body = statuses[Math.min(statusCalls, statuses.length - 1)];',
          '  statusCalls += 1;',
          '  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });',
          '};'
        ].join('\n')
      );

      try {
        const script = path.join(__dirname, '..', 'examples', 'history.js');
        const child = spawn(
          process.execPath,
          ['--require', preloadPath, script, '--db', dbPath, '--interval', '0.05'],
          { stdio: ['ignore', 'pipe', 'pipe'] }
        );

        let stdout = '';
        let stderr = '';
        let polls = 0;
        let stopped = false;

        const exitCode = await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error('history.js timed out\nstdout:\n' + stdout + '\nstderr:\n' + stderr));
          }, 5000);

          child.stdout.on('data', (chunk) => {
            stdout += chunk.toString('utf8');
            polls = (stdout.match(/stations reported since the last poll/g) || []).length;
            if (polls >= 2 && !stopped) {
              stopped = true;
              child.kill('SIGINT');
            }
          });
          child.stderr.on('data', (chunk) => {
            stderr += chunk.toString('utf8');
          });
          child.on('error', (err) => {
            clearTimeout(timeout);
            reject(err);
          });
          child.on('close', (code) => {
            clearTimeout(timeout);
            resolve(code);
          });
        });

        assert.equal(exitCode, 0, stderr);
        const recorded = history.open(dbPath);
        try {
          const rows = recorded
            .prepare('SELECT at, bikes FROM samples WHERE station_id = ? ORDER BY at')
            .all(first.station_id);
          assert.deepEqual(
            rows.map((r) => ({ at: r.at, bikes: r.bikes })),
            [
              { at: first.last_reported, bikes: first.num_bikes_available },
              { at: first.last_reported + 60, bikes: first.num_bikes_available - 1 }
            ]
          );
        } finally {
          recorded.close();
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  );
});
