/*
 * The account-request API under https://homebknet.us/api/* (contract: C2 in the site plan).
 *
 * Public (the site's /request and /ticket pages, same origin):
 *   POST /api/requests          {name, username?, contact?, houseCode, tokenHash, pubKey, agree:true}
 *                               201 {"id"} | 400 {"error":"invalid","field"} | 403 {"error":"code"}
 *                               | 429 {"error":"limit"}
 *   POST /api/requests/status   {id, token} -> 200 {state, note?, sealed?, access?} | 404
 *   POST /api/requests/ack      {id, token} -> 204 | 404
 * Admin (the mediaserver dashboard, Authorization: Bearer <ADMIN_TOKEN>):
 *   GET  /api/admin/requests                 -> 200 {"requests":[...]}
 *   POST /api/admin/requests/:id/approve     {sealed, access} -> 204 | 404 | 409
 *   POST /api/admin/requests/:id/deny        {note?}          -> 204 | 404 | 409
 *
 * Storage is D1 (env.DB, statements in sql.js). Secrets HOUSE_CODE, ADMIN_TOKEN and IP_SALT come
 * from env; if one is missing the API answers 503 and never runs open. The client IP is used only
 * as an HMAC-SHA-256 under IP_SALT. Logs never carry names, contacts, tokens, keys or addresses.
 */
import { RESPONSE_HEADERS } from './handler.js';
import { SQL } from './sql.js';

export const API_PREFIX = '/api/';
export const SITE_ORIGIN = 'https://homebknet.us';
export const MAX_BODY_BYTES = 4096;
export const MAX_SEALED_BYTES = 2048;
export const MAX_ACCEPTED_PER_DAY = 3;
export const MAX_BAD_CODES_PER_DAY = 10;
export const MAX_PENDING = 50;
export const MAX_NAME_CHARS = 60;
export const MAX_CONTACT_CHARS = 100;
export const MAX_NOTE_CHARS = 200;
export const MAX_ACCESS_CHARS = 200;
export const RETENTION_DAYS = 30;
export const COUNTER_KEEP_DAYS = 2;
export const SECRETS = Object.freeze(['HOUSE_CODE', 'ADMIN_TOKEN', 'IP_SALT']);
export const STATES = Object.freeze(['pending', 'approved', 'denied', 'picked_up']);

const DAY_MS = 24 * 60 * 60 * 1000;
const USERNAME_RE = /^[a-z0-9._-]{2,32}$/;
const TOKEN_HASH_RE = /^[0-9a-f]{64}$/;
const B64URL_RE = /^[A-Za-z0-9_-]*$/;
const ID_BYTES = 16;
const TOKEN_BYTES = 32;
const PUBKEY_BYTES = 65;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

// ---- responses ------------------------------------------------------------------------

const send = (status, body, extra = {}) => {
  const headers = { ...RESPONSE_HEADERS, ...extra };
  if (body === null) delete headers['content-type'];
  return new Response(body === null ? null : JSON.stringify(body), { status, headers });
};
const noContent = () => send(204, null);
const notFound = () => send(404, { error: 'not found' });
const invalid = (field) => send(400, { error: 'invalid', field });
const methodNotAllowed = (allow) => send(405, { error: 'method not allowed' }, { allow });

// ---- text rules -------------------------------------------------------------------------

// A character class from code points, written as numbers so this file stays plain ASCII.
const hex = (cp) => '\\u' + cp.toString(16).padStart(4, '0');
const charClass = (ranges) => new RegExp('[' + ranges.map(([a, b]) => hex(a) + (b ? '-' + hex(b) : '')).join('') + ']', 'u');

// Control characters (all of C0, DEL and C1, tab and line breaks included) plus the bidi and
// invisible characters that make a name read differently from what it is.
export const TEXT_FORBIDDEN = charClass([
  [0x0000, 0x001f], [0x007f, 0x009f], // C0, DEL, C1
  [0x00ad], [0x034f], [0x061c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180e],
  // Zero-width space, LRM/RLM, line/para separators, bidi embeddings and overrides, word joiner,
  // invisible operators, bidi isolates. ZWNJ and ZWJ (0x200c, 0x200d) are allowed: real names and
  // emoji sequences need them.
  [0x200b], [0x200e, 0x200f], [0x2028, 0x202e], [0x2060, 0x2069],
  [0x3164], [0xfeff], [0xffa0], [0xfff9, 0xfffb],
]);

