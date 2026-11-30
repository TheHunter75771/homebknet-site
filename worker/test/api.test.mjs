// The account-request API (src/api.js): routing, guards, validation, limits, pickup, admin,
// retention and logs. D1 is the in-memory fake in helpers/fake-d1.mjs (checked against real
// SQLite in sql.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  handleApi, runRetention, secretsEqual, cleanSealed, clientKey, b64urlEncode, b64urlDecode,
  MAX_BODY_BYTES, MAX_PENDING, SECRETS,
} from '../src/api.js';
import { RESPONSE_HEADERS } from '../src/handler.js';
import { fakeD1 } from './helpers/fake-d1.mjs';

const T0 = Date.parse('2026-11-30T12:00:00Z');
const DAY = 86_400_000;
const SITE = 'https://homebknet.us';
const ADMIN = 'admin-token-for-tests-only-0123456789';
const SALT = 'ip-salt-for-tests-only';
const HOUSE = 'Lantern';
const IP = '127.0.0.1';
const IP2 = '2001:db8::7';
const ch = (cp) => String.fromCodePoint(cp);
const subtle = crypto.subtle;

const toHex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

async function hmacHex(secret, msg) {
  const key = await subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await subtle.sign('HMAC', key, new TextEncoder().encode(msg)));
}

// What the friend's browser makes on submit (C1).
async function makeFriend() {
  const token = crypto.getRandomValues(new Uint8Array(32));
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  return {
    pair,
    token: b64urlEncode(token),
    tokenHash: toHex(await subtle.digest('SHA-256', token)),
    pubKey: b64urlEncode(raw),
  };
}

