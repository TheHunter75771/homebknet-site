// Builds the site into a temp folder, then runs status.js in jsdom against each status scenario.
// Also checks the build itself: the privacy guard, the atomic dist/ swap and the sample preview.
// Run: cd tools && npm ci && npm test

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { constants, existsSync, lstatSync, realpathSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, open, readFile, readdir, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const OWNER = 'Testname';
const ENV = { ...process.env, OWNER_FIRST_NAME: OWNER, CONTACT_EMAIL: 'hello@example.com', OUTPOST_URL: '', PORTFOLIO_URL: '' };
delete ENV.OUT_DIR;

let work, out, html, script, copyScript;
let serial = 0;

// Every build in this file writes under one temp folder that is removed at the end, never to ROOT/dist.
const fresh = async (name = 'out') => {
  const dir = path.join(work, `${name}-${++serial}`);
  await mkdir(dir);
  return dir;
};

// Runs build.mjs from `root` (default: this repo). With `dir`, OUT_DIR is set to it.
function build(env, dir, { root = ROOT, args = [] } = {}) {
  const e = { ...env };
  if (dir) e.OUT_DIR = dir;
  return spawnSync(process.execPath, [path.join(root, 'build.mjs'), ...args], { cwd: root, env: e, encoding: 'utf8' });
}

// A throwaway copy of the site, for tests that change content or use the default output folders.
async function siteCopy() {
  const dir = await fresh('site');
  for (const p of ['build.mjs', 'src', 'content', 'fixtures']) await cp(path.join(ROOT, p), path.join(dir, p), { recursive: true });
  return dir;
}
const readGames = async (site) => JSON.parse(await readFile(path.join(site, 'content', 'games.json'), 'utf8'));
const writeGames = (site, games) => writeFile(path.join(site, 'content', 'games.json'), JSON.stringify(games, null, 2));
const leftovers = async (dir) => (await readdir(dir)).filter((f) => /^\.?(dist|preview)/.test(f));

// Every file, folder and symlink under dir, with contents, to prove a folder was left untouched.
async function snapshot(dir) {
  const seen = {};
  const walk = async (d) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      const rel = path.relative(dir, full);
      if (e.isSymbolicLink()) seen[rel] = `-> ${await readlink(full)}`;
      else if (e.isDirectory()) { seen[`${rel}/`] = ''; await walk(full); }
      else seen[rel] = createHash('sha256').update(await readFile(full)).digest('hex');
    }
  };
  await walk(dir);
  return seen;
}
// Looks like a site output (it has an index.html) but is somebody's project.
async function fakeProject(parent, name = 'project') {
  const dir = path.join(parent, name);
  await mkdir(path.join(dir, '.git'), { recursive: true });
  await mkdir(path.join(dir, 'src'));
  await writeFile(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(dir, 'src', 'app.js'), 'console.log("mine");\n');
  await writeFile(path.join(dir, 'index.html'), '<!doctype html><title>mine</title>\n');
  return dir;
}
const PASSING = ENV;
const FAILING = { ...ENV, OUTPOST_URL: 'https://sonarr.example.com' };

before(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'hb-site-'));
  out = path.join(await fresh('main'), 'dist');
  const res = build(ENV, out);
  assert.equal(res.status, 0, res.stderr);
  html = await readFile(path.join(out, 'index.html'), 'utf8');
  const assets = await readdir(path.join(out, 'assets'));
  const js = (name) => readFile(path.join(out, 'assets', assets.find((f) => new RegExp(`^${name}\\.[0-9a-f]{10}\\.js$`).test(f))), 'utf8');
  script = await js('status');
  copyScript = await js('copy');
});
after(() => rm(work, { recursive: true, force: true }));

const fixture = async (name) => {
  const data = JSON.parse(await readFile(path.join(ROOT, 'fixtures', `status.${name}.json`), 'utf8'));
  data.updated = new Date(Date.now() - 3 * 60000).toISOString();
  return data;
};
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

