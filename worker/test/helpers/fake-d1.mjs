// An in-memory stand-in for a D1 database binding (env.DB) that knows exactly the statements in
// src/sql.js and nothing else: any other SQL throws, so a statement added to the Worker without a
// matching fake fails loudly. test/sql.test.mjs runs the same statements against real SQLite and
// checks this fake gives the same answers.
//
// The D1 surface used: prepare(sql).bind(...args).first() / .run() / .all(), and batch([...])
// (all-or-nothing, like D1).
import { SQL } from '../../src/sql.js';

const NAME_OF = new Map(Object.entries(SQL).map(([name, text]) => [text, name]));

const REQUEST_COLUMNS = ['id', 'name', 'username', 'contact', 'token_hash', 'pub_key', 'state', 'note',
  'sealed', 'access', 'created_at', 'answered_at', 'picked_up_at'];

const pick = (row, cols) => Object.fromEntries(cols.map((c) => [c, row[c]]));

// Each statement: (db, args) => { rows, changes }.
const IMPL = {
  getCounter(db, [hmac, day]) {
    const c = db.counter(hmac, day);
    return { rows: c ? [{ accepted: c.accepted, bad_codes: c.bad_codes }] : [], changes: 0 };
  },
  addBadCode(db, [hmac, day, max]) {
    const c = db.counter(hmac, day);
    if (!c) {
      db.counters.push({ hmac, day, accepted: 0, bad_codes: 1 });
      return { rows: [{ bad_codes: 1 }], changes: 1 };
    }
    if (!(c.bad_codes < max)) return { rows: [], changes: 0 };
    c.bad_codes++;
    return { rows: [{ bad_codes: c.bad_codes }], changes: 1 };
  },
  insertRequest(db, [id, name, username, contact, tokenHash, pubKey, createdAt, maxPending, hmac, day, maxAccepted, maxBad]) {
    const pending = db.requests.filter((r) => r.state === 'pending').length;
    const c = db.counter(hmac, day);
    const blocked = c && (c.accepted >= maxAccepted || c.bad_codes >= maxBad);
    if (!(pending < maxPending) || blocked) return { rows: [], changes: 0 };
    if (db.requests.some((r) => r.id === id)) throw new Error('D1_ERROR: UNIQUE constraint failed: requests.id');
    db.requests.push({
      id, name, username, contact, token_hash: tokenHash, pub_key: pubKey, state: 'pending',
      note: null, sealed: null, access: null, created_at: createdAt, answered_at: null, picked_up_at: null,
    });
    return { rows: [], changes: 1 };
  },
  countAccepted(db, [hmac, day, id]) {
    if (!db.requests.some((r) => r.id === id)) return { rows: [], changes: 0 };
    const c = db.counter(hmac, day);
    if (c) c.accepted++;
    else db.counters.push({ hmac, day, accepted: 1, bad_codes: 0 });
    return { rows: [], changes: 1 };
  },
  getTicket(db, [id]) {
    const r = db.requests.find((x) => x.id === id);
    return { rows: r ? [pick(r, ['token_hash', 'state', 'note', 'sealed', 'access'])] : [], changes: 0 };
  },
  ackPickup(db, [id, at]) {
    const r = db.requests.find((x) => x.id === id && x.state === 'approved');
    if (!r) return { rows: [], changes: 0 };
    Object.assign(r, { state: 'picked_up', sealed: null, picked_up_at: at });
    return { rows: [], changes: 1 };
  },
  listRequests(db) {
    const rows = [...db.requests]
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .map((r) => pick(r, ['id', 'name', 'username', 'contact', 'created_at', 'pub_key', 'state', 'answered_at', 'picked_up_at']));
    return { rows, changes: 0 };
  },
  approve(db, [id, sealed, access, at]) {
    const r = db.requests.find((x) => x.id === id && x.state === 'pending');
    if (!r) return { rows: [], changes: 0 };
    Object.assign(r, { state: 'approved', sealed, access, answered_at: at });
    return { rows: [], changes: 1 };
  },
  deny(db, [id, note, at]) {
    const r = db.requests.find((x) => x.id === id && x.state === 'pending');
    if (!r) return { rows: [], changes: 0 };
    Object.assign(r, { state: 'denied', note, answered_at: at });
    return { rows: [], changes: 1 };
  },
  getState(db, [id]) {
    const r = db.requests.find((x) => x.id === id);
    return { rows: r ? [{ state: r.state }] : [], changes: 0 };
  },
  deleteAnswered(db, [cutoff]) {
    const before = db.requests.length;
    db.requests = db.requests.filter((r) => !(r.answered_at !== null && r.answered_at < cutoff));
    return { rows: [], changes: before - db.requests.length };
  },
  deleteStalePending(db, [cutoff]) {
    const before = db.requests.length;
    db.requests = db.requests.filter((r) => !(r.state === 'pending' && r.created_at < cutoff));
    return { rows: [], changes: before - db.requests.length };
  },
  deleteOldCounters(db, [day]) {
    const before = db.counters.length;
    db.counters = db.counters.filter((c) => !(c.day < day));
    return { rows: [], changes: before - db.counters.length };
  },
};

for (const name of Object.keys(SQL)) {
  if (!IMPL[name]) throw new Error(`fake D1 has no implementation for SQL.${name}`);
}

export function fakeD1() {
  const db = {
    requests: [],
    counters: [],
    log: [], // { name, args } for every statement run
    failOn: null, // a statement name: the next run of it throws, like a D1 outage
    counter(hmac, day) { return this.counters.find((c) => c.hmac === hmac && c.day === day); },
  };

  function exec(sql, args) {
    const name = NAME_OF.get(sql);
    if (!name) throw new Error(`fake D1: unknown SQL: ${sql}`);
    for (const a of args) {
      // D1 refuses undefined and anything that isn't a number, string or null (booleans are coerced
      // by D1, but the Worker never binds one, so they're refused here to keep the types honest).
      if (!(a === null || typeof a === 'string' || (typeof a === 'number' && Number.isFinite(a)))) {
        throw new TypeError(`fake D1: ${name}: unsupported bind value ${String(a)}`);
      }
    }
    db.log.push({ name, args });
    if (db.failOn === name) {
      db.failOn = null;
      throw new Error('D1_ERROR: simulated outage');
    }
    return IMPL[name](db, args);
  }

  const result = (r) => ({ success: true, results: r.rows, meta: { changes: r.changes } });

  class Statement {
    constructor(sql, args = []) { this.sql = sql; this.args = args; }
    bind(...args) { return new Statement(this.sql, args); }
    async first() { return exec(this.sql, this.args).rows[0] ?? null; }
    async run() { return result(exec(this.sql, this.args)); }
    async all() { return result(exec(this.sql, this.args)); }
  }

  db.prepare = (sql) => new Statement(sql);
  db.batch = async (statements) => {
    const saved = structuredClone({ requests: db.requests, counters: db.counters });
    try {
      return statements.map((s) => result(exec(s.sql, s.args)));
    } catch (err) {
      db.requests = saved.requests;
      db.counters = saved.counters;
      throw err;
    }
  };
  db.columns = REQUEST_COLUMNS;
  return db;
}