// What the dashboard does on approve (C1), so a test can open it again with the friend's key.
const INFO = new TextEncoder().encode('homebknet-ticket-v1');
async function aesKey(privateKey, publicKey) {
  const bits = await subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256);
  const hk = await subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: INFO }, hk, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(friendPubKey, id, plaintext) {
  const eph = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pub = await subtle.importKey('raw', b64urlDecode(friendPubKey), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const key = await aesKey(eph.privateKey, pub);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(id) }, key, new TextEncoder().encode(JSON.stringify(plaintext)));
  return { v: 1, epk: b64urlEncode(new Uint8Array(await subtle.exportKey('raw', eph.publicKey))), iv: b64urlEncode(iv), ct: b64urlEncode(new Uint8Array(ct)) };
}
async function unseal(friend, id, sealed) {
  const epk = await subtle.importKey('raw', b64urlDecode(sealed.epk), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const key = await aesKey(friend.pair.privateKey, epk);
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: b64urlDecode(sealed.iv), additionalData: new TextEncoder().encode(id) }, key, b64urlDecode(sealed.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}

// A sealed blob of the right shape (contents don't matter to the Worker).
const FAKE_EPK = (() => { const b = new Uint8Array(65).fill(7); b[0] = 4; return b64urlEncode(b); })();
const fakeSealed = (over = {}) => ({ v: 1, epk: FAKE_EPK, iv: b64urlEncode(new Uint8Array(12).fill(1)), ct: b64urlEncode(new Uint8Array(48).fill(2)), ...over });

function setup({ env = {}, clock = T0 } = {}) {
  const db = fakeD1();
  const s = { db, clock };
  s.env = { HOUSE_CODE: HOUSE, ADMIN_TOKEN: ADMIN, IP_SALT: SALT, DB: db, ...env };
  s.deps = { now: () => s.clock };
  s.call = async (path, { method = 'POST', body, raw, headers = {}, ip = IP, admin = false } = {}) => {
    const h = { 'cf-connecting-ip': ip, ...headers };
    if (method === 'POST' && !Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['content-type'] = 'application/json';
    if (admin) h.authorization = `Bearer ${ADMIN}`;
    for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k];
    const init = { method, headers: h };
    if (raw !== undefined) init.body = raw;
    else if (body !== undefined) init.body = JSON.stringify(body);
    return s.send(new Request(SITE + path, init));
  };
  s.send = async (request) => {
    const res = await handleApi(request, s.env, s.deps);
    const text = res.body ? await res.text() : '';
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { res, status: res.status, body: json, text };
  };
  s.submit = (friend, over = {}, opts = {}) => s.call('/api/requests', {
    body: { name: 'Sam', houseCode: HOUSE, tokenHash: friend.tokenHash, pubKey: friend.pubKey, agree: true, ...over },
    ...opts,
  });
  s.status = (id, token) => s.call('/api/requests/status', { body: { id, token } });
  s.ack = (id, token) => s.call('/api/requests/ack', { body: { id, token } });
  s.approve = (id, body = { sealed: fakeSealed(), access: 'Movies and Shows \u00b7 up to 2 screens' }, opts = {}) =>
    s.call(`/api/admin/requests/${id}/approve`, { body, admin: true, ...opts });
  s.deny = (id, body = {}, opts = {}) => s.call(`/api/admin/requests/${id}/deny`, { body, admin: true, ...opts });
  s.list = () => s.call('/api/admin/requests', { method: 'GET', admin: true });
  s.row = (id) => db.requests.find((r) => r.id === id);
  return s;
}

// A stored row, bypassing the API (for retention and caps).
let seeded = 0;
function seedRow(db, over = {}) {
  const id = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  const row = {
    id, name: `seed ${++seeded}`, username: null, contact: null, token_hash: '0'.repeat(64), pub_key: FAKE_EPK,
    state: 'pending', note: null, sealed: null, access: null, created_at: T0, answered_at: null, picked_up_at: null, ...over,
  };
  db.requests.push(row);
  return row;
}

const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const SOME_ID = 'AAAAAAAAAAAAAAAAAAAAAA';

// ---- configuration: never runs open ----------------------------------------------------

const ALL_ROUTES = [
  ['POST', '/api/requests'], ['POST', '/api/requests/status'], ['POST', '/api/requests/ack'],
  ['GET', '/api/admin/requests'], ['POST', `/api/admin/requests/${SOME_ID}/approve`], ['POST', `/api/admin/requests/${SOME_ID}/deny`],
  ['GET', '/api/nope'],
];

test('a missing, empty or blank secret, or no DB binding, makes every route answer 503', async () => {
  const variants = [
    ...SECRETS.map((k) => ({ [k]: undefined })),
    ...SECRETS.map((k) => ({ [k]: '' })),
    ...SECRETS.map((k) => ({ [k]: '   ' })),
    { DB: undefined }, { DB: {} },
  ];
  for (const over of variants) {
    for (const [method, path] of ALL_ROUTES) {
      const s = setup();
      Object.assign(s.env, over);
      for (const k of Object.keys(over)) if (over[k] === undefined) delete s.env[k];
      const friend = await makeFriend();
      const r = await s.call(path, { method, admin: true, body: method === 'POST' ? { name: 'Sam', houseCode: HOUSE, tokenHash: friend.tokenHash, pubKey: friend.pubKey, agree: true } : undefined });
      assert.equal(r.status, 503, `${JSON.stringify(Object.keys(over))} ${method} ${path}`);
      assert.deepEqual(r.body, { error: 'unavailable' });
      assert.equal(r.res.headers.get('cache-control'), 'no-store');
      assert.equal(s.db.log.length, 0, 'nothing touched the database');
    }
  }
});

test('a D1 failure answers 503 without details, and nothing half-written survives', async () => {
  const s = setup();
  s.db.failOn = 'countAccepted';
  const r = await s.submit(await makeFriend());
  assert.equal(r.status, 503);
  assert.deepEqual(r.body, { error: 'unavailable' });
  assert.ok(!/D1|stack|Error/.test(r.text));
  assert.equal(s.db.requests.length, 0, 'the batch rolled back');
  assert.equal(s.db.counters.length, 0);
});

// ---- routing, methods, headers -----------------------------------------------------------

test('unknown /api/* paths are a JSON 404', async () => {
  const s = setup();
  for (const path of ['/api/', '/api/requests/', '/api/request', '/api/requests/status/', '/api/requests/x', '/api/admin',
    '/api/admin/requests/', `/api/admin/requests/${SOME_ID}`, `/api/admin/requests/${SOME_ID}/delete`,
    `/api/admin/requests/${SOME_ID}/approve/`, '/api/status.json', '/api/hasOwnProperty', '/api/__proto__']) {
    for (const method of ['GET', 'POST']) {
      const r = await s.call(path, { method, body: method === 'POST' ? {} : undefined, admin: true });
      assert.equal(r.status, 404, `${method} ${path}`);
      assert.deepEqual(r.body, { error: 'not found' });
      assert.equal(r.res.headers.get('content-type'), 'application/json; charset=utf-8');
    }
  }
});

test('a malformed request id in an admin path is a 404 (after auth)', async () => {
  const s = setup();
  for (const id of ['short', 'A'.repeat(23), 'A'.repeat(21) + '=', 'A'.repeat(21) + '+', 'AAAAAAAAAAAAAAAAAAAAAB']) {
    const r = await s.approve(id);
    assert.equal(r.status, 404, id);
    assert.equal((await s.call(`/api/admin/requests/${id}/approve`, { body: {} })).status, 401, `${id} without auth`);
  }
});

test('wrong methods get 405 with Allow', async () => {
  const s = setup();
  const cases = [
    ['/api/requests', ['GET', 'HEAD', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'], 'POST'],
    ['/api/requests/status', ['GET', 'PUT', 'OPTIONS'], 'POST'],
    ['/api/requests/ack', ['GET', 'DELETE'], 'POST'],
    ['/api/admin/requests', ['POST', 'PUT', 'DELETE', 'HEAD'], 'GET'],
    [`/api/admin/requests/${SOME_ID}/approve`, ['GET', 'PUT'], 'POST'],
    [`/api/admin/requests/${SOME_ID}/deny`, ['GET', 'DELETE'], 'POST'],
  ];
  for (const [path, methods, allow] of cases) {
    for (const method of methods) {
      const r = await s.call(path, { method, admin: true, body: ['GET', 'HEAD'].includes(method) ? undefined : {} });
      assert.equal(r.status, 405, `${method} ${path}`);
      assert.equal(r.res.headers.get('allow'), allow);
    }
  }
  assert.equal(s.db.log.length, 0);
});

test('every /api response is no-store, carries the security headers and no CORS headers', async () => {
  const s = setup();
  const friend = await makeFriend();
  const created = await s.submit(friend);
  const responses = [
    created,
    await s.submit(friend, { houseCode: 'wrong' }),
    await s.submit(friend, { name: '' }),
    await s.status(created.body.id, friend.token),
    await s.status(SOME_ID, friend.token),
    await s.list(),
    await s.call('/api/admin/requests', { method: 'GET' }),
    await s.approve(created.body.id),
    await s.approve(created.body.id),
    await s.ack(created.body.id, friend.token),
    await s.call('/api/nope', { method: 'GET' }),
    await s.call('/api/requests', { method: 'GET' }),
    await s.call('/api/requests', { body: {}, headers: { origin: 'https://evil.example' } }),
    await s.call('/api/requests', { raw: 'x', headers: { 'content-type': 'text/plain' } }),
    await s.call('/api/requests', { raw: 'x'.repeat(MAX_BODY_BYTES + 1) }),
  ];
  for (const { res } of responses) {
    for (const [k, v] of Object.entries(RESPONSE_HEADERS)) {
      if (k === 'content-type' && res.status === 204) continue;
      assert.equal(res.headers.get(k), v, `${res.status} ${k}`);
    }
    for (const [k] of res.headers) assert.ok(!k.startsWith('access-control-'), `${res.status}: ${k}`);
  }
  assert.ok(responses.some((r) => r.status === 204));
  assert.equal(responses.find((r) => r.status === 204).res.headers.get('content-type'), null, '204 has no body or body type');
});

// ---- POST guards: Origin, Content-Type, size, JSON ------------------------------------------

test('public POSTs refuse a foreign Origin; no Origin or the site origin is fine', async () => {
  const s = setup();
  const friend = await makeFriend();
  for (const path of ['/api/requests', '/api/requests/status', '/api/requests/ack']) {
    for (const origin of ['https://evil.example', 'http://homebknet.us', 'https://homebknet.us:8443', 'https://elsewhere.example', 'null', '', 'https://homebknet.us/']) {
      const r = await s.call(path, { body: {}, headers: { origin } });
      assert.equal(r.status, 403, `${path} Origin ${JSON.stringify(origin)}`);
      assert.deepEqual(r.body, { error: 'origin' });
    }
  }
  assert.equal(s.db.log.length, 0, 'refused before any database work');
  assert.equal((await s.submit(friend, {}, { headers: { origin: SITE } })).status, 201);
  assert.equal((await s.submit(await makeFriend(), {}, { headers: {} })).status, 201);
});

test('admin POSTs come from the dashboard server, so Origin is not checked there', async () => {
  const s = setup();
  const row = seedRow(s.db);
  assert.equal((await s.deny(row.id, {}, { headers: { origin: 'https://evil.example' } })).status, 204);
});

test('POSTs need Content-Type: application/json (parameters and case allowed)', async () => {
  const s = setup();
  const friend = await makeFriend();
  const body = JSON.stringify({ name: 'Sam', houseCode: HOUSE, tokenHash: friend.tokenHash, pubKey: friend.pubKey, agree: true });
  for (const ct of [undefined, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data', 'application/jsonx', 'application/json-patch+json', 'text/json']) {
    for (const path of ['/api/requests', '/api/requests/status', '/api/requests/ack']) {
      const req = new Request(SITE + path, { method: 'POST', body, headers: { 'cf-connecting-ip': IP } });
      if (ct === undefined) req.headers.delete('content-type'); else req.headers.set('content-type', ct);
      const r = await s.send(req);
      assert.equal(r.status, 415, `${path} ${ct}`);
      assert.deepEqual(r.body, { error: 'content type' });
    }
  }
  const adminNoType = new Request(`${SITE}/api/admin/requests/${SOME_ID}/deny`, { method: 'POST', body: '{}', headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'text/plain' } });
  assert.equal((await s.send(adminNoType)).status, 415, 'admin POSTs too');
  assert.equal(s.db.requests.length, 0);
  assert.equal((await s.submit(friend, {}, { headers: { 'content-type': 'Application/JSON; charset=utf-8' } })).status, 201);
});

test('bodies over 4 KB are refused (413) before they are parsed or stored', async () => {
  const s = setup();
  const friend = await makeFriend();
  const padded = (n) => {
    const base = { name: 'Sam', houseCode: HOUSE, tokenHash: friend.tokenHash, pubKey: friend.pubKey, agree: true, pad: '' };
    const len = JSON.stringify(base).length;
    return JSON.stringify({ ...base, pad: 'x'.repeat(n - len) });
  };
  assert.equal(padded(MAX_BODY_BYTES).length, MAX_BODY_BYTES);
  const over = await s.call('/api/requests', { raw: padded(MAX_BODY_BYTES + 1) });
  assert.equal(over.status, 413);
  assert.deepEqual(over.body, { error: 'too large' });
  assert.equal(s.db.log.length, 0);
  assert.equal((await s.call('/api/requests', { raw: padded(MAX_BODY_BYTES) })).status, 201, 'exactly 4096 bytes is fine');
});

test('the declared length is checked before the body is read at all', async () => {
  const s = setup();
  let reads = 0;
  const fake = {
    url: `${SITE}/api/requests`,
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json', 'content-length': String(MAX_BODY_BYTES + 1), 'cf-connecting-ip': IP }),
    get body() { reads++; throw new Error('read the body'); },
  };
  const r = await s.send(fake);
  assert.equal(r.status, 413);
  assert.equal(reads, 0);
  for (const bad of ['-1', '1e9', 'abc', '4096, 4096', '99999999999999999999']) {
    fake.headers.set('content-length', bad);
    assert.equal((await s.send(fake)).status, 413, `Content-Length ${bad}`);
  }
  assert.equal(reads, 0);
});

test('a body without Content-Length is cut off as soon as it goes over 4 KB', async () => {
  const s = setup();
  let pulled = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulled++;
      if (pulled > 100) controller.close();
      else controller.enqueue(new Uint8Array(1024).fill(0x20));
    },
  });
  const req = new Request(`${SITE}/api/requests`, { method: 'POST', body: stream, duplex: 'half', headers: { 'content-type': 'application/json' } });
  assert.equal(req.headers.get('content-length'), null);
  const r = await s.send(req);
  assert.equal(r.status, 413);
  assert.ok(pulled <= 7, `stopped early (pulled ${pulled} chunks)`);
});

