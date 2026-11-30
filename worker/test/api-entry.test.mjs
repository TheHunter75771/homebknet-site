// The entry module with the API added: /api/* goes to the API, /status.json is untouched, and the
// cron runs retention.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { statusFrame, REAL_STATUS, fakeSocket, fakeConnect, fakeCache, fakeCtx } from './helpers/fakes.mjs';
import { fakeD1 } from './helpers/fake-d1.mjs';

register('./helpers/sockets-loader.mjs', import.meta.url);

let copies = 0;
const freshWorker = async () => (await import(`../src/index.js?api=${++copies}`)).default;

const DAY = 86_400_000;
const saved = {};
let fetchCalls;
let db;
let env;

beforeEach(() => {
  saved.fetch = globalThis.fetch;
  saved.caches = globalThis.caches;
  fetchCalls = [];
  globalThis.fetch = async (input) => { fetchCalls.push(String(input)); return new Response('Healthy'); };
  globalThis.caches = { default: fakeCache() };
  globalThis.__fakeConnect = fakeConnect(() => fakeSocket({ steps: [statusFrame(REAL_STATUS)] }).socket);
  db = fakeD1();
  env = { NOTICE_TEXT: '', NOTICE_LEVEL: 'info', CACHE_SECONDS: '30', DB: db, HOUSE_CODE: 'code', ADMIN_TOKEN: 'admin-test-token', IP_SALT: 'salt' };
});

afterEach(() => {
  globalThis.fetch = saved.fetch;
  if (saved.caches === undefined) delete globalThis.caches;
  else globalThis.caches = saved.caches;
  delete globalThis.__fakeConnect;
});

test('/api/* is answered by the API and never starts a probe round', async () => {
  const worker = await freshWorker();
  const list = await worker.fetch(new Request('https://homebknet.us/api/admin/requests', { headers: { authorization: 'Bearer admin-test-token' } }), env, fakeCtx());
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { requests: [] });
  const unknown = await worker.fetch(new Request('https://homebknet.us/api/whatever'), env, fakeCtx());
  assert.equal(unknown.status, 404);
  assert.equal(unknown.headers.get('cache-control'), 'no-store');
  assert.equal(fetchCalls.length, 0);
  assert.equal(globalThis.__fakeConnect.calls.length, 0);
});

test('/status.json behaves as before, with or without the API bindings', async () => {
  for (const e of [env, { NOTICE_TEXT: '', NOTICE_LEVEL: 'info', CACHE_SECONDS: '30' }]) {
    const worker = await freshWorker();
    const res = await worker.fetch(new Request('https://homebknet.us/status.json'), e, fakeCtx());
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/json; charset=utf-8');
    const body = await res.json();
    assert.deepEqual(Object.keys(body), ['updated', 'watch', 'games', 'notice']);
    assert.equal(body.watch.state, 'online');
  }
  assert.equal(db.log.length, 0, 'the status path never touches D1');
});

test('paths that only look like /api still go to the status handler (404 as before)', async () => {
  const worker = await freshWorker();
  for (const path of ['/api', '/apix/requests', '/API/requests', '/status.json/api/']) {
    const res = await worker.fetch(new Request(`https://homebknet.us${path}`), env, fakeCtx());
    assert.equal(res.status, 404, path);
    assert.equal(await res.text(), '{"error":"not found"}');
  }
  assert.equal(db.log.length, 0);
});

test('the API without its secrets answers 503 while /status.json keeps working', async () => {
  const worker = await freshWorker();
  const bare = { NOTICE_TEXT: '', NOTICE_LEVEL: 'info', CACHE_SECONDS: '30' };
  const api = await worker.fetch(new Request('https://homebknet.us/api/requests', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }), bare, fakeCtx());
  assert.equal(api.status, 503);
  assert.equal((await worker.fetch(new Request('https://homebknet.us/status.json'), bare, fakeCtx())).status, 200);
});

test('the scheduled handler runs retention', async () => {
  const worker = await freshWorker();
  const now = Date.now();
  db.requests.push(
    { id: 'old', state: 'denied', created_at: now - 40 * DAY, answered_at: now - 31 * DAY },
    { id: 'new', state: 'pending', created_at: now - DAY, answered_at: null },
  );
  db.counters.push({ hmac: 'h', day: '2000-01-01', accepted: 1, bad_codes: 0 });
  await worker.scheduled({ cron: '17 4 * * *', scheduledTime: now }, env, fakeCtx());
  assert.deepEqual(db.requests.map((r) => r.id), ['new']);
  assert.equal(db.counters.length, 0);
});
