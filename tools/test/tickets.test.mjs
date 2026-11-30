// Tests for /request and /ticket: the pickup-link format, the crypto of Contract v1 C1 (sealed in
// Node exactly as the home server will, opened by the page's own code), and what each page shows
// for every answer of the request API (C2), using a fake fetch in jsdom.
// Run: cd tools && npm ci && npm test

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, webcrypto } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { seal, b64u } from './helpers/seal.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OWNER = 'Testname';
const PAYLOAD = { username: 'jordan', password: 'K7QM-2XPA-9RTE-WB4N-H3JC', server: 'https://watch.homebknet.us/watch' };
const ID = 'AAECAwQFBgcICQoLDA0ODw';

let work, dist;
const js = {};
const pages = {};

before(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'hb-tickets-'));
  dist = path.join(work, 'dist');
  const env = { ...process.env, OWNER_FIRST_NAME: OWNER, CONTACT_EMAIL: 'hello@example.com', OUT_DIR: dist };
  const res = spawnSync(process.execPath, [path.join(ROOT, 'build.mjs')], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const assets = await readdir(path.join(dist, 'assets'));
  for (const name of ['copy', 'ticket-core', 'request', 'ticket']) {
    js[name] = await readFile(path.join(dist, 'assets', assets.find((f) => new RegExp(`^${name}\\.[0-9a-f]{10}\\.js$`).test(f))), 'utf8');
  }
  for (const name of ['request', 'ticket']) pages[name] = await readFile(path.join(dist, `${name}.html`), 'utf8');
});
after(() => rm(work, { recursive: true, force: true }));

// The core runs in plain Node too: it only needs WebCrypto, TextEncoder, atob and btoa.
function core() {
  const ctx = vm.createContext({ crypto: webcrypto, TextEncoder, TextDecoder, atob, btoa, setTimeout, clearTimeout, Promise, AbortController });
  vm.runInContext(js['ticket-core'], ctx);
  return ctx.HBKTicket;
}

// A request as the page makes it: keys, then the ticket it would hold after a 201.
async function newTicket(T, id = ID) {
  const k = await T.makeRequestKeys();
  return { k, ticket: { id, token: k.token, key: k.key } };
}

// ---- core ---------------------------------------------------------------------------

test('crypto round trip: sealed in Node per C1, opened by the page code', async () => {
  const T = core();
  const { k, ticket } = await newTicket(T);
  // What the server gets: a hex SHA-256 of the raw 32-byte token and a raw 65-byte public key.
  assert.match(k.tokenHash, /^[0-9a-f]{64}$/);
  assert.equal(k.tokenHash, createHash('sha256').update(Buffer.from(k.token, 'base64url')).digest('hex'));
  assert.equal(Buffer.from(k.token, 'base64url').length, 32);
  const pub = Buffer.from(k.pubKey, 'base64url');
  assert.equal(pub.length, 65);
  assert.equal(pub[0], 4, 'uncompressed point');
  assert.ok(!/[=+/]/.test(k.pubKey + k.token), 'base64url without padding');
  // The public key really belongs to the private key in the link.
  assert.equal(Buffer.from(k.key.x, 'base64url').toString('hex'), pub.subarray(1, 33).toString('hex'));
  assert.equal(Buffer.from(k.key.y, 'base64url').toString('hex'), pub.subarray(33).toString('hex'));

  const sealed = await seal(k.pubKey, ticket.id, PAYLOAD);
  assert.equal(Buffer.from(sealed.epk, 'base64url').length, 65);
  assert.equal(Buffer.from(sealed.iv, 'base64url').length, 12);
  assert.deepEqual({ ...await T.openSealed(sealed, ticket.key, ticket.id) }, PAYLOAD);
});