test('bodies that are not a JSON object are 400 body', async () => {
  const s = setup();
  for (const raw of ['', 'nope', '{', '[]', '[{"name":"x"}]', 'null', '42', '"str"', 'true']) {
    for (const path of ['/api/requests', '/api/requests/status', '/api/requests/ack']) {
      const r = await s.call(path, { raw });
      assert.equal(r.status, 400, `${path} ${raw}`);
      assert.deepEqual(r.body, { error: 'invalid', field: 'body' });
    }
  }
  const bad = await s.call('/api/requests', { raw: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]) });
  assert.deepEqual(bad.body, { error: 'invalid', field: 'body' }, 'not UTF-8');
});

// ---- POST /api/requests ---------------------------------------------------------------------

test('a good request is stored as pending and answered 201 {id}', async () => {
  const s = setup();
  const friend = await makeFriend();
  const r = await s.submit(friend, { name: '  Sam Rivera  ', username: '  Sam.R_1-x ', contact: '  sam on signal ' });
  assert.equal(r.status, 201);
  assert.deepEqual(Object.keys(r.body), ['id']);
  assert.match(r.body.id, ID_RE);
  assert.equal(b64urlDecode(r.body.id).length, 16);
  const row = s.row(r.body.id);
  assert.deepEqual(row, {
    id: r.body.id, name: 'Sam Rivera', username: 'sam.r_1-x', contact: 'sam on signal', token_hash: friend.tokenHash,
    pub_key: friend.pubKey, state: 'pending', note: null, sealed: null, access: null, created_at: T0, answered_at: null, picked_up_at: null,
  });
  assert.deepEqual(s.db.counters, [{ hmac: await hmacHex(SALT, IP), day: '2026-11-30', accepted: 1, bad_codes: 0 }]);
  const all = JSON.stringify({ requests: s.db.requests, counters: s.db.counters });
  assert.ok(!all.includes(IP), 'the IP itself is never stored');
});

test('ids are fresh random values', async () => {
  const s = setup();
  const ids = new Set();
  for (let i = 0; i < 3; i++) ids.add((await s.submit(await makeFriend(), {}, { ip: `client-${i}` })).body.id);
  assert.equal(ids.size, 3);
});

test('optional fields may be absent, null or blank', async () => {
  const s = setup();
  for (const [i, over] of [{}, { username: null, contact: null }, { username: '', contact: '' }, { username: '   ', contact: '  ' }].entries()) {
    const r = await s.submit(await makeFriend(), over, { ip: `client-${i}` });
    assert.equal(r.status, 201, JSON.stringify(over));
    assert.equal(s.row(r.body.id).username, null);
    assert.equal(s.row(r.body.id).contact, null);
  }
});