// Loads the homepage, optionally with a fetch result and a clipboard, and runs copy.js and status.js.
// The window is closed by the test's after hook, so a failed assertion can't leave status.js's
// 60-second poll running and keep the process alive.
async function page(t, { status, fetchError = false, httpStatus = 200, clipboard = null, runJs = true } = {}) {
  const dom = new JSDOM(html, { url: 'https://homebknet.us/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  t.after(() => w.close());
  w.fetch = async () => {
    if (fetchError) throw new Error('network down');
    return { ok: httpStatus >= 200 && httpStatus < 300, status: httpStatus, json: async () => status };
  };
  Object.defineProperty(w, 'isSecureContext', { value: true, configurable: true });
  if (clipboard) Object.defineProperty(w.navigator, 'clipboard', { value: clipboard, configurable: true });
  if (runJs) { w.eval(copyScript); w.eval(script); await tick(); }
  const d = w.document;
  const q = (s) => d.querySelector(s);
  // A row or ticket: its state, and the words shown next to the bulb.
  const st = (sel) => {
    const e = q(sel);
    const detail = e.querySelector('[data-detail]');
    return { state: e.getAttribute('data-state'), word: e.querySelector('[data-word]').textContent, ...(detail ? { detail: detail.textContent } : {}) };
  };
  return { dom, w, d, q, st };
}
const WATCH = '.sign-row[data-svc="watch"]';
const row = (id) => `.sign-row[data-game="${id}"]`;
const card = (id) => `article.ticket[data-game="${id}"]`;

test('without JavaScript the page is complete and honest', async (t) => {
  const p = await page(t, { runJs: false });
  assert.deepEqual(p.st(WATCH), { state: 'na', word: 'Status unavailable' });
  assert.deepEqual(p.st(row('mc-hardcore')), { state: 'na', word: 'Status unavailable' });
  assert.deepEqual(p.st(card('mc-hardcore')), { state: 'na', word: 'No status', detail: 'Live status unavailable' });
  // Zomboid has no live check at all, and says so even without JavaScript.
  assert.deepEqual(p.st(row('zomboid')), { state: 'nocheck', word: 'No live check · just try joining' });
  assert.deepEqual(p.st(card('zomboid')), { state: 'nocheck', word: 'No live check', detail: 'Just try joining' });
  // Every bulb has a word next to it.
  for (const b of p.d.querySelectorAll('.bulb')) assert.ok(b.parentElement.querySelector('[data-word]').textContent.trim());
  for (const b of p.d.querySelectorAll('[data-copy]')) assert.equal(b.hidden, true, 'copy buttons need JS');
  assert.equal(p.q('#notice').hidden, true);
  assert.equal(p.q('#now-na').hidden, false);
  // Every link to one of our own hosts is exactly the Watch origin (so not, say,
  // https://watch.homebknet.us.evil.example), and the addresses to type in are exact too.
  const own = [...p.d.querySelectorAll('a[href]')].filter((a) => /homebknet/i.test(a.getAttribute('href')));
  assert.deepEqual(own.map((a) => a.getAttribute('href')), Array(2).fill('https://watch.homebknet.us'));
  assert.deepEqual(own.map((a) => new URL(a.href).host), Array(2).fill('watch.homebknet.us'));
  assert.equal(p.q('.cta-row .btn-gold').getAttribute('href'), 'https://watch.homebknet.us');
  assert.equal(p.q('.steps .step:first-child .step-link').getAttribute('href'), '/request', 'step 1 links to the request page');
  assert.equal(p.q('.addr-watch [data-copy-value]').textContent, 'https://watch.homebknet.us/watch');
  assert.deepEqual([...p.d.querySelectorAll('article.ticket [data-copy-value]')].map((c) => c.textContent),
    ['game.homebknet.us:25565', 'game.homebknet.us:16261']);
  // The official app pages are still linked.
  assert.equal(p.d.querySelectorAll('.platforms a').length, 6);
  assert.ok(html.includes(`ask ${OWNER} to start it`));
  assert.ok(html.includes('No tracking. No cookies.'));
  assert.ok(!/\{\{|<!-- @/.test(html), 'no placeholders left');
  assert.ok(!html.includes('style='), 'no inline styles, the CSP forbids them');
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(html), 'no inline scripts');
  assert.ok(!/\b(he|she|him|her|his|hers)\b/i.test(p.d.body.textContent), 'the owner is named, never he or she');
});

test('optional slots are left out when their URL is unset', () => {
  assert.ok(!html.includes('Outpost Tech'));
  assert.ok(!html.includes('About me'));
});

test('normal night', async (t) => {
  const p = await page(t, { status: await fixture('normal') });
  assert.deepEqual(p.st(WATCH), { state: 'online', word: 'Open now' });
  assert.deepEqual(p.st(row('mc-hardcore')), { state: 'online', word: '2 of 20 playing' });
  assert.deepEqual(p.st(card('mc-hardcore')), { state: 'online', word: 'Online', detail: '2 of 20' });
  // The Worker reports Zomboid offline here; with no live check that is not news, so it stays honest.
  assert.deepEqual(p.st(row('zomboid')), { state: 'nocheck', word: 'No live check · just try joining' });
  assert.deepEqual(p.st(card('zomboid')), { state: 'nocheck', word: 'No live check', detail: 'Just try joining' });
  assert.equal(p.q('#now-updated').textContent, 'Live, updated 3 min ago');
  assert.equal(p.q('#now-na').hidden, true);
  assert.equal(p.q('#hero-down').hidden, true);
  assert.equal(p.q('#sign').getAttribute('data-watch'), 'online');
});

test('an offline game with a live check is asleep, with what to do', async (t) => {
  const s = await fixture('normal');
  s.games[0] = { ...s.games[0], state: 'offline', players: null, maxPlayers: null };
  const p = await page(t, { status: s });
  assert.deepEqual(p.st(row('mc-hardcore')), { state: 'asleep', word: 'Asleep' });
  assert.deepEqual(p.st(card('mc-hardcore')), { state: 'asleep', word: 'Asleep', detail: `Ask ${OWNER} to start it` });
});

test('bad night: Watch offline, games unknown', async (t) => {
  const p = await page(t, { status: await fixture('badnight') });
  assert.deepEqual(p.st(WATCH), { state: 'offline', word: 'Offline' });
  assert.equal(p.q('#hero-down').hidden, false);
  assert.deepEqual(p.st(card('mc-hardcore')), { state: 'unknown', word: 'Unknown', detail: 'Can’t check right now' });
  assert.equal(p.st(row('zomboid')).state, 'nocheck', 'never "Unknown" for Zomboid');
});

test('status unavailable when the fetch fails', async (t) => {
  const p = await page(t, { fetchError: true });
  assert.equal(p.st(WATCH).state, 'na');
  assert.equal(p.st(card('mc-hardcore')).state, 'na');
  assert.equal(p.st(card('zomboid')).state, 'nocheck');
  assert.equal(p.q('#now-updated').textContent, 'Live status couldn’t load');
  assert.equal(p.q('#now-na').hidden, false);
});

test('status unavailable on an HTTP error', async (t) => {
  const p = await page(t, { status: {}, httpStatus: 503 });
  assert.equal(p.st(WATCH).state, 'na');
});

test('maintenance banner shows, then dismisses', async (t) => {
  const p = await page(t, { status: await fixture('maintenance') });
  const n = p.q('#notice');
  assert.equal(n.hidden, false);
  assert.equal(n.getAttribute('data-level'), 'info');
  assert.equal(p.q('#notice-text').textContent, 'Planned maintenance tonight, 11 pm to midnight.');
  assert.deepEqual(p.st(row('mc-hardcore')), { state: 'starting', word: 'Starting' });
  p.q('#notice-x').click();
  assert.equal(n.hidden, true);
});

test('warn notice is marked as a warning', async (t) => {
  const s = await fixture('normal');
  s.notice = { text: 'Streaming is paused while a drive is checked.', level: 'warn' };
  const p = await page(t, { status: s });
  assert.equal(p.q('#notice').getAttribute('data-level'), 'warn');
});

test('markup in the notice is shown as text, never parsed', async (t) => {
  const s = await fixture('normal');
  const text = 'Back soon <img src=x onerror="globalThis.pwned=1"> <b>really</b> & <script>globalThis.pwned=2</script>';
  s.notice = { text, level: 'info' };
  const p = await page(t, { status: s });
  const box = p.q('#notice-text');
  assert.equal(p.q('#notice').hidden, false);
  assert.equal(box.textContent, text);
  assert.equal(box.children.length, 0, 'no elements were created');
  assert.equal(p.d.querySelectorAll('#notice img, #notice b, #notice script').length, 0);
  assert.match(box.innerHTML, /^Back soon &lt;img src=x/);
  assert.equal(p.w.pwned, undefined);
});

test('malformed data degrades to unknown, not a crash', async (t) => {
  const p = await page(t, { status: { updated: 'not a date', watch: 'nope', games: 'nope', notice: 42 } });
  assert.equal(p.st(WATCH).state, 'unknown');
  assert.equal(p.st(card('mc-hardcore')).state, 'unknown');
  assert.equal(p.q('#now-updated').textContent, 'Live');
  assert.equal(p.q('#notice').hidden, true);
});

test('a game missing from the data shows unknown', async (t) => {
  const s = await fixture('normal');
  s.games = s.games.filter((g) => g.id !== 'mc-hardcore');
  const p = await page(t, { status: s });
  assert.equal(p.st(card('mc-hardcore')).state, 'unknown');
  assert.equal(p.st(WATCH).state, 'online');
});

test('copy button appears with a clipboard and confirms', async (t) => {
  const written = [];
  const p = await page(t, { status: await fixture('normal'), clipboard: { writeText: async (text) => { written.push(text); } } });
  const btn = p.q(`${card('mc-hardcore')} [data-copy]`);
  assert.equal(btn.hidden, false);
  btn.click();
  await tick();
  assert.deepEqual(written, ['game.homebknet.us:25565']);
  assert.equal(btn.getAttribute('data-copied'), 'done');
  assert.equal(p.q('#live').textContent, 'Address copied to your clipboard');
});

test('copy falls back to selecting the address', async (t) => {
  const p = await page(t, { status: await fixture('normal'), clipboard: { writeText: async () => { throw new Error('denied'); } } });
  const btn = p.q('.addr-watch [data-copy]');
  btn.click();
  await tick();
  assert.equal(btn.getAttribute('data-copied'), 'selected');
  assert.equal(p.w.getSelection().toString(), 'https://watch.homebknet.us/watch');
});

test('copy buttons stay hidden without a clipboard', async (t) => {
  const p = await page(t, { status: await fixture('normal') });
  for (const b of p.d.querySelectorAll('[data-copy]')) assert.equal(b.hidden, true);
});

test('the build ships all three pages, both fonts and their licences, and no Inter', async () => {
  for (const f of ['index.html', 'request.html', 'ticket.html', 'assets/fonts/big-shoulders-display-2.002-latin-wght.woff2', 'assets/fonts/OFL-big-shoulders.txt',
    'assets/fonts/figtree-2.002-latin-wght.woff2', 'assets/fonts/OFL-figtree.txt']) {
    assert.ok(existsSync(path.join(out, f)), f);
  }
  assert.deepEqual((await readdir(path.join(out, 'assets', 'fonts'))).filter((f) => /inter/i.test(f)), []);
  for (const name of ['request.html', 'ticket.html']) {
    const page = await readFile(path.join(out, name), 'utf8');
    assert.ok(!/\{\{|<!-- @/.test(page), `${name}: no placeholders left`);
    assert.ok(!page.includes('style='), `${name}: no inline styles`);
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(page), `${name}: no inline scripts`);
    assert.ok(page.includes(`data-owner="${OWNER}"`), `${name}: owner from the environment`);
    assert.ok(!/\b(he|she|him|her|his|hers)\b/i.test(page.replace(/<[^>]+>/g, ' ')), `${name}: never he or she`);
  }
});

test('_headers: strict CSP for every page, and no-referrer, no-store on /ticket', async () => {
  const text = await readFile(path.join(out, '_headers'), 'utf8');
  const blocks = {};
  let cur;
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) blocks[cur = line.trim()] = {};
    else { const [k, ...v] = line.trim().split(':'); blocks[cur][k] = v.join(':').trim(); }
  }
  const csp = blocks['/*']['Content-Security-Policy'];
  for (const d of ["script-src 'self'", "style-src 'self'", "connect-src 'self'", "default-src 'none'", "form-action 'none'"]) assert.ok(csp.includes(d), d);
  assert.ok(!/unsafe-inline|unsafe-eval/.test(csp));
  assert.equal(blocks['/*']['Referrer-Policy'], 'no-referrer', 'covers /ticket, which carries the private link');
  assert.equal(blocks['/ticket']['Referrer-Policy'], undefined, 'not repeated, so Pages does not send it twice');
  assert.equal(blocks['/ticket']['Cache-Control'], 'no-store');
  assert.equal(blocks['/request']['Cache-Control'], 'no-store');
});

// ---- build: config, privacy guard, atomic output ------------------------------

test('build refuses to run without the owner name, and writes nothing', async () => {
  const parent = await fresh();
  const res = build({ ...ENV, OWNER_FIRST_NAME: '' }, path.join(parent, 'dist'));
  assert.equal(res.status, 1);
  assert.match(res.stderr, /OWNER_FIRST_NAME/);
  assert.deepEqual(await readdir(parent), [], 'no dist/ and no temp folder');
});

test('build refuses to publish anything on the private list, and leaves no output', async () => {
  const parent = await fresh();
  const res = build({ ...ENV, OUTPOST_URL: 'https://sonarr.example.com' }, path.join(parent, 'dist'));
  assert.equal(res.status, 1);
  assert.match(res.stderr, /must not appear/);
  assert.deepEqual(await readdir(parent), [], 'no dist/ and no temp folder');
});

test('a failed guard removes the previous dist/ too, so a stale build cannot be deployed', async () => {
  const parent = await fresh();
  const dist = path.join(parent, 'dist');
  assert.equal(build(ENV, dist).status, 0);
  assert.ok(existsSync(path.join(dist, 'index.html')));
  const res = build({ ...ENV, OUTPOST_URL: 'https://sonarr4k.example.com' }, dist);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /must not appear/);
  assert.equal(existsSync(dist), false, 'dist/ is gone');
  assert.deepEqual(await readdir(parent), [], 'no temp or old folders left behind');
});

test('a forbidden word planted in content fails the default build and leaves no dist/', async () => {
  const site = await siteCopy();
  assert.equal(build(ENV, null, { root: site }).status, 0);
  assert.ok(existsSync(path.join(site, 'dist', 'index.html')));
  const games = await readGames(site);
  games[0].rules.extra = 'Requests go in radarr_movies.';
  await writeGames(site, games);
  const res = build(ENV, null, { root: site });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /mentions "radarr"/);
  assert.equal(existsSync(path.join(site, 'dist')), false);
  assert.deepEqual(await leftovers(site), []);
});