test('unsealing fails with the wrong id, the wrong key, or a changed byte', async () => {
  const T = core();
  const { k, ticket } = await newTicket(T);
  const other = await newTicket(T);
  const sealed = await seal(k.pubKey, ticket.id, PAYLOAD);
  await assert.rejects(T.openSealed(sealed, ticket.key, 'another-id'), 'the request id is bound as additional data');
  await assert.rejects(T.openSealed(sealed, other.ticket.key, ticket.id), 'only the matching private key opens it');
  const ct = Buffer.from(sealed.ct, 'base64url');
  ct[3] ^= 1;
  await assert.rejects(T.openSealed({ ...sealed, ct: b64u(ct) }, ticket.key, ticket.id));
  await assert.rejects(T.openSealed({ ...sealed, v: 2 }, ticket.key, ticket.id));
  await assert.rejects(T.openSealed({ ...sealed, iv: b64u(new Uint8Array(8)) }, ticket.key, ticket.id));
  await assert.rejects(T.openSealed(null, ticket.key, ticket.id));
});

test('the pickup link encodes and decodes exactly as C1 says', async () => {
  const T = core();
  const { ticket } = await newTicket(T);
  const frag = T.encodeFragment(ticket);
  assert.match(frag, /^[A-Za-z0-9_-]+$/, 'base64url, no padding');
  const json = JSON.parse(Buffer.from(frag, 'base64url').toString('utf8'));
  assert.deepEqual(json, { v: 1, i: ticket.id, t: ticket.token, k: { d: ticket.key.d, x: ticket.key.x, y: ticket.key.y } });
  const plain = (o) => JSON.parse(JSON.stringify(o)); // the core runs in its own realm
  assert.deepEqual(plain(T.decodeFragment(frag)), plain({ id: ticket.id, token: ticket.token, key: ticket.key }));
  assert.deepEqual(plain(T.decodeFragment(`#${frag}`)), plain({ id: ticket.id, token: ticket.token, key: ticket.key }));
  assert.equal(T.ticketUrl('https://homebknet.us', ticket), `https://homebknet.us/ticket#${frag}`);
});

test('anything that is not a whole v1 ticket decodes to null', async () => {
  const T = core();
  const { ticket } = await newTicket(T);
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const good = { v: 1, i: ticket.id, t: ticket.token, k: ticket.key };
  const frag = T.encodeFragment(ticket);
  for (const bad of ['', '#', 'not base64!', frag.slice(0, -10), 'eyJ2IjoxfQ', enc({ ...good, v: 2 }), enc({ ...good, i: '' }),
    enc({ ...good, i: 'has space' }), enc({ ...good, t: b64u(new Uint8Array(16)) }), enc({ ...good, k: { d: 'x' } }),
    enc({ ...good, k: null }), enc([1, 2]), 'x'.repeat(3000)]) {
    assert.equal(T.decodeFragment(bad), null, bad.slice(0, 40));
  }
});

test('the form is checked the way the Worker checks it', () => {
  const T = core();
  const ok = { name: '  Jordan ', username: ' Jordan.B ', contact: '', houseCode: ' Code ', agree: true };
  assert.deepEqual({ ...T.checkRequest(ok).body }, { name: 'Jordan', username: 'jordan.b', houseCode: 'Code', agree: true });
  assert.deepEqual({ ...T.checkRequest({ ...ok, username: '', contact: '555 0100' }).body }, { name: 'Jordan', houseCode: 'Code', agree: true, contact: '555 0100' });
  const field = (f) => { const r = T.checkRequest({ ...ok, ...f }); return [r.field, r.error]; };
  assert.deepEqual(field({ name: '   ' }), ['name', 'empty']);
  assert.deepEqual(field({ name: 'x'.repeat(61) }), ['name', 'invalid']);
  assert.deepEqual(field({ name: '<b>Jo</b>' }), ['name', 'invalid']);
  assert.deepEqual(field({ name: 'Jo\u0007' }), ['name', 'invalid']);
  assert.deepEqual(field({ username: 'j' }), ['username', 'invalid']);
  assert.deepEqual(field({ username: 'jo dan' }), ['username', 'invalid']);
  assert.deepEqual(field({ contact: 'x'.repeat(101) }), ['contact', 'invalid']);
  assert.deepEqual(field({ houseCode: ' ' }), ['houseCode', 'empty']);
  assert.deepEqual(field({ agree: false }), ['agree', 'empty']);
});