const BAD_FIELDS = [
  ['name', [undefined, null, '', '    ', 42, ['Sam'], { a: 1 }, 'x'.repeat(61), 'Sam <b>', 'a>b', 'line\nbreak', 'tab\there',
    'nul\u0000', 'del\u007f', 'c1\u0085', 'bidi\u202eevil', 'zero\u200bwidth', 'lrm\u200e', 'rlm\u200fx', 'wj\u2060x', 'lre\u202ax', 'iso\u2066late', 'pdi\u2069x', 'b\ufeffom', 'sep\u2028x']],
  ['username', [42, true, ['a'], 'a', 'A', 'x'.repeat(33), 'has space', 'sam!', 'sam/../x', 'caf\u00e9', 'sam@host', '\u0430dmin']],
  ['contact', [42, { a: 1 }, 'x'.repeat(101), 'call\nme', 'esc\u001b[31m', 'rlo\u202e']],
  ['houseCode', [undefined, null, '', '   ', 42, ['Lantern']]],
  ['tokenHash', [undefined, null, '', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), 42]],
  ['agree', [undefined, null, false, 'true', 1, 'yes', {}]],
];

test('each field rule gives 400 {"error":"invalid","field"} and stores nothing', async () => {
  const s = setup();
  const friend = await makeFriend();
  for (const [field, values] of BAD_FIELDS) {
    for (const v of values) {
      const body = { name: 'Sam', houseCode: HOUSE, tokenHash: friend.tokenHash, pubKey: friend.pubKey, agree: true, [field]: v };
      if (v === undefined) delete body[field];
      const r = await s.call('/api/requests', { body });
      assert.equal(r.status, 400, `${field} = ${JSON.stringify(v)}`);
      assert.deepEqual(r.body, { error: 'invalid', field }, `${field} = ${JSON.stringify(v)}`);
    }
  }
  assert.equal(s.db.requests.length, 0);
  assert.equal(s.db.counters.length, 0, 'invalid requests do not count against the client');
});

test('pubKey must be base64url of a raw uncompressed P-256 point', async () => {
  const s = setup();
  const friend = await makeFriend();
  const raw = b64urlDecode(friend.pubKey);
  const flipped = Uint8Array.from(raw); flipped[64] ^= 1; // almost surely off the curve
  const compressed = Uint8Array.from(raw.slice(0, 33)); compressed[0] = 2;
  const std = btoa(String.fromCharCode(...raw)); // standard base64 alphabet, padded
  const bad = [undefined, null, 42, '', friend.pubKey + '=', friend.pubKey.slice(1), friend.pubKey + 'A',
    b64urlEncode(raw.slice(0, 64)), b64urlEncode(compressed), b64urlEncode(flipped), b64urlEncode(new Uint8Array(65)),
    std, friend.pubKey.replace(/.$/, '!')];
  for (const pubKey of bad) {
    const body = { name: 'Sam', houseCode: HOUSE, tokenHash: friend.tokenHash, pubKey, agree: true };
    if (pubKey === undefined) delete body.pubKey;
    const r = await s.call('/api/requests', { body });
    assert.deepEqual(r.body, { error: 'invalid', field: 'pubKey' }, String(pubKey));
  }
  assert.equal(s.db.requests.length, 0);
});

test('length limits count characters, not bytes, and the edges are allowed', async () => {
  const s = setup();
  const okName = '\u{1f600}'.repeat(60); // 60 characters, 240 bytes
  const r1 = await s.submit(await makeFriend(), { name: okName, contact: '\u00e9'.repeat(100) }, { ip: 'a' });
  assert.equal(r1.status, 201);
  const r2 = await s.submit(await makeFriend(), { name: '\u{1f600}'.repeat(61) }, { ip: 'b' });
  assert.deepEqual(r2.body, { error: 'invalid', field: 'name' });
  const r3 = await s.submit(await makeFriend(), { username: 'ab', contact: 'a <b> & c' }, { ip: 'c' });
  assert.equal(r3.status, 201, 'two-character username; < and > are allowed in contact');
  const r4 = await s.submit(await makeFriend(), { username: 'x'.repeat(32) }, { ip: 'd' });
  assert.equal(r4.status, 201);
});

test('names may use ZWNJ and ZWJ (scripts that need them, emoji sequences)', async () => {
  const s = setup();
  for (const [i, name] of ['\u0645\u06cc\u200c\u062e\u0648\u0627\u0645', 'Sam \u{1f468}\u200d\u{1f469}\u200d\u{1f467}', 'a\u200db'].entries()) {
    const r = await s.submit(await makeFriend(), { name }, { ip: `zw-${i}` });
    assert.equal(r.status, 201, JSON.stringify(name));
    assert.equal(s.row(r.body.id).name, name);
  }
});

test('the house code is compared trimmed and case-insensitively', async () => {
  const s = setup({ env: { HOUSE_CODE: '  LanTern ' } });
  for (const [i, code] of ['lantern', 'LANTERN', '  Lantern\t', 'lAnTeRn '].entries()) {
    assert.equal((await s.submit(await makeFriend(), { houseCode: code }, { ip: `ok-${i}` })).status, 201, code);
  }
  for (const code of ['lanter', 'lanterns', 'lan tern', 'Lantern!', 'l\u0430ntern']) {
    const r = await s.submit(await makeFriend(), { houseCode: code }, { ip: 'guesser' });
    assert.equal(r.status, 403, code);
    assert.deepEqual(r.body, { error: 'code' });
  }
  assert.equal(s.db.requests.length, 4);
});

test('secretsEqual: equal, unequal, different lengths, empty', async () => {
  assert.equal(await secretsEqual('abc', 'abc'), true);
  assert.equal(await secretsEqual('', ''), true);
  assert.equal(await secretsEqual('abc', 'abd'), false);
  assert.equal(await secretsEqual('abc', 'abcd'), false);
  assert.equal(await secretsEqual('', 'a'), false);
  assert.equal(await secretsEqual('x'.repeat(1000), 'x'.repeat(999) + 'y'), false);
});

