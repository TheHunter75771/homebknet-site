#!/usr/bin/env node
// Mutation check: breaks one guard at a time in a temporary copy of this folder and confirms
// the test suite notices. Offline; nothing in this folder is modified.
//   npm run mutate
import { cp, mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { SITE } = await import('./helpers/site.mjs');

const MUTATIONS = [
  { name: 'watch follows redirects', file: 'src/watch.js',
    find: "redirect: 'manual'", replace: "redirect: 'follow'" },
  { name: 'any non-empty 200 body counts as Healthy', file: 'src/watch.js',
    find: "text.trim() === 'Healthy'", replace: "text.trim() !== ''" },
  { name: 'over-long VarInt treated as incomplete', file: 'src/minecraft.js',
    find: "throw new ProtocolError('VarInt is longer than 5 bytes');", replace: 'return null;' },
  { name: 'VarInt 32-bit width check removed', file: 'src/minecraft.js',
    find: 'if (i === MAX_VARINT_BYTES - 1 && byte & 0x70)', replace: 'if (false)' },
  { name: '64 KiB response cap loosened', file: 'src/minecraft.js',
    find: 'len.size + len.value > maxBytes', replace: 'len.size + len.value > maxBytes * 16' },
  { name: 'player counts not validated', file: 'src/minecraft.js',
    find: 'return Number.isInteger(n) && n >= 0 && n <= MAX_PLAYERS ? n : null;', replace: "return typeof n === 'number' ? n : null;" },
  { name: 'closed-before-a-byte reported as unknown, not offline', file: 'src/minecraft.js',
    find: 'if (chunk.done) return received ? UNKNOWN() : OFFLINE();', replace: 'if (chunk.done) return UNKNOWN();' },
  { name: 'method guard loosened (POST allowed)', file: 'src/handler.js',
    find: "if (method !== 'GET' && method !== 'HEAD')", replace: "if (method === 'DELETE')" },
  { name: 'notice length guard loosened', file: 'src/handler.js',
    find: 'if (!problem && Array.from(text).length > MAX_NOTICE_CHARS)', replace: 'if (!problem && text.length > MAX_NOTICE_CHARS * 10)' },
  { name: 'notice control/bidi/invisible check removed', file: 'src/handler.js',
    find: 'if (NOTICE_FORBIDDEN.test(raw)) problem', replace: 'if (false) problem' },
  { name: 'version text not restricted to version characters', file: 'src/minecraft.js',
    find: 'return VERSION_RE.test(text) ? text : null;', replace: 'return text || null;' },
  { name: 'cache freshness check removed', file: 'src/handler.js',
    find: 'return age >= 0 && age <= ttlSeconds * 1000;', replace: 'return true;' },
  { name: 'isolate memory never expires', file: 'src/handler.js',
    find: 'if (iso && iso.snapshot && isFresh(iso.snapshot.at, deps.now(), ttlSeconds)) return iso.snapshot;', replace: 'if (iso && iso.snapshot) return iso.snapshot;' },
  { name: 'stampede guard removed (every request probes)', file: 'src/handler.js',
    find: 'if (iso && iso.round && deps.now() - iso.round.since < roundLimit(deps)) {', replace: 'if (false) {' },
  { name: 'a waiter probes again even with no time left', file: 'src/handler.js',
    find: 'if (waitedMs + roundLimit(deps) > (deps.responseBudgetMs ?? RESPONSE_BUDGET_MS)) return unknownSnapshot(deps.now());', replace: '' },
  { name: 'index.js drops the isolate state', file: 'src/index.js',
    find: '      isolate,\n', replace: '' },
  { name: 'cache TTL floor removed', file: 'src/handler.js',
    find: 'Math.max(MIN_CACHE_SECONDS, n)', replace: 'n' },
  { name: 'last-resort error leaks the stack', file: 'src/handler.js',
    find: `return json(503, '{"error":"unavailable"}');`, replace: 'return json(500, JSON.stringify({ error: String(err && err.stack) }));' },
  { name: 'probe target taken from the request (SSRF)', file: 'src/handler.js',
    find: 'const snap = await getSnapshot(deps, ctx, cacheSeconds(env));',
    replace: "const h = url.searchParams.get('host'); if (h) deps = { ...deps, connect: (a, o) => deps.connect({ ...a, hostname: h }, o) };\n    const snap = await getSnapshot(deps, ctx, cacheSeconds(env));" },
  { name: 'wrangler unpinned (^ range)', file: 'package.json',
    find: '"wrangler": "4.171.1"', replace: '"wrangler": "^4.171.1"' },
  { name: 'undici override dropped', file: 'package.json',
    find: '"undici": "7.30.2"', replace: '"undici-x": "7.30.2"' },
  { name: 'undici override older than what wrangler ships', file: 'package-lock.json',
    find: '"undici": "7.30.2",\n        "workerd"', replace: '"undici": "7.31.0",\n        "workerd"' },
  { name: 'undici tripwire back to exact pins only (ranges ignored)', file: 'test/helpers/semver-min.mjs',
    find: 'export function overrideProblem(override, spec) {',
    replace: 'export function overrideProblem(override, spec) {\n  if (!/^\\d+\\.\\d+\\.\\d+$/.test(String(spec))) return null;' },
  { name: 'undici tripwire comparison removed', file: 'test/helpers/semver-min.mjs',
    find: 'if (compareVersions(want.slice(1).map(Number), min) < 0) {', replace: 'if (false) {' },
  { name: 'unreadable undici spec treated as fine', file: 'test/helpers/semver-min.mjs',
    find: "if (min === null) return `can't read", replace: "if (min === null) return null; if (0) return `can't read" },
  { name: 'wrangler ships a caret range above the override', file: 'package-lock.json',
    find: '"undici": "7.30.2",\n        "workerd"', replace: '"undici": "^7.31.0",\n        "workerd"' },
  { name: 'compatibility_date ahead of the pinned runtime', file: 'wrangler.toml',
    find: 'compatibility_date = "2026-12-03"', replace: 'compatibility_date = "2026-12-04"' },
  { name: 'game list drifts from site/content/games.json', file: 'src/games.js',
    find: "name: 'Minecraft Hardcore'", replace: "name: 'Minecraft'" },
  { name: 'probes run one after the other', file: 'src/handler.js',
    find: '  const [watch, ...games] = await Promise.all([\n    settleProbe(() => probeWatch({ fetch: deps.fetch, timeoutMs }), limit),\n    ...GAMES.map((g) => settleProbe(() => probeGame(g, deps.connect, timeoutMs), limit)),\n  ]);',
    replace: '  const watch = await settleProbe(() => probeWatch({ fetch: deps.fetch, timeoutMs }), limit);\n  const games = [];\n  for (const g of GAMES) games.push(await settleProbe(() => probeGame(g, deps.connect, timeoutMs), limit));' },
  { name: 'a bidi control character slips into the source', file: 'src/games.js',
    find: 'export const PROBE_TYPES', replace: `// ${String.fromCharCode(0x202e)}\nexport const PROBE_TYPES` },
  { name: 'Zomboid gets a TCP probe', file: 'src/games.js',
    find: "address: 'game.homebknet.us:16261', probe: 'none'", replace: "address: 'game.homebknet.us:16261', probe: 'minecraft-java'" },
  // ---- account-request API (src/api.js, src/sql.js) ----
  { name: 'house code compared case-sensitively', file: 'src/api.js',
    find: 'const given = value.houseCode.trim().toLowerCase();', replace: 'const given = value.houseCode.trim();' },
  { name: 'locked-out client still gets its code checked', file: 'src/api.js',
    find: 'if (counter && counter.bad_codes >= MAX_BAD_CODES_PER_DAY) return limit();', replace: '' },
  { name: 'pending cap raised', file: 'src/api.js',
    find: 'MAX_PENDING, hmac, day,', replace: 'MAX_PENDING * 10, hmac, day,' },
  { name: 'per-client accepted limit raised', file: 'src/api.js',
    find: 'MAX_ACCEPTED_PER_DAY, MAX_BAD_CODES_PER_DAY),', replace: 'MAX_ACCEPTED_PER_DAY + 1, MAX_BAD_CODES_PER_DAY),' },
  { name: 'Origin check removed', file: 'src/api.js',
    find: "if (badOrigin(request)) return send(403, { error: 'origin' });", replace: '' },
  { name: 'Content-Type not required', file: 'src/api.js',
    find: "if (!isJsonType(request.headers.get('content-type'))) return", replace: 'if (false) return' },
  { name: 'declared Content-Length not checked first', file: 'src/api.js',
    find: 'if (declared !== null && !(/^\\d+$/.test(declared) && Number(declared) <= MAX_BODY_BYTES)) return null;', replace: '' },
  { name: 'streamed body not capped', file: 'src/api.js',
    find: 'if (total > MAX_BODY_BYTES) {', replace: 'if (false) {' },
  { name: 'wrong pickup token still sees the ticket', file: 'src/api.js',
    find: 'return { row: row && match && wellFormed ? row : null };', replace: 'return { row: row && wellFormed ? row : null };' },
  { name: 'admin token not compared', file: 'src/api.js',
    find: 'return Boolean(m) && ok;', replace: 'return Boolean(m);' },
  { name: 'missing secrets run open', file: 'src/api.js',
    find: "return SECRETS.some((k) => typeof env[k] !== 'string' || env[k].trim() === '');", replace: 'return false;' },
  { name: 'IPv6 counted per address, not per /64', file: 'src/api.js',
    find: "return n.slice(0, 4).map((x) => x.toString(16)).join(':') + '::/64';", replace: 'return ip;' },
  { name: 'IPv6 key keeps the whole address', file: 'src/api.js',
    find: 'const ip = clientKey(request.headers.get(\'cf-connecting-ip\'));', replace: "const ip = request.headers.get('cf-connecting-ip') || '';" },
  { name: 'ZWJ rejected again', file: 'src/api.js',
    find: '[0x200b], [0x200e, 0x200f],', replace: '[0x200b, 0x200f],' },
  { name: 'client IP stored in clear', file: 'src/api.js',
    find: 'const hmac = await hmacHex(env.IP_SALT, ip);', replace: 'const hmac = ip;' },
  { name: 'sealed size cap removed', file: 'src/api.js',
    find: 'return utf8(text).length <= MAX_SEALED_BYTES ? text : null;', replace: 'return text;' },
  { name: 'name allows < and >', file: 'src/api.js',
    find: 'const name = cleanText(body.name, { max: MAX_NAME_CHARS, required: true, noAngles: true });',
    replace: 'const name = cleanText(body.name, { max: MAX_NAME_CHARS, required: true, noAngles: false });' },
  { name: 'pubKey not checked as a P-256 point', file: 'src/api.js',
    find: "await crypto.subtle.importKey('raw', bytes, { name: 'ECDH', namedCurve: 'P-256' }, true, []);\n    return true;", replace: 'return true;' },
  { name: 'retention keeps stale pending rows', file: 'src/api.js',
    find: 'db.prepare(SQL.deleteStalePending).bind(cutoff),', replace: 'db.prepare(SQL.deleteStalePending).bind(0),' },
  { name: 'API failure leaks the error message', file: 'src/api.js',
    find: "    console.error('api: unexpected failure', err && err.name);\n    return send(503, { error: 'unavailable' });",
    replace: '    return send(503, { error: String(err && err.message) });' },
  { name: 'a log line carries the friend\'s name', file: 'src/api.js',
    find: "console.log('api: request stored');", replace: "console.log('api: request stored', value.name);" },
  { name: 'approve SQL ignores the state (no 409)', file: 'src/sql.js',
    find: `"UPDATE requests SET state = 'approved', sealed = ?2, access = ?3, answered_at = ?4 " +\n    "WHERE id = ?1 AND state = 'pending'",`,
    replace: `"UPDATE requests SET state = 'approved', sealed = ?2, access = ?3, answered_at = ?4 " +\n    "WHERE id = ?1",` },
  { name: 'ack SQL keeps the ciphertext', file: 'src/sql.js',
    find: "UPDATE requests SET state = 'picked_up', sealed = NULL, picked_up_at = ?2 ", replace: "UPDATE requests SET state = 'picked_up', picked_up_at = ?2 " },
  { name: 'index.js sends /api/* to the status handler', file: 'src/index.js',
    find: 'if (isApiPath(new URL(request.url).pathname)) return handleApi', replace: 'if (false) return handleApi' },
];

function runSuite(dir) {
  const files = readdirSync(path.join(dir, 'test')).filter((f) => f.endsWith('.test.mjs')).map((f) => path.join('test', f));
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd: dir, encoding: 'utf8', timeout: 180000 });
  const failing = [...(r.stdout || '').matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1]);
  return { ok: r.status === 0, failing };
}