// ---- pages in jsdom with a fake fetch ------------------------------------------------------

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

// Loads a built page and runs its scripts. `api(path, body)` answers fetches as {status, data},
// or throws for a network failure. Every call is recorded with its parsed body.
async function load(t, name, { api, hash = '', stored = null, storageThrows = false, clipboard = true, onWindow = null } = {}) {
  const dom = new JSDOM(pages[name], { url: `https://homebknet.us/${name}${hash}`, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  t.after(() => w.close());
  Object.defineProperty(w, 'crypto', { value: webcrypto, configurable: true });
  if (!w.TextEncoder) Object.defineProperty(w, 'TextEncoder', { value: TextEncoder });
  if (!w.TextDecoder) Object.defineProperty(w, 'TextDecoder', { value: TextDecoder });
  Object.defineProperty(w, 'isSecureContext', { value: true, configurable: true });
  if (clipboard) Object.defineProperty(w.navigator, 'clipboard', { value: { writeText: async () => {} }, configurable: true });
  if (storageThrows) Object.defineProperty(w, 'localStorage', { get() { throw new Error('blocked'); }, configurable: true });
  else if (stored) w.localStorage.setItem('homebknet-ticket', stored);
  const calls = [];
  const logged = [];
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) w.console[k] = (...a) => logged.push(a.join(' '));
  w.fetch = async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : null;
    calls.push({ url, init, body });
    const r = await api(url, body);
    return { status: r.status, ok: r.status >= 200 && r.status < 300, json: async () => { if (r.data === undefined) throw new Error('no body'); return r.data; } };
  };
  if (onWindow) onWindow(w);
  for (const s of ['copy', 'ticket-core', name]) w.eval(js[s]);
  await tick();
  const d = w.document;
  return { w, d, q: (s) => d.querySelector(s), calls, logged };
}

async function fill(p, values = {}) {
  const v = { name: 'Jordan', username: 'jordan', contact: '', houseCode: 'the-code', agree: true, ...values };
  p.q('#rq-name').value = v.name;
  p.q('#rq-user').value = v.username;
  p.q('#rq-contact').value = v.contact;
  p.q('#rq-code').value = v.houseCode;
  p.q('#rq-ok').checked = v.agree;
  p.q('#rq-form').dispatchEvent(new p.w.Event('submit', { cancelable: true }));
  const outcome = await p.w.HBKRequest.last;
  await tick();
  return outcome;
}
const shown = (el) => !el.hidden && el.textContent.trim();

test('request: without JavaScript the form is off and a note says to text the owner', async () => {
  const d = new JSDOM(pages.request).window.document;
  assert.equal(d.querySelector('#rq-fields').disabled, true);
  assert.match(d.querySelector('noscript').textContent, new RegExp(`needs JavaScript.*text ${OWNER} instead`));
  assert.match(d.body.textContent, /Requests are deleted 30 days after they’re answered/);
  assert.ok(d.body.textContent.includes('No tracking. No cookies.'));
});