test('an unexpected error also leaves no dist/ and no temp folder', async () => {
  const site = await siteCopy();
  assert.equal(build(ENV, null, { root: site }).status, 0);
  await rm(path.join(site, 'src', 'og.png'));
  const res = build(ENV, null, { root: site });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /og\.png/);
  assert.equal(existsSync(path.join(site, 'dist')), false);
  assert.deepEqual(await leftovers(site), []);
});

// Starts a build in `site` that pauses right after writing index.html: og.png is replaced by a named
// pipe, which the build waits on until release() opens and closes it (og.png is then copied empty).
async function pausedBuild(site, env, outDir = path.join(site, 'dist')) {
  const fifo = path.join(site, 'src', 'og.png');
  await rm(fifo);
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0, 'mkfifo');
  const child = spawn(process.execPath, [path.join(site, 'build.mjs')], {
    cwd: site, env: { ...env, OUT_DIR: outDir }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (b) => { stderr += b; });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, stderr })));
  let tmpDir = null;
  for (let i = 0; i < 200 && !tmpDir; i++) {
    const parent = path.dirname(outDir);
    const t = (await readdir(parent)).find((f) => f.startsWith(`.${path.basename(outDir)}-build-`));
    if (t && existsSync(path.join(parent, t, 'index.html'))) tmpDir = path.join(parent, t);
    else await new Promise((r) => setTimeout(r, 25));
  }
  const timer = setTimeout(() => child.kill('SIGKILL'), 10000); // never leave a stuck build behind
  const done = async () => { const r = await exited; clearTimeout(timer); return r; };
  // Non-blocking open: it only succeeds once the build is waiting on the pipe, so the test never hangs.
  const release = async () => {
    for (let i = 0; i < 200; i++) {
      try { await (await open(fifo, constants.O_WRONLY | constants.O_NONBLOCK)).close(); return; } catch (e) {
        if (e.code !== 'ENXIO') throw e;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    throw new Error('the build never opened og.png');
  };
  return { child, tmpDir, done, release };
}

test('the new build never touches dist/ until it is done, and SIGTERM cleans up', { timeout: 20000 }, async () => {
  const site = await siteCopy();
  assert.equal(build(ENV, null, { root: site }).status, 0);
  const dist = path.join(site, 'dist');
  const before = await readFile(path.join(dist, 'index.html'), 'utf8');
  const run = await pausedBuild(site, { ...ENV, PORTFOLIO_URL: 'https://example.com/new-build' });
  try {
    assert.ok(run.tmpDir, 'the build writes into a hidden temp folder');
    assert.ok((await readFile(path.join(run.tmpDir, 'index.html'), 'utf8')).includes('new-build'));
    assert.equal(await readFile(path.join(dist, 'index.html'), 'utf8'), before, 'dist/ still holds the previous build');
  } finally {
    run.child.kill('SIGTERM');
  }
  const result = await run.done();
  assert.deepEqual([result.code, result.signal], [null, 'SIGTERM'], 'exits promptly on SIGTERM');
  assert.equal(existsSync(dist), false, 'an interrupted build leaves no dist/');
  assert.deepEqual(await leftovers(site), []);
});

test('dist/ swapped for something else during the build is left alone, on success and on failure', { timeout: 30000 }, async () => {
  for (const env of [PASSING, FAILING]) {
    const site = await siteCopy();
    assert.equal(build(ENV, null, { root: site }).status, 0);
    const dist = path.join(site, 'dist');
    const run = await pausedBuild(site, env);
    try {
      assert.ok(run.tmpDir, 'build paused');
      // The checks passed at the start; now dist/ becomes somebody's folder.
      await rm(dist, { recursive: true });
      await fakeProject(site, 'dist');
      const before = await snapshot(dist);
      await run.release();
      const result = await run.done();
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stderr, env === PASSING ? /left alone/ : /must not appear/);
      assert.deepEqual(await snapshot(dist), before, 'the swapped-in folder is untouched');
      assert.deepEqual(await leftovers(site), ['dist']);
    } finally {
      run.child.kill('SIGKILL');
    }
  }
});