test('10 wrong house codes per client per UTC day, then 429 for everything, even the right code', async () => {
  const s = setup();
  const friend = await makeFriend();
  for (let i = 1; i <= 10; i++) {
    const r = await s.submit(friend, { houseCode: `wrong-${i}` });
    assert.equal(r.status, 403, `guess ${i}`);
  }
  const hmac = await hmacHex(SALT, IP);
  assert.equal(s.db.counter(hmac, '2026-11-30').bad_codes, 10);
  const mark = s.db.log.length;
  for (const code of ['wrong-11', HOUSE]) {
    const r = await s.submit(friend, { houseCode: code });
    assert.equal(r.status, 429, code);
    assert.deepEqual(r.body, { error: 'limit' });
  }
  assert.equal(s.db.counter(hmac, '2026-11-30').bad_codes, 10, 'not counted past the limit');
  assert.equal(s.db.requests.length, 0);
  assert.deepEqual(s.db.log.slice(mark).map((l) => l.name), ['getCounter', 'getCounter'],
    'a locked-out client is answered from the counter alone: no code check, no store attempt');
  assert.equal((await s.submit(friend, {}, { ip: IP2 })).status, 201, 'another client is unaffected');
  s.clock = Date.parse('2026-12-01T00:00:01Z');
  assert.equal((await s.submit(await makeFriend())).status, 201, 'a new UTC day starts fresh');
});

test('a burst of wrong codes at the limit gets one more 403 and then only 429s', async () => {
  const s = setup();
  const friend = await makeFriend();
  for (let i = 1; i <= 9; i++) await s.submit(friend, { houseCode: `wrong-${i}` });
  const burst = await Promise.all(Array.from({ length: 5 }, (_, i) => s.submit(friend, { houseCode: `burst-${i}` })));
  assert.deepEqual(burst.map((r) => r.status).sort(), [403, 429, 429, 429, 429]);
});

test('3 accepted requests per client per UTC day', async () => {
  const s = setup();
  for (let i = 1; i <= 3; i++) assert.equal((await s.submit(await makeFriend())).status, 201, `request ${i}`);
  const fourth = await s.submit(await makeFriend());
  assert.equal(fourth.status, 429);
  assert.deepEqual(fourth.body, { error: 'limit' });
  assert.equal(s.db.requests.length, 3);
  assert.equal((await s.submit(await makeFriend(), {}, { ip: IP2 })).status, 201, 'another client is unaffected');
  s.clock = T0 + DAY;
  assert.equal((await s.submit(await makeFriend())).status, 201, 'the next UTC day starts fresh');
});

test('the day is the UTC day', async () => {
  const s = setup({ clock: Date.parse('2026-11-30T23:59:59Z') });
  for (let i = 0; i < 3; i++) await s.submit(await makeFriend());
  assert.equal((await s.submit(await makeFriend())).status, 429);
  s.clock = Date.parse('2026-12-01T00:00:00Z');
  assert.equal((await s.submit(await makeFriend())).status, 201);
});

test('clients are told apart by CF-Connecting-IP only (X-Forwarded-For is ignored)', async () => {
  const s = setup();
  for (let i = 0; i < 3; i++) await s.submit(await makeFriend(), {}, { headers: { 'x-forwarded-for': `client-${i}` } });
  const r = await s.submit(await makeFriend(), {}, { headers: { 'x-forwarded-for': 'client-99' } });
  assert.equal(r.status, 429);
});