test('request: a good submit sends only hashes and the public key, then shows and stores the link', async (t) => {
  let resolveApi;
  const p = await load(t, 'request', { api: () => new Promise((r) => { resolveApi = r; }) });
  assert.equal(p.q('#rq-fields').disabled, false, 'JS turns the form on');
  p.q('#rq-name').value = 'Jordan';
  p.q('#rq-user').value = ' Jordan ';
  p.q('#rq-code').value = 'the-code';
  p.q('#rq-ok').checked = true;
  p.q('#rq-form').dispatchEvent(new p.w.Event('submit', { cancelable: true }));
  for (let i = 0; i < 50 && !resolveApi; i++) await tick(10);
  assert.equal(p.q('#rq-send').disabled, true, 'the button is off while sending');
  assert.equal(p.q('#rq-send').textContent, 'Sending…');
  resolveApi({ status: 201, data: { id: ID } });
  assert.equal(await p.w.HBKRequest.last, 'sent');

  assert.equal(p.calls.length, 1);
  const { url, init, body } = p.calls[0];
  assert.equal(url, '/api/requests');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers['content-type'], 'application/json');
  assert.deepEqual(Object.keys(body).sort(), ['agree', 'houseCode', 'name', 'pubKey', 'tokenHash', 'username']);
  assert.equal(body.username, 'jordan');
  assert.match(body.tokenHash, /^[0-9a-f]{64}$/);

  const link = p.q('#rq-link').textContent;
  assert.ok(link.startsWith('https://homebknet.us/ticket#'));
  const frag = link.split('#')[1];
  const T = core();
  const ticket = T.decodeFragment(frag);
  assert.equal(ticket.id, ID);
  assert.equal(createHash('sha256').update(Buffer.from(ticket.token, 'base64url')).digest('hex'), body.tokenHash);
  // Nothing secret went to the server: not the token, not the private key, not the link.
  const sent = JSON.stringify(p.calls);
  for (const secret of [ticket.token, ticket.key.d, frag]) assert.ok(!sent.includes(secret));
  assert.equal(p.w.localStorage.getItem('homebknet-ticket'), frag);
  assert.equal(p.q('#rq-form').hidden, true);
  assert.equal(p.q('#rq-done').hidden, false);
  assert.equal(p.q('#rq-open').getAttribute('href'), link);
  assert.equal(p.q('#rq-copy').hidden, false, 'copy button for the link');
  assert.deepEqual(p.logged, [], 'nothing logged');

  // And that link really opens a login sealed to the key the server was given.
  const sealed = await seal(body.pubKey, ID, PAYLOAD);
  assert.deepEqual({ ...await T.openSealed(sealed, ticket.key, ID) }, PAYLOAD);
});

test('request: checks fields before sending anything', async (t) => {
  const p = await load(t, 'request', { api: () => ({ status: 201, data: { id: ID } }) });
  assert.equal(await fill(p, { name: '' }), null);
  assert.ok(shown(p.q('#rq-name-err')));
  assert.equal(p.q('#rq-name').getAttribute('aria-invalid'), 'true');
  assert.equal(await fill(p, { agree: false }), null);
  assert.ok(shown(p.q('#rq-ok-err')));
  assert.equal(p.q('#rq-name-err').hidden, true, 'old errors are cleared');
  assert.equal(p.calls.length, 0);
});

const CASES = [
  ['400 names the field', { status: 400, data: { error: 'invalid', field: 'username' } }, 'invalid', '#rq-user-err', /lowercase letters/],
  ['400 without a known field', { status: 400, data: { error: 'invalid', field: 'pubKey' } }, 'invalid', '#rq-err', /wasn’t accepted/],
  ['403 is the house code', { status: 403, data: { error: 'code' } }, 'code', '#rq-code-err', new RegExp(`isn’t right. Check it with ${OWNER}`)],
  ['403 origin is not about the house code', { status: 403, data: { error: 'origin' } }, 'origin', '#rq-err', /didn’t accept a request from this page/],
  ['403 with no body is not blamed on the house code', { status: 403 }, 'origin', '#rq-err', /didn’t accept a request from this page/],
  ['429 says try tomorrow', { status: 429, data: { error: 'limit' } }, 'limit', '#rq-err', /Try again tomorrow/],
  ['500 is our side', { status: 500 }, 'server', '#rq-err', /on our side/],
  ['201 without a usable id', { status: 201, data: { id: 'bad id!' } }, 'server', '#rq-err', /on our side/],
];
for (const [label, answer, outcome, errSel, text] of CASES) {
  test(`request: ${label}`, async (t) => {
    const p = await load(t, 'request', { api: () => answer });
    assert.equal(await fill(p), outcome);
    assert.match(p.q(errSel).textContent, text);
    assert.equal(p.q(errSel).hidden, false);
    assert.equal(p.q('#rq-send').disabled, false, 'the button comes back');
    assert.equal(p.q('#rq-done').hidden, true);
    assert.equal(p.w.localStorage.getItem('homebknet-ticket'), null);
    if (outcome !== 'code') assert.equal(p.q('#rq-code').getAttribute('aria-invalid'), null, 'the house code is not marked wrong');
  });
}

