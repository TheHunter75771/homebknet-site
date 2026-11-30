#!/usr/bin/env node
// Local preview server, dev only. Serves a build folder the way Cloudflare Pages does for this site:
// /request -> request.html, /ticket -> ticket.html, and the headers from _headers (so the CSP is
// enforced locally too). With --fake-api it also answers the request API of Contract v1 (C2) from
// memory, and adds helper links to approve or deny a request, sealing the login the way C1 says.
//
//   node tools/serve.mjs preview --port 8788 --fake-api
//
// Fake API only: the house code is "letmein"; the code "limit" answers 429. Open /__fake to see the
// requests and approve or deny them. Nothing here is deployed.

import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { seal } from './test/helpers/seal.mjs';

const args = process.argv.slice(2);
const dir = path.resolve(args.find((a) => !a.startsWith('--') && !/^\d+$/.test(a)) || 'preview');
const port = Number(args[args.indexOf('--port') + 1]) || 8788;
const fake = args.includes('--fake-api');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };

// _headers: an unindented line is a path pattern (with * wildcards), indented "Name: value" lines
// belong to it. Values from several matching rules are joined with ", ", as Pages does.
async function headerRules() {
  const rules = [];
  let cur = null;
  for (const line of (await readFile(path.join(dir, '_headers'), 'utf8').catch(() => '')).split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { cur = { re: new RegExp(`^${line.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`), h: [] }; rules.push(cur); continue; }
    const m = line.trim().match(/^([^:]+):\s*(.*)$/);
    if (cur && m) cur.h.push([m[1], m[2]]);
  }
  return rules;
}
function headersFor(rules, urlPath) {
  const out = {};
  for (const r of rules) if (r.re.test(urlPath)) for (const [k, v] of r.h) out[k] = out[k] ? `${out[k]}, ${v}` : v;
  return out;
}

async function file(p) { try { return (await stat(p)).isFile() ? p : null; } catch { return null; } }
async function resolve(urlPath) {
  const clean = path.normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, '');
  const base = path.join(dir, clean);
  if (!base.startsWith(dir)) return null;
  if (urlPath.endsWith('/')) return file(path.join(base, 'index.html'));
  return (await file(base)) || file(`${base}.html`);
}

// ---- fake request API (C2, public routes) -------------------------------------------
const requests = new Map();
const json = (res, status, body, extra = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra });
  res.end(body === undefined ? '' : JSON.stringify(body));
};
const sha = (b) => createHash('sha256').update(b).digest('hex');
const ctl = /[\u0000-\u001f\u007f-\u009f]/;

async function body(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) { size += c.length; if (size > 4096) return null; chunks.push(c); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

async function api(req, res, url) {
  if (url.pathname.startsWith('/__fake')) return fakeAdmin(res, url);
  if (req.method !== 'POST' || !/^application\/json/.test(req.headers['content-type'] || '')) return json(res, 400, { error: 'invalid' });
  const b = await body(req);
  if (!b || typeof b !== 'object') return json(res, 400, { error: 'invalid' });
  await new Promise((r) => setTimeout(r, 400)); // feel like a network
  if (url.pathname === '/api/requests') {
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name || name.length > 60 || ctl.test(name) || /[<>]/.test(name)) return json(res, 400, { error: 'invalid', field: 'name' });
    if (b.username !== undefined && !/^[a-z0-9._-]{2,32}$/.test(String(b.username).trim().toLowerCase())) return json(res, 400, { error: 'invalid', field: 'username' });
    if (b.contact !== undefined && (String(b.contact).length > 100 || ctl.test(b.contact))) return json(res, 400, { error: 'invalid', field: 'contact' });
    if (b.agree !== true) return json(res, 400, { error: 'invalid', field: 'agree' });
    if (!/^[0-9a-f]{64}$/.test(b.tokenHash || '') || Buffer.from(b.pubKey || '', 'base64url').length !== 65) return json(res, 400, { error: 'invalid', field: 'pubKey' });
    const code = String(b.houseCode || '').trim().toLowerCase();
    if (code === 'limit') return json(res, 429, { error: 'limit' });
    if (code !== 'letmein') return json(res, 403, { error: 'code' });
    const id = randomBytes(16).toString('base64url');
    requests.set(id, { id, name, username: b.username || null, tokenHash: b.tokenHash, pubKey: b.pubKey, state: 'pending' });
    console.log(`fake api: new request ${id} from ${name}`);
    return json(res, 201, { id });
  }
  const r = requests.get(String(b.id || ''));
  const ok = r && typeof b.token === 'string' && sha(Buffer.from(b.token, 'base64url')) === r.tokenHash;
  if (url.pathname === '/api/requests/status') {
    if (!ok) return json(res, 404, { error: 'not_found' });
    const out = { state: r.state };
    if (r.state === 'denied' && r.note) out.note = r.note;
    if (r.state === 'approved') { out.sealed = r.sealed; out.access = r.access; }
    return json(res, 200, out);
  }
  if (url.pathname === '/api/requests/ack') {
    if (!ok) return json(res, 404, { error: 'not_found' });
    if (r.state === 'approved') { delete r.sealed; r.state = 'picked_up'; console.log(`fake api: ${r.id} picked up`); }
    return json(res, 204);
  }
  return json(res, 404, { error: 'not_found' });
}

async function fakeAdmin(res, url) {
  const id = url.searchParams.get('id');
  const r = id && requests.get(id);
  if (url.pathname === '/__fake/approve' && r && r.state === 'pending') {
    r.sealed = await seal(r.pubKey, r.id, { username: r.username || 'friend', password: 'K7QM-2XPA-9RTE-WB4N-H3JC', server: 'https://watch.homebknet.us/watch' });
    r.access = 'Movies and Shows · up to 2 screens';
    r.state = 'approved';
  } else if (url.pathname === '/__fake/deny' && r && r.state === 'pending') {
    r.state = 'denied';
    r.note = url.searchParams.get('note') || '';
  }
  const rows = [...requests.values()].map((q) => `<li>${q.name.replace(/[<>&]/g, '')} · ${q.state}${q.state === 'pending'
    ? ` · <a href="/__fake/approve?id=${q.id}">approve</a> · <a href="/__fake/deny?id=${q.id}&amp;note=Text%20me%20first%20so%20I%20know%20it%E2%80%99s%20you.">deny</a>` : ''}</li>`).join('');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><meta charset="utf-8"><title>fake requests</title><h1>Fake requests (local only)</h1><ul>${rows || '<li>none yet</li>'}</ul>`);
}

const rules = await headerRules();
http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'preview'}`);
    if (fake && (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__fake'))) return await api(req, res, url);
    const p = await resolve(url.pathname);
    if (!p) { res.writeHead(404, headersFor(rules, url.pathname)); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(p)] || 'application/octet-stream', ...headersFor(rules, url.pathname) });
    res.end(await readFile(p));
  } catch (e) {
    res.writeHead(500); res.end('error');
  }
}).listen(port, () => console.log(`serving ${dir} on port ${port}${fake ? ' with the fake request API' : ''}`));
