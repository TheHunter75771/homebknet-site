// The SQL is real: migrations/ and every statement in src/sql.js run against real SQLite (the
// engine D1 is built on), and the in-memory fake the other tests use must give the same answer
// for every step. Uses Python's built-in sqlite3 module, which every CI image has; skipped if no
// python3 is found (the other API tests still run on the fake).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { SQL } from '../src/sql.js';
import { fakeD1 } from './helpers/fake-d1.mjs';
import { WORKER } from './helpers/site.mjs';

const MIGRATIONS = path.join(WORKER, 'migrations');

// Reads {migrations:[sql], steps:[{sql,args,mode} | {batch:[...]}]} from stdin, prints one result
// per step. A batch runs in one transaction, rolled back if any statement fails.
const RUNNER = String.raw`
import json, sqlite3, sys
job = json.load(sys.stdin)
con = sqlite3.connect(':memory:', isolation_level=None)
for m in job['migrations']:
    con.executescript(m)
def one(s):
    cur = con.execute(s['sql'], s['args'])
    cols = [d[0] for d in cur.description] if cur.description else []
    rows = [dict(zip(cols, r)) for r in cur.fetchall()]
    if s['mode'] == 'first':
        return rows[0] if rows else None
    if s['mode'] == 'all':
        return rows
    return {'changes': cur.rowcount}
out = []
for step in job['steps']:
    try:
        if 'batch' in step:
            con.execute('BEGIN')
            try:
                res = [one(s) for s in step['batch']]
                con.execute('COMMIT')
            except Exception:
                con.execute('ROLLBACK')
                raise
            out.append(res)
        else:
            out.append(one(step))
    except Exception as e:
        out.append({'error': type(e).__name__})
print(json.dumps(out))
`;

const python = ['python3', 'python'].find((cmd) => spawnSync(cmd, ['-c', 'import sqlite3'], { encoding: 'utf8' }).status === 0);