test('request: a network failure says so, and works again after', async (t) => {
  let fail = true;
  const p = await load(t, 'request', { api: () => { if (fail) throw new Error('offline'); return { status: 201, data: { id: ID } }; } });
  assert.equal(await fill(p), 'network');
  assert.match(p.q('#rq-err').textContent, /Couldn’t reach the server/);
  fail = false;
  assert.equal(await fill(p), 'sent');
  assert.equal(p.q('#rq-err').hidden, true);
});

test('request: blocked storage still shows the link', async (t) => {
  const p = await load(t, 'request', { api: () => ({ status: 201, data: { id: ID } }), storageThrows: true });
  assert.equal(await fill(p), 'sent');
  assert.ok(p.q('#rq-link').textContent.includes('/ticket#'));
});

// ---- ticket ------------------------------------------------------------------------

async function ticketPage(t, answers, opts = {}) {
  const T = core();
  const { k, ticket } = await newTicket(T);
  const frag = T.encodeFragment(ticket);
  const status = typeof answers.status === 'function' ? answers.status : () => answers.status;
  const api = async (url, body) => {
    if (url === '/api/requests/status') return status({ k, ticket, body });
    if (url === '/api/requests/ack') return answers.ack || { status: 204 };
    return { status: 404, data: {} };
  };
  const p = await load(t, 'ticket', { api, ...opts, hash: opts.noHash ? '' : `#${frag}`, stored: opts.stored === true ? frag : opts.stored });
  const state = await p.w.HBKTicketPage.last;
  await tick();
  return { ...p, state, k, ticket, frag };
}

test('ticket: approved shows the login, then acknowledges, and never sends the key', async (t) => {
  const p = await ticketPage(t, {
    status: async ({ k, ticket }) => ({ status: 200, data: { state: 'approved', sealed: await seal(k.pubKey, ticket.id, PAYLOAD), access: 'Movies and Shows · up to 2 screens' } }),
  });
  assert.equal(p.state, 'approved');
  assert.equal(p.q('#tk').getAttribute('data-state'), 'approved');
  assert.equal(p.q('#tk-title-text').textContent, 'You’re in');
  assert.equal(p.q('#tk-user').textContent, PAYLOAD.username);
  assert.equal(p.q('#tk-pass').textContent, PAYLOAD.password);
  assert.equal(p.q('#tk-server').textContent, PAYLOAD.server);
  assert.equal(p.q('#tk-creds').hidden, false);
  assert.match(p.q('.once').textContent, /This shows once/);
  assert.equal(p.q('#tk-access').textContent, 'Movies and Shows · up to 2 screens');
  for (const b of p.d.querySelectorAll('#tk-creds [data-copy]')) assert.equal(b.hidden, false);
  assert.deepEqual(p.calls.map((c) => c.url), ['/api/requests/status', '/api/requests/ack']);
  for (const c of p.calls) {
    assert.deepEqual(c.body, { id: p.ticket.id, token: p.ticket.token });
    const sent = JSON.stringify(c);
    for (const secret of [p.ticket.key.d, p.frag]) assert.ok(!sent.includes(secret), 'no key and no link sent');
  }
  assert.equal(p.w.localStorage.getItem('homebknet-ticket'), null, 'the stored copy is gone after pickup');
  assert.deepEqual(p.logged, [], 'nothing logged, so no secret in the console');
});