test('an empty OUT_DIR filled during the build is left alone, on success and on failure', { timeout: 30000 }, async () => {
  for (const env of [PASSING, FAILING]) {
    const site = await siteCopy();
    const dir = path.join(site, 'out');
    await mkdir(dir);
    const run = await pausedBuild(site, env, dir);
    try {
      assert.ok(run.tmpDir, 'build paused');
      await writeFile(path.join(dir, 'notes.txt'), 'written while the build ran');
      await run.release();
      const result = await run.done();
      assert.equal(result.code, 1, result.stderr);
      assert.deepEqual(await readdir(dir), ['notes.txt']);
      assert.deepEqual((await readdir(site)).filter((f) => f.startsWith('.out-')), [], 'no temp folder left');
    } finally {
      run.child.kill('SIGKILL');
    }
  }
});

test('an OUT_DIR that is not an earlier build is refused and left alone', async () => {
  const dir = await fresh();
  await writeFile(path.join(dir, 'keep.txt'), 'not a build');
  const res = build(ENV, dir);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /not a build from this repo/);
  assert.deepEqual(await readdir(dir), ['keep.txt']);
});

// ---- build: only folders it made itself are ever removed or replaced ----------------

test('every build carries a marker that does not publish a plain hash of the repo path', async () => {
  const text = await readFile(path.join(out, '.homebknet-build'), 'utf8');
  assert.match(text, /^homebknet-site build output v1\nrepo [0-9a-f]{64}\n$/);
  const real = realpathSync(ROOT);
  assert.ok(!text.includes(real), 'no path in the marker');
  assert.ok(!text.includes(createHash('sha256').update(real).digest('hex')), 'the hash is keyed');
});