test('clientKey: IPv4 as is, IPv6 by its /64, IPv4-mapped IPv6 as IPv4', () => {
  const cases = [
    ['127.0.0.1', '127.0.0.1'],
    [' 127.0.0.1 ', '127.0.0.1'],
    ['2001:db8:1:2::1', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::/64'],
    ['2001:db8:1:2:ffff:ffff:ffff:ffff', '2001:db8:1:2::/64'],
    ['[2001:db8:1:2::9]', '2001:db8:1:2::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['2001:db8::7', '2001:db8:0:0::/64'],
    ['2001:db8::1:2:3:4', '2001:db8:0:0::/64'],
    ['2001:db8:1::', '2001:db8:1:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['::', '0:0:0:0::/64'],
    ['::ffff:127.0.0.1', '127.0.0.1'],
    ['::FFFF:7f00:1', '127.0.0.1'],
    ['0:0:0:0:0:ffff:127.0.0.1', '127.0.0.1'],
    ['64:ff9b::127.0.0.1', '64:ff9b:0:0::/64'], // NAT64 is ordinary IPv6
    ['', ''],
    [null, ''],
    ['not-an-ip', 'not-an-ip'],
    ['2001:db8::1::2', '2001:db8::1::2'], // two '::': used as given
    ['1:2:3:4:5:6:7:8:9', '1:2:3:4:5:6:7:8:9'],
    ['2001:db8:12345::1', '2001:db8:12345::1'],
    // An octet over 255 (built at runtime: the privacy test refuses dotted-quad literals).
    ...(() => { const bad = `::ffff:${[300, 1, 1, 1].join('.')}`; return [[bad, bad]]; })(),
  ];
  for (const [raw, want] of cases) assert.equal(clientKey(raw), want, String(raw));
});

test('rotating IPv6 addresses inside one /64 hits the 10-wrong-code limit', async () => {
  const s = setup();
  const friend = await makeFriend();
  for (let i = 1; i <= 10; i++) {
    const r = await s.submit(friend, { houseCode: `wrong-${i}` }, { ip: `2001:db8:1:2::${i.toString(16)}` });
    assert.equal(r.status, 403, `guess ${i}`);
  }
  for (const ip of ['2001:db8:1:2::ff', '2001:db8:1:2:dead:beef:1:2']) {
    assert.equal((await s.submit(friend, { houseCode: 'again' }, { ip })).status, 429, ip);
    assert.equal((await s.submit(friend, {}, { ip })).status, 429, `${ip} with the right code`);
  }
  assert.equal(s.db.counters.length, 1, 'one counter row for the whole /64');
  assert.equal((await s.submit(friend, {}, { ip: '2001:db8:1:3::1' })).status, 201, 'the next /64 is a different client');
});

test('rotating IPv6 addresses inside one /64 hits the 3-accepted limit', async () => {
  const s = setup();
  for (let i = 1; i <= 3; i++) assert.equal((await s.submit(await makeFriend(), {}, { ip: `2001:db8:a:b::${i}` })).status, 201);
  assert.equal((await s.submit(await makeFriend(), {}, { ip: '2001:db8:a:b:1:2:3:4' })).status, 429);
  assert.equal((await s.submit(await makeFriend(), {}, { ip: '2001:db8:a:c::1' })).status, 201, 'a different /64');
  assert.deepEqual(s.db.counters.map((c) => c.accepted).sort(), [1, 3]);
  assert.equal(s.db.counters.find((c) => c.accepted === 3).hmac, await hmacHex(SALT, '2001:db8:a:b::/64'));
});

test('IPv4-mapped IPv6 shares the IPv4 address\'s counter', async () => {
  const s = setup();
  await s.submit(await makeFriend(), {}, { ip: '127.0.0.1' });
  await s.submit(await makeFriend(), {}, { ip: '::ffff:127.0.0.1' });
  await s.submit(await makeFriend(), {}, { ip: '::ffff:7f00:1' });
  assert.equal((await s.submit(await makeFriend(), {}, { ip: '127.0.0.1' })).status, 429);
  assert.deepEqual(s.db.counters, [{ hmac: await hmacHex(SALT, '127.0.0.1'), day: '2026-11-30', accepted: 3, bad_codes: 0 }]);
});

test('at most 50 pending requests in total; a slot frees when one is answered', async () => {
  const s = setup();
  for (let i = 0; i < MAX_PENDING - 1; i++) seedRow(s.db);
  seedRow(s.db, { state: 'approved', answered_at: T0 }); // answered rows don't count
  seedRow(s.db, { state: 'denied', answered_at: T0 });
  const last = await s.submit(await makeFriend(), {}, { ip: 'one' });
  assert.equal(last.status, 201, 'the 50th pending request');
  const over = await s.submit(await makeFriend(), {}, { ip: 'two' });
  assert.equal(over.status, 429);
  assert.deepEqual(over.body, { error: 'limit' });
  assert.equal(s.db.counter(await hmacHex(SALT, 'two'), '2026-11-30'), undefined, 'a refused request is not counted');
  assert.equal((await s.deny(last.body.id)).status, 204);
  assert.equal((await s.submit(await makeFriend(), {}, { ip: 'two' })).status, 201);
});

// ---- status and ack -------------------------------------------------------------------------

test('status of a pending request is just its state', async () => {
  const s = setup();
  const friend = await makeFriend();
  const { body: { id } } = await s.submit(friend);
  const r = await s.status(id, friend.token);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { state: 'pending' });
});

test('unknown id and wrong token get the same 404, byte for byte', async () => {
  const s = setup();
  const friend = await makeFriend();
  const other = await makeFriend();
  const { body: { id } } = await s.submit(friend);
  const cases = [
    await s.status(SOME_ID, friend.token), // unknown id
    await s.status(id, other.token), // wrong token
    await s.status(id, friend.token.slice(0, -1) + (friend.token.endsWith('A') ? 'Q' : 'A')), // one char off
    await s.status(id, friend.tokenHash), // the hash is not the token
    await s.status(id, ''), // not a token
    await s.status(id, friend.token + '='), // padded
    await s.status('x', friend.token), // not an id
    await s.ack(SOME_ID, friend.token),
    await s.ack(id, other.token),
  ];
  const first = cases[0];
  for (const c of cases) {
    assert.equal(c.status, 404);
    assert.equal(c.text, first.text);
    assert.deepEqual([...c.res.headers], [...first.res.headers]);
  }
  assert.equal(first.text, '{"error":"not found"}');
  assert.equal(s.row(id).state, 'pending', 'a wrong-token ack changed nothing');
});

test('status and ack need string id and token', async () => {
  const s = setup();
  for (const path of ['/api/requests/status', '/api/requests/ack']) {
    assert.deepEqual((await s.call(path, { body: { token: 'x' } })).body, { error: 'invalid', field: 'id' });
    assert.deepEqual((await s.call(path, { body: { id: 5, token: 'x' } })).body, { error: 'invalid', field: 'id' });
    assert.deepEqual((await s.call(path, { body: { id: SOME_ID } })).body, { error: 'invalid', field: 'token' });
    assert.deepEqual((await s.call(path, { body: { id: SOME_ID, token: ['x'] } })).body, { error: 'invalid', field: 'token' });
  }
});

test('approved: status returns sealed and access; the dashboard\'s seal opens with the pickup link', async () => {
  const s = setup();
  const friend = await makeFriend();
  const { body: { id } } = await s.submit(friend);
  const secret = { username: 'sam', password: 'abcd-efgh-jkmn-pqrs-tuvw', server: 'https://watch.homebknet.us/watch' };
  const sealed = await seal(friend.pubKey, id, secret);
  assert.equal((await s.approve(id, { sealed, access: 'Movies and Shows \u00b7 up to 2 screens' })).status, 204);
  const r = await s.status(id, friend.token);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { state: 'approved', sealed, access: 'Movies and Shows \u00b7 up to 2 screens' });
  assert.deepEqual(await unseal(friend, id, r.body.sealed), secret);
  assert.ok(!JSON.stringify(s.db.requests).includes(secret.password), 'only ciphertext is stored');
});

test('denied: status returns the note when there is one', async () => {
  const s = setup();
  const a = await makeFriend();
  const b = await makeFriend();
  const ra = await s.submit(a);
  const rb = await s.submit(b);
  await s.deny(ra.body.id, { note: '  Ask me in person first.  ' });
  await s.deny(rb.body.id, {});
  assert.deepEqual((await s.status(ra.body.id, a.token)).body, { state: 'denied', note: 'Ask me in person first.' });
  assert.deepEqual((await s.status(rb.body.id, b.token)).body, { state: 'denied' });
});

test('ack on an approved request clears sealed and marks it picked up', async () => {
  const s = setup();
  const friend = await makeFriend();
  const { body: { id } } = await s.submit(friend);
  await s.approve(id);
  s.clock = T0 + 60_000;
  const r = await s.ack(id, friend.token);
  assert.equal(r.status, 204);
  assert.equal(r.text, '');
  const row = s.row(id);
  assert.equal(row.state, 'picked_up');
  assert.equal(row.sealed, null);
  assert.equal(row.picked_up_at, T0 + 60_000);
  assert.equal(row.access, 'Movies and Shows \u00b7 up to 2 screens');
  assert.deepEqual((await s.status(id, friend.token)).body, { state: 'picked_up' });
  assert.equal((await s.ack(id, friend.token)).status, 204, 'a second ack is harmless');
  assert.equal(s.row(id).picked_up_at, T0 + 60_000);
});

test('ack on a pending or denied request is 204 and changes nothing', async () => {
  const s = setup();
  const a = await makeFriend();
  const b = await makeFriend();
  const ra = await s.submit(a);
  const rb = await s.submit(b);
  await s.deny(rb.body.id, { note: 'no' });
  const before = structuredClone(s.db.requests);
  assert.equal((await s.ack(ra.body.id, a.token)).status, 204);
  assert.equal((await s.ack(rb.body.id, b.token)).status, 204);
  assert.deepEqual(s.db.requests, before);
});

// ---- admin ------------------------------------------------------------------------------------

test('admin routes need the exact bearer token (401 otherwise)', async () => {
  const s = setup();
  const row = seedRow(s.db);
  const bad = [undefined, '', 'Bearer', 'Bearer ', `Bearer ${ADMIN}x`, `Bearer ${ADMIN.slice(0, -1)}`, `Basic ${ADMIN}`,
    ADMIN, `Bearer  ${ADMIN} extra`, `Bearer ${ADMIN.toUpperCase()}`, `Bearer ${HOUSE}`, `Bearer ${SALT}`, 'Bearer undefined'];
  for (const authorization of bad) {
    for (const [method, path] of [['GET', '/api/admin/requests'], ['POST', `/api/admin/requests/${row.id}/approve`], ['POST', `/api/admin/requests/${row.id}/deny`]]) {
      const r = await s.call(path, { method, headers: { authorization }, body: method === 'POST' ? { sealed: fakeSealed(), access: 'x' } : undefined });
      assert.equal(r.status, 401, `${method} ${path} with ${JSON.stringify(authorization)}`);
      assert.deepEqual(r.body, { error: 'unauthorized' });
      assert.equal(r.res.headers.get('www-authenticate'), 'Bearer');
    }
  }
  assert.equal(row.state, 'pending');
  for (const authorization of [`Bearer ${ADMIN}`, `bearer ${ADMIN}`, `Bearer   ${ADMIN}  `]) {
    assert.equal((await s.call('/api/admin/requests', { method: 'GET', headers: { authorization } })).status, 200, authorization);
  }
});

test('the admin token is compared against the trimmed secret', async () => {
  const s = setup({ env: { ADMIN_TOKEN: `  ${ADMIN}\n` } });
  assert.equal((await s.list()).status, 200);
});

test('admin list: every row, newest first, exactly the contract fields', async () => {
  const s = setup();
  const friend = await makeFriend();
  const a = seedRow(s.db, { created_at: T0 - 3 * DAY, state: 'denied', note: 'no', answered_at: T0 - 2 * DAY });
  const b = seedRow(s.db, { created_at: T0 - DAY, state: 'picked_up', access: 'x', answered_at: T0 - DAY + 1000, picked_up_at: T0 - DAY + 5000 });
  s.clock = T0 + 1234;
  const { body: { id } } = await s.submit(friend, { username: 'sam', contact: 'text me' });
  const r = await s.list();
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body), ['requests']);
  assert.deepEqual(r.body.requests.map((x) => x.id), [id, b.id, a.id]);
  assert.deepEqual(r.body.requests[0], {
    id, name: 'Sam', username: 'sam', contact: 'text me', createdAt: '2026-11-30T12:00:01Z', pubKey: friend.pubKey,
    state: 'pending', answeredAt: null, pickedUp: null,
  });
  assert.deepEqual(r.body.requests[1], {
    id: b.id, name: b.name, username: null, contact: null, createdAt: '2026-11-29T12:00:00Z', pubKey: FAKE_EPK,
    state: 'picked_up', answeredAt: '2026-11-29T12:00:01Z', pickedUp: '2026-11-29T12:00:05Z',
  });
  assert.equal(r.body.requests[2].state, 'denied');
  assert.ok(!/token_hash|tokenHash|sealed|note/.test(r.text), 'no token hash, ciphertext or note in the list');
  assert.deepEqual((await setup().list()).body, { requests: [] });
});