test('ticket: ack is sent only after the login is on screen', async (t) => {
  let win = null;
  let atAck = null;
  const p = await ticketPage(t, {
    status: async ({ k, ticket }) => ({ status: 200, data: { state: 'approved', sealed: await seal(k.pubKey, ticket.id, PAYLOAD) } }),
    get ack() {
      const d = win.document;
      atAck = { pass: d.querySelector('#tk-pass').textContent, shown: !d.querySelector('#tk-creds').hidden && !d.querySelector('#tk').hidden };
      return { status: 204 };
    },
  }, { onWindow: (w) => { win = w; } });
  assert.equal(p.calls.at(-1).url, '/api/requests/ack');
  assert.deepEqual(atAck, { pass: PAYLOAD.password, shown: true });
  assert.equal(p.q('#tk-access').hidden, true, 'no access line when none was sent');
});

test('ticket: if the ack fails, the stored copy is kept so a reload can still show the login', async (t) => {
  const p = await ticketPage(t, {
    status: async ({ k, ticket }) => ({ status: 200, data: { state: 'approved', sealed: await seal(k.pubKey, ticket.id, PAYLOAD) } }),
    ack: { status: 500 },
  });
  assert.equal(p.state, 'approved');
  assert.equal(p.w.localStorage.getItem('homebknet-ticket'), p.frag);
});

test('ticket: a login that does not unlock is never acknowledged', async (t) => {
  const p = await ticketPage(t, {
    status: async ({ k }) => ({ status: 200, data: { state: 'approved', sealed: await seal(k.pubKey, 'some-other-id', PAYLOAD) } }),
  });
  assert.equal(p.state, 'locked');
  assert.match(p.q('#tk-title-text').textContent, /Couldn’t unlock/);
  assert.equal(p.q('#tk-creds').hidden, true);
  assert.deepEqual(p.calls.map((c) => c.url), ['/api/requests/status']);
  assert.equal(p.q('#tk-retry').hidden, false);
});

const STATES = [
  ['pending', { status: 200, data: { state: 'pending' } }, `Waiting for ${OWNER}`, '#tk-retry'],
  ['denied', { status: 200, data: { state: 'denied', note: 'Text me <b>first</b>.' } }, 'Not this time', '#tk-new'],
  ['picked_up', { status: 200, data: { state: 'picked_up' } }, 'Already picked up', null],
  ['missing', { status: 404, data: { error: 'not_found' } }, 'Ticket not found', '#tk-new'],
  ['busy', { status: 429, data: { error: 'limit' } }, 'Couldn’t check your ticket', '#tk-retry'],
  ['error', { status: 503 }, 'Couldn’t check your ticket', '#tk-retry'],
  ['error', { status: 200, data: { state: 'weird' } }, 'Couldn’t check your ticket', '#tk-retry'],
];
for (const [state, answer, title, button] of STATES) {
  test(`ticket: ${state} (${answer.status}${answer.data && answer.data.state ? ` ${answer.data.state}` : ''})`, async (t) => {
    const p = await ticketPage(t, { status: answer });
    assert.equal(p.state, state);
    assert.equal(p.q('#tk').getAttribute('data-state'), state);
    assert.equal(p.q('#tk-title-text').textContent, title);
    assert.equal(p.q('#tk-creds').hidden, true);
    for (const b of ['#tk-retry', '#tk-new']) assert.equal(p.q(b).hidden, b !== button, b);
    assert.deepEqual(p.calls.map((c) => c.url), ['/api/requests/status'], 'no ack');
  });
}

test('ticket: a denial note from the owner is shown as text', async (t) => {
  const p = await ticketPage(t, { status: { status: 200, data: { state: 'denied', note: 'Text me <b>first</b>.' } } });
  assert.equal(p.q('#tk-text').textContent, `${OWNER} didn’t approve this request. Note from ${OWNER}: “Text me <b>first</b>.”`);
  assert.equal(p.q('#tk-text').children.length, 0);
});