function runSqlite(steps) {
  const migrations = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()
    .map((f) => readFileSync(path.join(MIGRATIONS, f), 'utf8'));
  const r = spawnSync(python, ['-I', '-c', RUNNER], { input: JSON.stringify({ migrations, steps }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

async function runFake(steps) {
  const db = fakeD1();
  const one = async (s) => {
    const st = db.prepare(s.sql).bind(...s.args);
    if (s.mode === 'first') return st.first();
    if (s.mode === 'all') return (await st.all()).results;
    return { changes: (await st.run()).meta.changes };
  };
  const out = [];
  for (const step of steps) {
    try {
      if (step.batch) {
        const res = await db.batch(step.batch.map((s) => db.prepare(s.sql).bind(...s.args)));
        out.push(res.map((r, i) => {
          const s = step.batch[i];
          if (s.mode === 'first') return r.results[0] ?? null;
          if (s.mode === 'all') return r.results;
          return { changes: r.meta.changes };
        }));
      } else {
        out.push(await one(step));
      }
    } catch {
      out.push({ error: 'IntegrityError' }); // the only failure the scenario provokes
    }
  }
  return { out, db };
}

const s = (name, args, mode = 'run', label) => ({ sql: SQL[name], args, mode, name, label });
const H = 'a'.repeat(64);
const KEY = 'B' + 'A'.repeat(86);
const T = 1_780_000_000_000;
const DAY = 86_400_000;
// insertRequest with small limits so the scenario can hit them: 2 pending, 2 accepted, 3 bad.
const insert = (id, hmac, at, day) => s('insertRequest', [id, `name ${id}`, null, null, H, KEY, at, 2, hmac, day, 2, 3]);
const store = (id, hmac, at, day, label) => ({ batch: [insert(id, hmac, at, day), s('countAccepted', [hmac, day, id])], label });

const SCENARIO = [
  s('getCounter', ['ip1', '2026-11-30'], 'first', 'no counter yet'),
  s('addBadCode', ['ip1', '2026-11-30', 3], 'first'),
  s('addBadCode', ['ip1', '2026-11-30', 3], 'first'),
  s('getCounter', ['ip1', '2026-11-30'], 'first'),
  store('r1', 'ip1', T, '2026-11-30'),
  store('r1', 'ip4', T + 1, '2026-11-30', 'duplicate id'), // the whole batch fails
  s('getCounter', ['ip4', '2026-11-30'], 'first', 'nothing counted after a failed batch'),
  s('getCounter', ['ip1', '2026-11-30'], 'first'),
  s('addBadCode', ['ip1', '2026-11-30', 3], 'first'), // third wrong code: now at the limit
  s('addBadCode', ['ip1', '2026-11-30', 3], 'first', 'past the wrong-code limit'),
  store('r2', 'ip1', T + 1, '2026-11-30', 'blocked by wrong codes'),
  store('r2', 'ip2', T + 2, '2026-11-30'),
  store('r3', 'ip3', T + 3, '2026-11-30', 'pending cap'),
  s('getCounter', ['ip3', '2026-11-30'], 'first', 'nothing counted for a refused insert'),
  s('approve', ['r1', '{"v":1}', 'Movies', T + 10]),
  s('approve', ['r1', '{"v":1}', 'Movies', T + 11], 'run', 'approve twice'),
  s('deny', ['r1', 'no', T + 12]),
  store('r3', 'ip2', T + 4, '2026-11-30'), // a slot freed up
  s('deny', ['r3', null, T + 13]),
  store('r4', 'ip2', T + 5, '2026-11-30', 'accepted limit'), // ip2 already has 2 accepted
  store('r4', 'ip2', T + 7, '2026-12-01'), // next UTC day: fresh counter
  s('getTicket', ['r1'], 'first'),
  s('getTicket', ['r3'], 'first'),
  s('getTicket', ['nope'], 'first'),
  s('ackPickup', ['r3', T + 20]), // denied: no change
  s('ackPickup', ['r1', T + 21]),
  s('ackPickup', ['r1', T + 22]), // already picked up
  s('getTicket', ['r1'], 'first', 'after pickup'),
  s('getState', ['r1'], 'first'),
  s('getState', ['nope'], 'first'),
  s('listRequests', [], 'all'),
  // Retention.
  s('deleteAnswered', [T + 12]), // r1 answered at T+10: gone; r3 at T+13 stays
  s('deleteStalePending', [T + 5]), // r2 (T+2) gone; r4 (T+7) stays
  s('listRequests', [], 'all', 'after first retention'),
  s('deleteOldCounters', ['2026-12-01']),
  s('getCounter', ['ip2', '2026-11-30'], 'first', 'old counter gone'),
  s('getCounter', ['ip2', '2026-12-01'], 'first', 'new counter kept'),
  s('deleteAnswered', [T + 30 * DAY]),
  s('deleteStalePending', [T + 30 * DAY]),
  s('listRequests', [], 'all', 'after full retention'),
];

test('every statement in src/sql.js is exercised by the scenario', () => {
  const used = new Set(SCENARIO.flatMap((st) => (st.batch ? st.batch : [st]).map((x) => x.name)));
  assert.deepEqual([...used].sort(), Object.keys(SQL).sort());
});

test('migrations + src/sql.js on real SQLite match the fake D1, step by step', { skip: python ? false : 'python3 with sqlite3 not found' }, async () => {
  const strip = ({ sql, args, mode }) => ({ sql, args, mode });
  const real = runSqlite(SCENARIO.map((st) => (st.batch ? { batch: st.batch.map(strip) } : strip(st))));
  const { out: fake } = await runFake(SCENARIO);
  assert.equal(real.length, SCENARIO.length);
  for (let i = 0; i < SCENARIO.length; i++) {
    const label = SCENARIO[i].batch ? `batch ${SCENARIO[i].batch.map((b) => b.name).join('+')}` : SCENARIO[i].name;
    assert.deepEqual(fake[i], real[i], `step ${i}: ${label}`);
  }
  // Spot checks that the scenario means what its comments say (on the real engine).
  const at = (label) => {
    const i = SCENARIO.findIndex((st) => st.label === label);
    assert.ok(i >= 0, label);
    return real[i];
  };
  assert.equal(at('no counter yet'), null);
  assert.deepEqual(at('duplicate id'), { error: 'IntegrityError' });
  assert.equal(at('nothing counted after a failed batch'), null);
  assert.equal(at('past the wrong-code limit'), null, 'a wrong code past the limit is not counted');
  assert.deepEqual(at('blocked by wrong codes'), [{ changes: 0 }, { changes: 0 }]);
  assert.deepEqual(at('pending cap'), [{ changes: 0 }, { changes: 0 }]);
  assert.equal(at('nothing counted for a refused insert'), null);
  assert.deepEqual(at('approve twice'), { changes: 0 });
  assert.deepEqual(at('accepted limit'), [{ changes: 0 }, { changes: 0 }]);
  assert.deepEqual(at('after pickup'), { token_hash: H, state: 'picked_up', note: null, sealed: null, access: 'Movies' });
  assert.deepEqual(at('after first retention').map((r) => r.id), ['r4', 'r3'], 'newest first');
  assert.equal(at('old counter gone'), null);
  assert.deepEqual(at('new counter kept'), { accepted: 1, bad_codes: 0 });
  assert.deepEqual(at('after full retention'), []);
});

test('the migration declares the tables and columns the contract names', () => {
  const text = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).map((f) => readFileSync(path.join(MIGRATIONS, f), 'utf8')).join('\n');
  for (const col of fakeD1().columns) assert.match(text, new RegExp(`^\\s+${col}\\s`, 'm'), `requests.${col}`);
  for (const col of ['hmac', 'day', 'accepted', 'bad_codes']) assert.match(text, new RegExp(`^\\s+${col}\\s`, 'm'), `ip_counters.${col}`);
  assert.match(text, /PRIMARY KEY \(hmac, day\)/);
  assert.match(text, /CHECK \(state IN \('pending', 'approved', 'denied', 'picked_up'\)\)/);
});