test('approve stores sealed + access and answers 204', async () => {
  const s = setup();
  const row = seedRow(s.db);
  s.clock = T0 + 5000;
  const sealed = fakeSealed();
  const r = await s.approve(row.id, { sealed, access: '  All libraries \u00b7 4 screens ' });
  assert.equal(r.status, 204);
  assert.equal(row.state, 'approved');
  assert.equal(row.sealed, JSON.stringify(sealed));
  assert.equal(row.access, 'All libraries \u00b7 4 screens');
  assert.equal(row.answered_at, T0 + 5000);
});

test('approve validates sealed (C1 shape, at most 2 KB) and access', async () => {
  const s = setup();
  const row = seedRow(s.db);
  const b64 = (n, first) => { const b = new Uint8Array(n).fill(9); if (first !== undefined) b[0] = first; return b64urlEncode(b); };
  const badSealed = [
    undefined, null, 'x', 42, [], [fakeSealed()],
    fakeSealed({ v: 2 }), fakeSealed({ v: '1' }), fakeSealed({ extra: 1 }),
    (() => { const x = fakeSealed(); delete x.ct; return x; })(),
    (() => { const x = fakeSealed(); delete x.v; return x; })(),
    fakeSealed({ epk: b64(64, 4) }), fakeSealed({ epk: b64(65, 2) }), fakeSealed({ epk: 42 }),
    fakeSealed({ iv: b64(11) }), fakeSealed({ iv: b64(16) }), fakeSealed({ iv: b64(12) + '=' }),
    fakeSealed({ ct: b64(16) }), fakeSealed({ ct: '' }), fakeSealed({ ct: 'not base64url!' }), fakeSealed({ ct: b64(40).replace(/-/g, '+') + '+' }),
    fakeSealed({ ct: b64(1500) }), // over 2 KB once encoded
  ];
  for (const sealed of badSealed) {
    const body = { sealed, access: 'x' };
    if (sealed === undefined) delete body.sealed;
    const r = await s.approve(row.id, body);
    assert.equal(r.status, 400, JSON.stringify(sealed)?.slice(0, 80));
    assert.deepEqual(r.body, { error: 'invalid', field: 'sealed' });
  }
  assert.ok(cleanSealed(fakeSealed({ ct: b64(1400) })), 'just under 2 KB is fine');
  for (const access of [undefined, null, '', '   ', 42, 'x'.repeat(201), '<b>x</b>', 'line\nbreak', 'bidi\u202e']) {
    const body = { sealed: fakeSealed(), access };
    if (access === undefined) delete body.access;
    const r = await s.approve(row.id, body);
    assert.deepEqual(r.body, { error: 'invalid', field: 'access' }, JSON.stringify(access));
  }
  assert.equal(row.state, 'pending');
});