test('ticket: a network failure offers to try again, and trying again works', async (t) => {
  let up = false;
  const p = await ticketPage(t, { status: () => { if (!up) throw new Error('offline'); return { status: 200, data: { state: 'pending' } }; } });
  assert.equal(p.state, 'error');
  up = true;
  p.q('#tk-retry').click();
  assert.equal(await p.w.HBKTicketPage.last, 'pending');
});

test('ticket: without a link it uses this browser’s copy, and with neither it says so', async (t) => {
  const fromStore = await ticketPage(t, { status: { status: 200, data: { state: 'pending' } } }, { noHash: true, stored: true });
  assert.equal(fromStore.state, 'pending');
  assert.deepEqual(fromStore.calls[0].body, { id: fromStore.ticket.id, token: fromStore.ticket.token });

  const none = await ticketPage(t, { status: { status: 200, data: { state: 'pending' } } }, { noHash: true });
  assert.equal(none.state, 'nolink');
  assert.equal(none.q('#tk-title-text').textContent, 'No ticket here');
  assert.equal(none.calls.length, 0);
  assert.equal(none.q('#tk-new').hidden, false);
});

test('ticket: a damaged link is not sent anywhere', async (t) => {
  const p = await load(t, 'ticket', { api: () => ({ status: 200, data: { state: 'pending' } }), hash: '#eyJ2IjoxLCJpIjoi' });
  assert.equal(await p.w.HBKTicketPage.last, 'nolink');
  assert.equal(p.calls.length, 0);
});

test('ticket: opening a link stores it, and blocked storage still works', async (t) => {
  const p = await ticketPage(t, { status: { status: 200, data: { state: 'pending' } } });
  assert.equal(p.w.localStorage.getItem('homebknet-ticket'), p.frag);
  const q = await ticketPage(t, { status: { status: 200, data: { state: 'pending' } } }, { storageThrows: true });
  assert.equal(q.state, 'pending');
});

test('ticket: without JavaScript the page says what to do', () => {
  const d = new JSDOM(pages.ticket).window.document;
  assert.equal(d.querySelector('#tk').hidden, true);
  assert.match(d.querySelector('noscript').textContent, new RegExp(`needs JavaScript.*text ${OWNER}`));
  assert.equal(d.querySelector('meta[name="referrer"]').getAttribute('content'), 'no-referrer');
});

test('ticket: a stale or unknown link never wipes the good ticket this browser keeps', async (t) => {
  const T = core();
  const good = T.encodeFragment((await newTicket(T)).ticket);
  const p = await ticketPage(t, { status: { status: 404, data: { error: 'not_found' } } }, { stored: good });
  assert.equal(p.state, 'missing');
  assert.equal(p.w.localStorage.getItem('homebknet-ticket'), good, 'the saved ticket survives');
  // Nor does a link the server never answered for get saved over it.
  const q = await ticketPage(t, { status: () => { throw new Error('offline'); } }, { stored: good });
  assert.equal(q.state, 'error');
  assert.equal(q.w.localStorage.getItem('homebknet-ticket'), good);
});

test('ticket: a 404 for the stored ticket itself forgets it', async (t) => {
  const p = await ticketPage(t, { status: { status: 404, data: { error: 'not_found' } } }, { noHash: true, stored: true });
  assert.equal(p.state, 'missing');
  assert.equal(p.w.localStorage.getItem('homebknet-ticket'), null);
});