const chars = (s) => Array.from(s).length;

// Optional free text: absent, null or blank is null; otherwise trimmed, length-capped, no
// forbidden characters, and (when noAngles) no < or >. Returns { ok, value }.
function cleanText(raw, { max, required = false, noAngles = false }) {
  if (raw === undefined || raw === null) return required ? { ok: false } : { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false };
  const value = raw.trim();
  if (!value) return required ? { ok: false } : { ok: true, value: null };
  if (chars(value) > max || TEXT_FORBIDDEN.test(value)) return { ok: false };
  if (noAngles && /[<>]/.test(value)) return { ok: false };
  return { ok: true, value };
}

// ---- bytes and crypto ---------------------------------------------------------------------

export function b64urlEncode(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Strict base64url without padding; null for anything else (including non-canonical tails).
export function b64urlDecode(s) {
  if (typeof s !== 'string' || !B64URL_RE.test(s) || s.length % 4 === 1) return null;
  let bin;
  try {
    bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  } catch {
    return null;
  }
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return b64urlEncode(bytes) === s ? bytes : null;
}

const utf8 = (s) => new TextEncoder().encode(s);
const toHex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

// Constant-time equality for secrets of any length: both sides are hashed to 32 bytes first, so
// neither the length nor the first differing byte shows in the timing.
export async function secretsEqual(a, b) {
  const [x, y] = await Promise.all([sha256(utf8(String(a))), sha256(utf8(String(b)))]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey('raw', utf8(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, utf8(message)));
}

// A raw uncompressed P-256 public key that WebCrypto accepts as a curve point.
async function isP256PublicKey(bytes) {
  if (!bytes || bytes.length !== PUBKEY_BYTES || bytes[0] !== 0x04) return false;
  try {
    await crypto.subtle.importKey('raw', bytes, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
    return true;
  } catch {
    return false;
  }
}

// The client a limit applies to. IPv4 as is. IPv6 by its /64: one connection usually holds a whole
// /64 and can rotate through it freely, so counting single IPv6 addresses would make the limits
// meaningless. IPv4-mapped IPv6 (::ffff:a.b.c.d) counts as the IPv4 address. Anything unparseable
// is used as given (it still gets its own counter, and it's only ever HMACed).
export function clientKey(raw) {
  const ip = String(raw || '').trim().toLowerCase().replace(/%.*$/, '');
  if (!ip.includes(':')) return ip;
  let text = ip.replace(/^\[|\]$/g, '');
  // A trailing dotted IPv4 part becomes two hex groups.
  const v4 = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (v4) {
    const o = v4.slice(2).map(Number);
    if (o.some((n) => n > 255)) return ip;
    text = v4[1] + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = text.split('::');
  if (halves.length > 2) return ip;
  const part = (h) => (h === '' ? [] : h.split(':'));
  const head = part(halves[0]);
  const tail = halves.length === 2 ? part(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return ip;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip;
  const n = groups.map((g) => parseInt(g, 16));
  if (n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) {
    return [n[6] >> 8, n[6] & 255, n[7] >> 8, n[7] & 255].join('.');
  }
  return n.slice(0, 4).map((x) => x.toString(16)).join(':') + '::/64';
}

const newId = () => b64urlEncode(crypto.getRandomValues(new Uint8Array(ID_BYTES)));
const isId = (s) => typeof s === 'string' && s.length === 22 && b64urlDecode(s)?.length === ID_BYTES;

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const isoOrNull = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z') : null);

// ---- request plumbing ------------------------------------------------------------------------

function secretsMissing(env) {
  if (!env || !env.DB || typeof env.DB.prepare !== 'function') return true;
  return SECRETS.some((k) => typeof env[k] !== 'string' || env[k].trim() === '');
}

const isJsonType = (value) => (value || '').split(';')[0].trim().toLowerCase() === 'application/json';

// Reads at most MAX_BODY_BYTES. The declared length is checked before anything is read, and the
// stream is cut off as soon as it goes over, so a lying or missing Content-Length can't push a
// large body through. Returns the bytes, or null when the body is too large.
async function readCapped(request) {
  const declared = request.headers.get('content-length');
  if (declared !== null && !(/^\d+$/.test(declared) && Number(declared) <= MAX_BODY_BYTES)) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.byteLength; }
  return out;
}

// The JSON body of a POST, or a ready error response.
async function readJson(request) {
  if (!isJsonType(request.headers.get('content-type'))) return { error: send(415, { error: 'content type' }) };
  const bytes = await readCapped(request);
  if (bytes === null) return { error: send(413, { error: 'too large' }) };
  let body;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return { error: invalid('body') };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: invalid('body') };
  return { body };
}

// Public POSTs are same-origin only. Browsers always send Origin on a cross-site POST; a request
// without one (curl, a server) is not a browser being tricked, so it is let through.
const badOrigin = (request) => {
  const origin = request.headers.get('origin');
  return origin !== null && origin !== SITE_ORIGIN;
};

async function isAdmin(request, env) {
  const m = /^Bearer[ ]+(\S+)[ ]*$/i.exec(request.headers.get('authorization') || '');
  // Always compare, even with nothing to compare, so a missing header costs the same time.
  const ok = await secretsEqual(m ? m[1] : '', env.ADMIN_TOKEN.trim());
  return Boolean(m) && ok;
}

// ---- public endpoints ---------------------------------------------------------------------------

export async function validateNewRequest(body) {
  const name = cleanText(body.name, { max: MAX_NAME_CHARS, required: true, noAngles: true });
  if (!name.ok) return { field: 'name' };

  let username = null;
  if (body.username !== undefined && body.username !== null) {
    if (typeof body.username !== 'string') return { field: 'username' };
    const u = body.username.trim().toLowerCase();
    if (u && !USERNAME_RE.test(u)) return { field: 'username' };
    username = u || null;
  }

  const contact = cleanText(body.contact, { max: MAX_CONTACT_CHARS });
  if (!contact.ok) return { field: 'contact' };

  if (typeof body.houseCode !== 'string' || body.houseCode.trim() === '') return { field: 'houseCode' };
  if (typeof body.tokenHash !== 'string' || !TOKEN_HASH_RE.test(body.tokenHash)) return { field: 'tokenHash' };
  if (!(await isP256PublicKey(b64urlDecode(body.pubKey)))) return { field: 'pubKey' };
  if (body.agree !== true) return { field: 'agree' };

  return {
    value: {
      name: name.value, username, contact: contact.value,
      houseCode: body.houseCode, tokenHash: body.tokenHash, pubKey: body.pubKey,
    },
  };
}

async function createRequest(request, env, deps) {
  const { body, error } = await readJson(request);
  if (error) return error;
  const { field, value } = await validateNewRequest(body);
  if (field) return invalid(field);

  const now = deps.now();
  const day = utcDay(now);
  const ip = clientKey(request.headers.get('cf-connecting-ip'));
  const hmac = await hmacHex(env.IP_SALT, ip);
  const db = env.DB;
  const limit = () => send(429, { error: 'limit' });

  // A client that used up its wrong guesses gets no answer about the code at all, right or wrong.
  const counter = await db.prepare(SQL.getCounter).bind(hmac, day).first();
  if (counter && counter.bad_codes >= MAX_BAD_CODES_PER_DAY) return limit();

  const given = value.houseCode.trim().toLowerCase();
  const expected = env.HOUSE_CODE.trim().toLowerCase();
  if (!(await secretsEqual(given, expected))) {
    // Counted only while under the limit, so a burst of guesses can't get more than the limit
    // of "wrong" answers back: past it, every answer is 429.
    const counted = await db.prepare(SQL.addBadCode).bind(hmac, day, MAX_BAD_CODES_PER_DAY).first();
    return counted ? send(403, { error: 'code' }) : limit();
  }

  const id = newId();
  const [stored] = await db.batch([
    db.prepare(SQL.insertRequest).bind(
      id, value.name, value.username, value.contact, value.tokenHash, value.pubKey, now,
      MAX_PENDING, hmac, day, MAX_ACCEPTED_PER_DAY, MAX_BAD_CODES_PER_DAY),
    db.prepare(SQL.countAccepted).bind(hmac, day, id),
  ]);
  if (!stored || !stored.meta || stored.meta.changes !== 1) return limit();
  console.log('api: request stored');
  return send(201, { id });
}

// The row behind a pickup link, or null. Unknown id and wrong token take the same path and give
// the same answer; the hash compare runs either way.
async function findTicket(body, env) {
  if (typeof body.id !== 'string') return { error: invalid('id') };
  if (typeof body.token !== 'string') return { error: invalid('token') };
  const token = b64urlDecode(body.token);
  const wellFormed = isId(body.id) && token !== null && token.length === TOKEN_BYTES;
  const row = wellFormed ? await env.DB.prepare(SQL.getTicket).bind(body.id).first() : null;
  const given = token ? toHex(await sha256(token)) : '';
  const match = await secretsEqual(given, row ? row.token_hash : '0'.repeat(64));
  return { row: row && match && wellFormed ? row : null };
}

async function ticketStatus(request, env) {
  const { body, error } = await readJson(request);
  if (error) return error;
  const found = await findTicket(body, env);
  if (found.error) return found.error;
  const { row } = found;
  if (!row || !STATES.includes(row.state)) return notFound();
  const out = { state: row.state };
  if (row.state === 'denied' && row.note) out.note = row.note;
  if (row.state === 'approved') {
    if (row.sealed) out.sealed = JSON.parse(row.sealed);
    if (row.access) out.access = row.access;
  }
  return send(200, out);
}

async function ticketAck(request, env, deps) {
  const { body, error } = await readJson(request);
  if (error) return error;
  const found = await findTicket(body, env);
  if (found.error) return found.error;
  if (!found.row) return notFound();
  if (found.row.state === 'approved') {
    await env.DB.prepare(SQL.ackPickup).bind(body.id, deps.now()).run();
    console.log('api: password picked up');
  }
  return noContent();
}

// ---- admin endpoints -------------------------------------------------------------------------------

async function listRequests(env) {
  const { results } = await env.DB.prepare(SQL.listRequests).all();
  return send(200, {
    requests: (results || []).map((r) => ({
      id: r.id,
      name: r.name,
      username: r.username ?? null,
      contact: r.contact ?? null,
      createdAt: isoOrNull(r.created_at),
      pubKey: r.pub_key,
      state: r.state,
      answeredAt: isoOrNull(r.answered_at),
      pickedUp: isoOrNull(r.picked_up_at),
    })),
  });
}

// sealed = {"v":1,"epk","iv","ct"} (C1): exactly those keys, base64url strings of the right
// sizes, at most MAX_SEALED_BYTES as JSON. Returns the JSON to store, or null.
export function cleanSealed(sealed) {
  if (!sealed || typeof sealed !== 'object' || Array.isArray(sealed)) return null;
  const keys = Object.keys(sealed).sort();
  if (keys.join(',') !== 'ct,epk,iv,v' || sealed.v !== 1) return null;
  const epk = b64urlDecode(sealed.epk);
  const iv = b64urlDecode(sealed.iv);
  const ct = b64urlDecode(sealed.ct);
  if (!epk || epk.length !== PUBKEY_BYTES || epk[0] !== 0x04) return null;
  if (!iv || iv.length !== IV_BYTES) return null;
  if (!ct || ct.length <= GCM_TAG_BYTES) return null;
  const text = JSON.stringify({ v: 1, epk: sealed.epk, iv: sealed.iv, ct: sealed.ct });
  return utf8(text).length <= MAX_SEALED_BYTES ? text : null;
}

// approve/deny change a row only while it is pending. When nothing changed, tell 404 from 409.
async function answer(env, id, stmt) {
  const res = await stmt.run();
  if (res && res.meta && res.meta.changes === 1) return noContent();
  const row = await env.DB.prepare(SQL.getState).bind(id).first();
  return row ? send(409, { error: 'state', state: row.state }) : notFound();
}

async function approve(request, env, deps, id) {
  const { body, error } = await readJson(request);
  if (error) return error;
  const sealed = cleanSealed(body.sealed);
  if (!sealed) return invalid('sealed');
  const access = cleanText(body.access, { max: MAX_ACCESS_CHARS, required: true, noAngles: true });
  if (!access.ok) return invalid('access');
  const res = await answer(env, id, env.DB.prepare(SQL.approve).bind(id, sealed, access.value, deps.now()));
  if (res.status === 204) console.log('api: request approved');
  return res;
}

async function deny(request, env, deps, id) {
  const { body, error } = await readJson(request);
  if (error) return error;
  const note = cleanText(body.note, { max: MAX_NOTE_CHARS });
  if (!note.ok) return invalid('note');
  const res = await answer(env, id, env.DB.prepare(SQL.deny).bind(id, note.value, deps.now()));
  if (res.status === 204) console.log('api: request denied');
  return res;
}

// ---- routing --------------------------------------------------------------------------------------

export const isApiPath = (pathname) => pathname.startsWith(API_PREFIX);

const PUBLIC_ROUTES = Object.freeze({
  '/api/requests': createRequest,
  '/api/requests/status': ticketStatus,
  '/api/requests/ack': ticketAck,
});
const ADMIN_ANSWER_RE = /^\/api\/admin\/requests\/([^/]+)\/(approve|deny)$/;

export async function handleApi(request, env, deps) {
  try {
    if (secretsMissing(env)) {
      console.error('api: not configured (a secret or the DB binding is missing); answering 503');
      return send(503, { error: 'unavailable' });
    }
    const { pathname } = new URL(request.url);
    const method = String(request.method).toUpperCase();

    const publicRoute = Object.hasOwn(PUBLIC_ROUTES, pathname) ? PUBLIC_ROUTES[pathname] : null;
    if (publicRoute) {
      if (method !== 'POST') return methodNotAllowed('POST');
      if (badOrigin(request)) return send(403, { error: 'origin' });
      return await publicRoute(request, env, deps);
    }

    if (pathname === '/api/admin/requests') {
      if (method !== 'GET') return methodNotAllowed('GET');
      if (!(await isAdmin(request, env))) return send(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
      return await listRequests(env);
    }

    const m = ADMIN_ANSWER_RE.exec(pathname);
    if (m) {
      if (method !== 'POST') return methodNotAllowed('POST');
      if (!(await isAdmin(request, env))) return send(401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' });
      if (!isId(m[1])) return notFound();
      return await (m[2] === 'approve' ? approve : deny)(request, env, deps, m[1]);
    }

    return notFound();
  } catch (err) {
    // Only the error's type: messages can echo stored values.
    console.error('api: unexpected failure', err && err.name);
    return send(503, { error: 'unavailable' });
  }
}

// ---- retention (daily cron) ------------------------------------------------------------------------

export async function runRetention(env, deps) {
  if (!env || !env.DB || typeof env.DB.prepare !== 'function') {
    console.error('retention: no DB binding; nothing deleted');
    return null;
  }
  const now = deps.now();
  const cutoff = now - RETENTION_DAYS * DAY_MS;
  const oldestDay = utcDay(now - COUNTER_KEEP_DAYS * DAY_MS);
  const db = env.DB;
  const [answered, pending, counters] = await db.batch([
    db.prepare(SQL.deleteAnswered).bind(cutoff),
    db.prepare(SQL.deleteStalePending).bind(cutoff),
    db.prepare(SQL.deleteOldCounters).bind(oldestDay),
  ]);
  const counts = {
    answered: answered?.meta?.changes ?? 0,
    pending: pending?.meta?.changes ?? 0,
    counters: counters?.meta?.changes ?? 0,
  };
  console.log(`retention: deleted ${counts.answered} answered, ${counts.pending} stale pending, ${counts.counters} counter rows`);
  return counts;
}