test('a project folder with an index.html is refused and untouched, on success and on failure', async () => {
  const parent = await fresh();
  const project = await fakeProject(parent);
  const before = await snapshot(project);
  for (const [label, env] of [['passing', PASSING], ['failing', FAILING]]) {
    const res = build(env, project);
    assert.equal(res.status, 1, `${label} build was allowed into the project`);
    assert.match(res.stderr, /not a build from this repo/);
    assert.deepEqual(await snapshot(project), before, `${label} build changed the project`);
    assert.deepEqual(await readdir(parent), ['project'], 'no temp folder left next to it');
  }
});

test('a marker from another copy of the repo is refused, even with the same key', async () => {
  const a = await siteCopy();
  assert.equal(build(ENV, null, { root: a }).status, 0);
  const aDist = path.join(a, 'dist');
  const before = await snapshot(aDist);
  // This repo has its own key and path.
  let res = build(PASSING, aDist);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /not a build from this repo/);
  // A full copy (same .cache/build-key) at another path is still another repo.
  const b = path.join(work, `site-copy-${++serial}`);
  await cp(a, b, { recursive: true });
  for (const env of [PASSING, FAILING]) {
    res = build(env, aDist, { root: b });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /not a build from this repo/);
  }
  res = build(PASSING, null, { root: b });
  assert.equal(res.status, 1, "the copied dist/ carries a's marker");
  assert.match(res.stderr, /not a build from this repo/);
  assert.deepEqual(await snapshot(aDist), before);
});