test('ticket: the link is saved only after the server answers 200', async (t) => {
  let answer;
  const T = core();
  const { ticket } = await newTicket(T);
  const frag = T.encodeFragment(ticket);
  const p = await load(t, 'ticket', { api: () => new Promise((r) => { answer = r; }), hash: `#${frag}` });
  for (let i = 0; i < 50 && !answer; i++) await tick(10);
  assert.equal(p.w.localStorage.getItem('homebknet-ticket'), null, 'not saved while waiting');
  answer({ status: 200, data: { state: 'pending' } });
  assert.equal(await p.w.HBKTicketPage.last, 'pending');
  assert.equal(p.w.localStorage.getItem('homebknet-ticket'), frag);
});

test('ticket: a new link in the same tab shows the new ticket, and a late answer for the old one is ignored', async (t) => {
  const T = core();
  const a = await newTicket(T);
  const b = await newTicket(T, 'BBECAwQFBgcICQoLDA0ODw');
  const fa = T.encodeFragment(a.ticket);
  const fb = T.encodeFragment(b.ticket);
  const pending = {};
  const api = async (url, body) => {
    if (url === '/api/requests/ack') return { status: 204 };
    if (body.id === a.ticket.id) return new Promise((r) => { pending.a = r; });
    return { status: 200, data: { state: 'approved', sealed: await seal(b.k.pubKey, b.ticket.id, PAYLOAD) } };
  };
  const p = await load(t, 'ticket', { api, hash: `#${fa}` });
  for (let i = 0; i < 50 && !pending.a; i++) await tick(10);
  const first = p.w.HBKTicketPage.last;
  p.w.location.hash = `#${fb}`;
  for (let i = 0; i < 50 && p.w.HBKTicketPage.last === first; i++) await tick(10);
  assert.equal(await p.w.HBKTicketPage.last, 'approved');
  assert.equal(p.q('#tk-user').textContent, PAYLOAD.username);
  // Now the old link's answer arrives. It must not replace what is on screen.
  pending.a({ status: 200, data: { state: 'denied', note: 'old' } });
  assert.equal(await first, 'stale');
  assert.equal(p.q('#tk').getAttribute('data-state'), 'approved');
  assert.equal(p.q('#tk-pass').textContent, PAYLOAD.password);
});

test('ticket: no ack when a new link opens between showing the login and acknowledging it', async (t) => {
  const T = core();
  const a = await newTicket(T);
  const b = await newTicket(T, 'BBECAwQFBgcICQoLDA0ODw');
  const fa = T.encodeFragment(a.ticket);
  const fb = T.encodeFragment(b.ticket);
  const api = async (url, body) => {
    if (url === '/api/requests/ack') return { status: 204 };
    if (body.id === a.ticket.id) return { status: 200, data: { state: 'approved', sealed: await seal(a.k.pubKey, a.ticket.id, PAYLOAD) } };
    return { status: 200, data: { state: 'pending' } };
  };
  let first = null;
  // The moment A's login is written to the page (a microtask, before the setTimeout(0) that leads to
  // the ack), switch the tab to link B.
  const onWindow = (w) => {
    w.addEventListener('DOMContentLoaded', () => {
      new w.MutationObserver(() => {
        if (first || !w.document.querySelector('#tk-pass').textContent) return;
        first = w.HBKTicketPage.last;
        w.history.replaceState(null, '', `#${fb}`);
        w.dispatchEvent(new w.HashChangeEvent('hashchange'));
      }).observe(w.document.querySelector('#tk-pass'), { childList: true });
    });
  };
  const p = await load(t, 'ticket', { api, hash: `#${fa}`, onWindow });
  for (let i = 0; i < 100 && !first; i++) await tick(10);
  assert.ok(first, 'the switch happened right after the login was shown');
  assert.equal(await first, 'stale');
  assert.equal(await p.w.HBKTicketPage.last, 'pending');
  assert.ok(!p.calls.some((c) => c.url === '/api/requests/ack'), 'A was never acknowledged');
  assert.deepEqual(p.calls.map((c) => c.body.id), [a.ticket.id, b.ticket.id]);
  assert.equal(p.q('#tk-creds').hidden, true, 'A\'s login is no longer on screen');
});