test('approve and deny: 409 on a request that is not pending, 404 on an unknown one', async () => {
  const s = setup();
  for (const state of ['approved', 'denied', 'picked_up']) {
    const row = seedRow(s.db, { state, answered_at: T0 - 1000, sealed: state === 'approved' ? JSON.stringify(fakeSealed()) : null });
    const before = { ...row };
    for (const r of [await s.approve(row.id), await s.deny(row.id, { note: 'x' })]) {
      assert.equal(r.status, 409, state);
      assert.equal(r.body.error, 'state');
      assert.equal(r.body.state, state);
    }
    assert.deepEqual(row, before, `${state} row unchanged`);
  }
  assert.equal((await s.approve(SOME_ID)).status, 404);
  assert.equal((await s.deny(SOME_ID)).status, 404);
  assert.deepEqual((await s.deny(SOME_ID)).body, { error: 'not found' });
});

test('deny: optional note up to 200 characters, no control characters', async () => {
  const s = setup();
  const rows = [seedRow(s.db), seedRow(s.db), seedRow(s.db)];
  assert.equal((await s.deny(rows[0].id, { note: 'n'.repeat(200) })).status, 204);
  assert.equal(rows[0].note, 'n'.repeat(200));
  assert.equal((await s.deny(rows[1].id, { note: '   ' })).status, 204);
  assert.equal(rows[1].note, null);
  for (const note of ['n'.repeat(201), 'a\nb', 'bell\u0007', 42, ['x']]) {
    const r = await s.deny(rows[2].id, { note });
    assert.deepEqual(r.body, { error: 'invalid', field: 'note' }, JSON.stringify(note));
  }
  assert.equal(rows[2].state, 'pending');
  s.clock = T0 + 77;
  assert.equal((await s.deny(rows[2].id)).status, 204, 'no note at all');
  assert.equal(rows[2].state, 'denied');
  assert.equal(rows[2].answered_at, T0 + 77);
});

test('admin answers need a JSON object body too', async () => {
  const s = setup();
  const row = seedRow(s.db);
  assert.equal((await s.call(`/api/admin/requests/${row.id}/deny`, { raw: '', admin: true })).status, 400);
  assert.equal((await s.call(`/api/admin/requests/${row.id}/approve`, { raw: 'x'.repeat(MAX_BODY_BYTES + 1), admin: true })).status, 413);
  assert.equal(row.state, 'pending');
});

// ---- retention -----------------------------------------------------------------------------------

test('retention: answered > 30 days ago, pending > 30 days old, counters > 2 days old', async () => {
  const s = setup();
  const keep = [
    seedRow(s.db, { created_at: T0 - 30 * DAY }), // pending, exactly 30 days: kept
    seedRow(s.db, { created_at: T0 - 29 * DAY }),
    seedRow(s.db, { created_at: T0 - 60 * DAY, state: 'denied', answered_at: T0 - 30 * DAY }), // answered exactly 30 days ago
    seedRow(s.db, { created_at: T0 - 40 * DAY, state: 'picked_up', answered_at: T0 - 10 * DAY, picked_up_at: T0 - 9 * DAY }),
    seedRow(s.db, { created_at: T0 - 40 * DAY, state: 'approved', answered_at: T0 - DAY, sealed: '{}' }),
  ];
  const drop = [
    seedRow(s.db, { created_at: T0 - 30 * DAY - 1 }),
    seedRow(s.db, { created_at: T0 - 90 * DAY }),
    seedRow(s.db, { state: 'denied', answered_at: T0 - 30 * DAY - 1 }),
    seedRow(s.db, { state: 'approved', answered_at: T0 - 31 * DAY, sealed: '{}' }), // never picked up
    seedRow(s.db, { state: 'picked_up', answered_at: T0 - 45 * DAY, picked_up_at: T0 - 44 * DAY }),
  ];
  for (const day of ['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30']) s.db.counters.push({ hmac: 'h', day, accepted: 1, bad_codes: 0 });
  const counts = await runRetention(s.env, s.deps);
  assert.deepEqual(counts, { answered: 3, pending: 2, counters: 1 });
  assert.deepEqual(s.db.requests.map((r) => r.id).sort(), keep.map((r) => r.id).sort());
  assert.ok(drop.every((r) => !s.row(r.id)));
  assert.deepEqual(s.db.counters.map((c) => c.day), ['2026-11-28', '2026-11-29', '2026-11-30']);
});

test('retention runs as one batch and does not need the secrets', async () => {
  const s = setup();
  for (const k of SECRETS) delete s.env[k];
  seedRow(s.db, { created_at: T0 - 31 * DAY });
  await runRetention(s.env, s.deps);
  assert.equal(s.db.requests.length, 0);
  assert.deepEqual(s.db.log.map((l) => l.name), ['deleteAnswered', 'deleteStalePending', 'deleteOldCounters']);
});

test('retention without a DB binding does nothing and does not throw', async () => {
  assert.equal(await runRetention({}, { now: () => T0 }), null);
  assert.equal(await runRetention(undefined, { now: () => T0 }), null);
});

// ---- logs ------------------------------------------------------------------------------------------

test('logs never contain names, contacts, usernames, tokens, keys, codes, secrets or addresses', async () => {
  const lines = [];
  const saved = {};
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    saved[level] = console[level];
    console[level] = (...args) => lines.push(args.map(String).join(' '));
  }
  const friend = await makeFriend();
  const name = 'Zebulon Quixote';
  const contact = 'zq-contact-handle';
  try {
    const s = setup();
    const { body: { id } } = await s.submit(friend, { name, username: 'zebq', contact });
    await s.submit(friend, { houseCode: 'not-the-code' }, { ip: IP2 });
    await s.submit(friend, { name: '<bad>' });
    await s.status(id, friend.token);
    const sealed = fakeSealed();
    await s.approve(id, { sealed, access: 'Everything' });
    await s.status(id, friend.token);
    await s.ack(id, friend.token);
    await s.list();
    const r2 = await s.submit(await makeFriend(), { name: 'Other' });
    await s.deny(r2.body.id, { note: 'secret-note-text' });
    s.db.failOn = 'getTicket';
    await s.status(id, friend.token);
    await runRetention(s.env, { now: () => T0 + 100 * DAY });
    const broken = setup({ env: { HOUSE_CODE: '' } });
    await broken.submit(friend);
  } finally {
    Object.assign(console, saved);
  }
  assert.ok(lines.length >= 5, 'the flow did log something');
  const text = lines.join('\n');
  for (const secret of [name, 'Zebulon', contact, 'zebq', friend.token, friend.tokenHash, friend.pubKey, IP, IP2,
    HOUSE, 'not-the-code', ADMIN, SALT, 'secret-note-text', FAKE_EPK, await hmacHex(SALT, IP)]) {
    assert.ok(!text.includes(secret), `log contains ${secret.slice(0, 12)}...`);
  }
});