test('a tampered marker is refused and the folder is untouched', async () => {
  const parent = await fresh();
  const dist = path.join(parent, 'dist');
  assert.equal(build(PASSING, dist).status, 0);
  await appendFile(path.join(dist, '.homebknet-build'), ' ');
  const before = await snapshot(dist);
  for (const env of [PASSING, FAILING]) {
    const res = build(env, dist);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /not a build from this repo/);
    assert.deepEqual(await snapshot(dist), before);
  }
});

test('a symlink is refused, and neither the link nor its target is touched', async () => {
  const parent = await fresh();
  const real = path.join(parent, 'real');
  assert.equal(build(PASSING, real).status, 0); // a genuine earlier build behind the link
  const project = await fakeProject(parent);
  for (const target of [real, project]) {
    const link = path.join(parent, `link-to-${path.basename(target)}`);
    await symlink(target, link);
    const before = await snapshot(target);
    for (const env of [PASSING, FAILING]) {
      const res = build(env, link);
      assert.equal(res.status, 1);
      assert.match(res.stderr, /is a symlink/);
      assert.ok(lstatSync(link).isSymbolicLink(), 'the link is still there');
      assert.equal(await readlink(link), target);
      assert.deepEqual(await snapshot(target), before);
    }
  }
  // The default dist/ as a symlink into somebody's project.
  const site = await siteCopy();
  const victim = await fakeProject(site, 'elsewhere');
  await symlink(victim, path.join(site, 'dist'));
  const before = await snapshot(victim);
  const res = build(PASSING, null, { root: site });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /is a symlink/);
  assert.deepEqual(await snapshot(victim), before);
  assert.deepEqual(await leftovers(site), ['dist']);
});