const root = await mkdtemp(path.join(tmpdir(), 'hb-worker-mutate-'));
const copy = path.join(root, 'worker');
const fresh = async () => {
  await rm(copy, { recursive: true, force: true });
  await cp(WORKER, copy, { recursive: true, filter: (src) => !/[\\/](node_modules|\.wrangler)([\\/]|$)/.test(src) });
};

let bad = 0;
try {
  await symlink(SITE, path.join(root, 'site'), 'dir');
  await fresh();
  const base = runSuite(copy);
  if (!base.ok) {
    console.error(`baseline fails before any mutation: ${base.failing.join('; ')}`);
    process.exit(1);
  }
  console.log('baseline: all tests pass\n');
  for (const m of MUTATIONS) {
    await fresh();
    const file = path.join(copy, m.file);
    const src = await readFile(file, 'utf8');
    const hits = src.split(m.find).length - 1;
    if (hits !== 1) {
      bad++;
      console.log(`INVALID   ${m.name} (pattern found ${hits} times in ${m.file})`);
      continue;
    }
    await writeFile(file, src.replace(m.find, m.replace));
    const r = runSuite(copy);
    if (r.ok) bad++;
    const which = r.failing.filter((n) => !/^test\//.test(n)).slice(0, 2).join('; ');
    console.log(`${r.ok ? 'SURVIVED' : 'caught  '}  ${m.name}${r.ok ? '' : ` (${r.failing.length} failing, e.g. ${which})`}`);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
console.log(`\n${MUTATIONS.length - bad} of ${MUTATIONS.length} mutations caught`);
process.exit(bad ? 1 : 0);