test('an empty OUT_DIR is used on success and removed on failure', async () => {
  const parent = await fresh();
  const dir = path.join(parent, 'empty');
  await mkdir(dir);
  assert.equal(build(PASSING, dir).status, 0);
  assert.ok(existsSync(path.join(dir, 'index.html')));
  assert.ok(existsSync(path.join(dir, '.homebknet-build')));
  await rm(dir, { recursive: true });
  await mkdir(dir);
  const res = build(FAILING, dir);
  assert.equal(res.status, 1);
  assert.deepEqual(await readdir(parent), [], 'a failed build leaves no output folder at all');
});

const BYPASSES = [
  ['a word with a digit after it', 'https://sonarr4k.example.com', /mentions "sonarr"/],
  ['a word with an underscore after it', 'https://example.com/radarr_movies', /mentions "radarr"/],
  ['a word with an underscore before it', 'https://example.com/my_prowlarr', /mentions "prowlarr"/],
  ['a capitalised word', 'https://example.com/Jellyseerr', /mentions "Jellyseerr"/],
  ['an IPv4 literal with a port', 'https://1.2.3.4:8096', /exposes port 8096/],
  ['a single-label host with a port', 'https://box:8096', /exposes port 8096/],
  ['a host name with a port', 'https://media.example.com:8096', /exposes port 8096/],
  ['an [IPv6] host with a port', 'https://[2001:db8::1]:8920', /exposes port 8920/],
  ['a MagicDNS tailnet name', 'https://tail1a2b3c.example.com', /mentions "tail1a2b3c"/],
  ['a ts.net host', 'https://box.example.ts.net', /mentions "ts\.net"/],
  ['the Tailscale IPv6 range', 'https://[fd7a:115c:a1e0::53]/', /mentions "fd7a:115c:a1e0"/],
  ['a Tailscale IPv4 address', 'https://100.101.102.103/', /private address \(100\.101\.102\.103\)/],
  ['a LAN IPv4 address', 'https://192.168.1.10/', /private address \(192\.168\.1\.10\)/],
  ['a .local host name', 'https://nas.local/', /mentions "nas\.local"/],
];
for (const [label, url, expected] of BYPASSES) {
  test(`guard catches ${label}`, async () => {
    const parent = await fresh();
    const res = build({ ...ENV, PORTFOLIO_URL: url }, path.join(parent, 'dist'));
    assert.equal(res.status, 1, `${url} was published`);
    assert.match(res.stderr, expected);
    assert.deepEqual(await readdir(parent), []);
  });
}

test('guard catches bare host:port, IPv4:port and name:port in page text', async () => {
  const site = await siteCopy();
  const games = await readGames(site);
  for (const [text, port] of [['Mirror at media.example.com:8096', '8096'], ['Or 203.0.113.9:7878', '7878'],
    ['Admin on mediaserver:8096', '8096'], ['Try box-2:8920.', '8920']]) {
    games[0].rules.extra = text;
    await writeGames(site, games);
    const res = build(ENV, null, { root: site });
    assert.equal(res.status, 1, text);
    assert.match(res.stderr, new RegExp(`exposes port ${port}`));
    assert.equal(existsSync(path.join(site, 'dist')), false);
  }
});

test('guard refuses every admin app on the private list', async () => {
  const names = ['portainer', 'unraid', 'proxmox', 'pihole', 'pi-hole', 'adguard', 'homeassistant', 'home-assistant',
    'vaultwarden', 'jfa-go', 'nzbhydra2', 'tautulli', 'ombi', 'requestrr', 'cockpit', 'webmin', 'Grafana',
    'sabnzbd', 'dashboard', 'uptime-kuma', 'ntfy', 'wol-relay', 'localhost'];
  const parent = await fresh();
  for (const name of names) {
    const res = build({ ...ENV, PORTFOLIO_URL: `https://example.com/${name}` }, path.join(parent, 'dist'));
    assert.equal(res.status, 1, `${name} was published`);
    assert.match(res.stderr, /must not appear/, name);
  }
  assert.deepEqual(await readdir(parent), []);
});

test('guard does not trip on ordinary words or the game ports', async () => {
  const parent = await fresh();
  const url = 'https://game.homebknet.us:25565/zombie-combination-tailored-details-localStorage-dashed-Tailscale';
  const res = build({ ...ENV, PORTFOLIO_URL: url }, path.join(parent, 'dist'));
  assert.equal(res.status, 0, res.stderr);
});

test('guard lets times, ratios and timestamps through', async () => {
  const site = await siteCopy();
  const games = await readGames(site);
  games[0].rules.extra = 'Open 10:30 to 22:41:00, shown at 16:9, last reset 2026-10-24T22:41:00Z. Ratio 4:3.';
  await writeGames(site, games);
  const res = build(ENV, null, { root: site });
  assert.equal(res.status, 0, res.stderr);
  assert.match(await readFile(path.join(site, 'dist', 'index.html'), 'utf8'), /Open 10:30 to 22:41:00, shown at 16:9/);
});

test('"$" patterns in game names stay literal and do not duplicate the page', async () => {
  const site = await siteCopy();
  const games = await readGames(site);
  const name = "Cash $` and $& and $' and $$ and $1";
  games[0].name = name;
  games[1].rules = { title: '$`', text: '$&', extra: "$'" };
  await writeGames(site, games);
  const res = build(ENV, null, { root: site });
  assert.equal(res.status, 0, res.stderr);
  const page = await readFile(path.join(site, 'dist', 'index.html'), 'utf8');
  assert.equal(page.match(/<!doctype html>/gi).length, 1, 'page head not duplicated');
  assert.equal(page.match(/<\/html>/g).length, 1, 'page tail not duplicated');
  assert.equal(page.match(/<main>/g).length, 1);
  const d = new JSDOM(page).window.document;
  assert.equal(d.querySelector('.sign-row[data-game="mc-hardcore"] .name-long').textContent, name);
  assert.equal(d.querySelector('#game-mc-hardcore-title').textContent, name);
  const zomboid = d.querySelector('article[data-game="zomboid"]');
  assert.equal(zomboid.querySelector('.ticket-rule').textContent, '$`. $&');
  assert.equal(zomboid.querySelectorAll('.ticket-sub')[1].textContent, "$'");
});

test('a normal build has no status.json', () => {
  assert.equal(existsSync(path.join(out, 'status.json')), false);
});

test('a sample build writes preview/ and never dist/', async () => {
  const site = await siteCopy();
  const res = build(ENV, null, { root: site, args: ['--sample-status=normal'] });
  assert.equal(res.status, 0, res.stderr);
  const status = JSON.parse(await readFile(path.join(site, 'preview', 'status.json'), 'utf8'));
  assert.equal(status.watch.state, 'online');
  assert.ok(existsSync(path.join(site, 'preview', 'index.html')));
  assert.equal(existsSync(path.join(site, 'dist')), false, 'no dist/ at all');

  const forced = build({ ...ENV, OUT_DIR: 'dist' }, null, { root: site, args: ['--sample-status=badnight'] });
  assert.equal(forced.status, 1);
  assert.match(forced.stderr, /never writes to dist/);
  assert.equal(existsSync(path.join(site, 'dist', 'status.json')), false);
  assert.equal(existsSync(path.join(site, 'dist')), false);

  const traversal = build(ENV, null, { root: site, args: ['--sample-status=../content/games'] });
  assert.equal(traversal.status, 1);
  assert.match(traversal.stderr, /must name a fixture/);
  assert.equal(existsSync(path.join(site, 'preview')), false, 'a failed sample build removes preview/');
  assert.deepEqual(await leftovers(site), []);
});

// jsdom has no layout, so these read the built stylesheet. They guard the two layout rules the review found.
const builtCss = async () => readFile(path.join(out, 'assets', (await readdir(path.join(out, 'assets'))).find((f) => /^site\.[0-9a-f]{10}\.css$/.test(f))), 'utf8');

test('no rule widens every child of a block, so the hidden h1 stays 1px and nothing scrolls sideways', async () => {
  const css = await builtCss();
  // A "> *" rule that sets a width would also hit .sr-only elements and stretch them across the page.
  for (const m of css.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
    if (/>\s*\*/.test(m[1]) && /(^|;)\s*(min-)?width\s*:/.test(m[2])) assert.fail(`"${m[1].trim()}" sets a width on every child`);
  }
  assert.match(css, /\.hero\s*>\s*:not\(\.sr-only\)\s*\{width:\s*100%\}/);
  assert.match(css, /\.sr-only\{[^}]*width:\s*1px/);
  // The hidden heading really is in the hero, so the rule above matters.
  assert.ok(html.includes('<h1 id="hero-title" class="sr-only">'));
});

test('text inputs have a border with at least 3:1 contrast against their background', async () => {
  const css = await builtCss();
  const token = (name) => css.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'))[1];
  const rule = css.match(/\.field input\[type="text"\]\{([^}]*)\}/)[1];
  const border = rule.match(/border:\s*1px solid var\(--([\w-]+)\)/)[1];
  const bg = rule.match(/background:\s*var\(--([\w-]+)\)/)[1];
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [hi, lo] = [lum(token(border)), lum(token(bg))].sort((x, y) => y - x);
  assert.ok((hi + 0.05) / (lo + 0.05) >= 3, `--${border} on --${bg} is ${((hi + 0.05) / (lo + 0.05)).toFixed(2)}:1`);
});
