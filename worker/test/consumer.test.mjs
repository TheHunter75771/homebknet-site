// The Worker's real output, checked against what the homepage expects:
//   1. key-by-key and type-by-type against every site fixture (always runs);
//   2. fed through the site's own status.js in jsdom (runs when site/tools has jsdom installed).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { handleRequest } from '../src/handler.js';
import { statusFrame, REAL_STATUS, fakeSocket, fakeFetch } from './helpers/fakes.mjs';
import { SITE } from './helpers/site.mjs';

const OWNER = 'Testname';

let JSDOM = null;
try {
  ({ JSDOM } = createRequire(path.join(SITE, 'tools', 'package.json'))('jsdom'));
} catch {
  // not installed; the jsdom tests skip
}
const NO_JSDOM = JSDOM ? false : `jsdom is not installed: npm install in ${path.join(SITE, 'tools')}`;

// ---- scenarios, produced by the real handler ------------------------------------------

const withoutOnline = { ...REAL_STATUS, players: { max: 20 } };
const SCENARIOS = {
  normal: { watch: () => new Response('Healthy'), mc: { steps: [statusFrame(REAL_STATUS)] }, env: {} },
  badnight: { watch: () => new Response('Bad gateway', { status: 502 }), mc: { opened: 'reject' }, env: {} },
  maintenance: {
    watch: () => new Response('Healthy'),
    mc: { steps: [statusFrame(withoutOnline)] },
    env: { NOTICE_TEXT: 'Planned maintenance tonight, 11 pm to midnight.', NOTICE_LEVEL: 'info' },
  },
};

async function workerResponse(name, now = () => Date.now(), env = null) {
  const sc = SCENARIOS[name];
  const deps = {
    fetch: fakeFetch(sc.watch),
    connect: () => fakeSocket(sc.mc).socket,
    cache: null,
    now,
    timeoutMs: 200,
  };
  return handleRequest(new Request('https://homebknet.us/status.json', { headers: { accept: 'application/json' } }), env || sc.env, { waitUntil() {} }, deps);
}

// The type of every value, keeping keys and their order.
function shape(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return v.map(shape);
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)]));
  return typeof v;
}

for (const name of Object.keys(SCENARIOS)) {
  test(`key-by-key and type-by-type equal to site/fixtures/status.${name}.json`, async () => {
    const fixture = JSON.parse(await readFile(path.join(SITE, 'fixtures', `status.${name}.json`), 'utf8'));
    const ours = await (await workerResponse(name)).json();
    assert.deepEqual(JSON.stringify(shape(ours)), JSON.stringify(shape(fixture)), 'same keys, same order, same types');
    assert.deepEqual(ours.games.map((g) => [g.id, g.name, g.address]), fixture.games.map((g) => [g.id, g.name, g.address]));
    assert.match(ours.updated, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.ok(Number.isFinite(Date.parse(ours.updated)));
  });
}

test('the normal scenario matches the normal fixture value for value, apart from the time and Zomboid', async () => {
  const fixture = JSON.parse(await readFile(path.join(SITE, 'fixtures', 'status.normal.json'), 'utf8'));
  const ours = await (await workerResponse('normal')).json();
  assert.deepEqual(ours.watch, fixture.watch);
  assert.deepEqual(ours.games[0], fixture.games[0]);
  // The fixture shows Zomboid asleep; the Worker can't see it (UDP), so it says unknown.
  assert.deepEqual({ ...ours.games[1], state: 'offline' }, fixture.games[1]);
  assert.equal(ours.notice, fixture.notice);
});

// ---- the site's status.js, in jsdom ---------------------------------------------------------

let out, html, script, css;
before(async () => {
  if (!JSDOM) return;
  out = await mkdtemp(path.join(tmpdir(), 'hb-worker-site-'));
  const res = spawnSync(process.execPath, [path.join(SITE, 'build.mjs')], {
    env: { ...process.env, OWNER_FIRST_NAME: OWNER, CONTACT_EMAIL: 'hello@example.com', OUTPOST_URL: '', PORTFOLIO_URL: '', OUT_DIR: out },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  html = await readFile(path.join(out, 'index.html'), 'utf8');
  const js = (await readdir(path.join(out, 'assets'))).find((f) => /^status\.[0-9a-f]{10}\.js$/.test(f));
  script = await readFile(path.join(out, 'assets', js), 'utf8');
  const sheet = (await readdir(path.join(out, 'assets'))).find((f) => /^site\.[0-9a-f]{10}\.css$/.test(f));
  css = await readFile(path.join(out, 'assets', sheet), 'utf8');
});

// What a bulb looks like, read from the site's own stylesheet: jsdom doesn't load linked CSS and
// can't resolve var(), so the shipped CSS is put into the page and each bulb is checked against
// its rules. The base .bulb rule is dashed; a matching rule that sets a background lights it; one
// that sets a solid border outlines it. Later rules win (they have equal specificity).
function bulbLook(w, bulb) {
  assert.ok(bulb, 'the row has a bulb');
  let look = null;
  for (const rule of w.document.querySelector('style[data-test-css]').sheet.cssRules) {
    if (!rule.selectorText || !rule.selectorText.includes('.bulb') || !bulb.matches(rule.selectorText)) continue;
    const text = rule.style.cssText;
    if (rule.selectorText === '.bulb') {
      assert.match(text, /\bdashed\b/, 'the base bulb is dashed');
      look = 'dashed';
    }
    if (/(^|;\s*)background(-color)?\s*:/.test(text)) look = 'lit';
    if (/border-style:\s*solid/.test(text)) look = 'outlined';
  }
  return look;
}
after(() => (out ? rm(out, { recursive: true, force: true }) : undefined));

// Loads the built page with fetch('/status.json') answered by the Worker's real Response,
// waits for status.js to render it, runs `check`, and always closes the window (its poll timer
// would otherwise keep the process alive).
async function withPage(respond, check) {
  const dom = new JSDOM(html, { url: 'https://homebknet.us/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  try {
    const style = w.document.createElement('style');
    style.setAttribute('data-test-css', '');
    style.textContent = css;
    w.document.head.appendChild(style);
    const requested = [];
    w.fetch = async (url, init) => {
      requested.push({ url, cache: init && init.cache });
      return respond();
    };
    w.eval(script);
    const d = w.document;
    const q = (s) => d.querySelector(s);
    const rendered = () => requested.length > 0 && !/Checking/.test(q('#now-updated').textContent);
    for (let i = 0; i < 300 && !rendered(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(rendered(), 'status.js fetched and rendered');
    const must = (sel) => { const el = q(sel); assert.ok(el, `the page has ${sel}`); return el; };
    // One service on the sign: its state, its word and its bulb.
    const row = (sel) => {
      const el = must(`.sign-row${sel}`);
      return { state: el.getAttribute('data-state'), word: el.querySelector('[data-word]').textContent, bulb: bulbLook(w, el.querySelector('.bulb')) };
    };
    // One game ticket's stub: state, word, detail and bulb.
    const ticket = (id) => {
      const el = must(`article.ticket[data-game="${id}"]`);
      return {
        state: el.getAttribute('data-state'),
        word: el.querySelector('[data-word]').textContent,
        detail: el.querySelector('[data-detail]').textContent,
        bulb: bulbLook(w, el.querySelector('.bulb')),
      };
    };
    await check({ q, must, row, ticket, requested });
  } finally {
    w.close();
  }
}

test('status.js renders the Worker\'s normal night', { skip: NO_JSDOM }, async () => {
  await withPage(() => workerResponse('normal'), async (p) => {
    assert.deepEqual(p.requested, [{ url: '/status.json', cache: 'no-store' }]);
    assert.deepEqual(p.row('[data-svc="watch"]'), { state: 'online', word: 'Open now', bulb: 'lit' });
    assert.equal(p.must('#sign').getAttribute('data-watch'), 'online');
    assert.deepEqual(p.row('[data-game="mc-hardcore"]'), { state: 'online', word: '2 of 20 playing', bulb: 'lit' });
    assert.deepEqual(p.ticket('mc-hardcore'), { state: 'online', word: 'Online', detail: '2 of 20', bulb: 'lit' });
    // The Worker says unknown (UDP can't be checked); the page marks Zomboid as having no live check.
    assert.deepEqual(p.row('[data-game="zomboid"]'), { state: 'nocheck', word: 'No live check · just try joining', bulb: 'dashed' });
    assert.deepEqual(p.ticket('zomboid'), { state: 'nocheck', word: 'No live check', detail: 'Just try joining', bulb: 'dashed' });
    assert.equal(p.q('#now-updated').textContent, 'Live, updated just now');
    assert.equal(p.must('#now-na').hidden, true);
    assert.equal(p.must('#hero-down').hidden, true);
    assert.equal(p.must('#notice').hidden, true);
  });
});

test('status.js renders the Worker\'s bad night: Watch down, Minecraft asleep', { skip: NO_JSDOM }, async () => {
  await withPage(() => workerResponse('badnight'), async (p) => {
    assert.deepEqual(p.row('[data-svc="watch"]'), { state: 'offline', word: 'Offline', bulb: 'outlined' });
    assert.equal(p.must('#sign').getAttribute('data-watch'), 'offline');
    assert.equal(p.must('#hero-down').hidden, false);
    assert.deepEqual(p.row('[data-game="mc-hardcore"]'), { state: 'asleep', word: 'Asleep', bulb: 'outlined' });
    assert.deepEqual(p.ticket('mc-hardcore'), { state: 'asleep', word: 'Asleep', detail: `Ask ${OWNER} to start it`, bulb: 'outlined' });
    assert.ok(!/of 20/.test(p.must('#sign').textContent), 'no player count while asleep');
    assert.equal(p.q('#now-updated').textContent, 'Live, updated just now');
    assert.equal(p.must('#now-na').hidden, true);
  });
});

test('status.js shows the Worker\'s notice, and hides the count it can\'t trust', { skip: NO_JSDOM }, async () => {
  await withPage(() => workerResponse('maintenance'), async (p) => {
    assert.equal(p.must('#notice').hidden, false);
    assert.equal(p.q('#notice').getAttribute('data-level'), 'info');
    assert.equal(p.must('#notice-text').textContent, 'Planned maintenance tonight, 11 pm to midnight.');
    // players.online is missing, so the Worker sends players: null and the page shows no count.
    assert.deepEqual(p.row('[data-game="mc-hardcore"]'), { state: 'online', word: 'Online', bulb: 'lit' });
    assert.deepEqual(p.ticket('mc-hardcore'), { state: 'online', word: 'Online', detail: 'Ready to join', bulb: 'lit' });
    assert.ok(!/\bof 20\b|null|undefined|NaN/.test(p.must('#sign').textContent + p.must('article.ticket[data-game="mc-hardcore"]').textContent));
  });
});

test('status.js shows a notice with &, < and > as literal text, never as markup', { skip: NO_JSDOM }, async () => {
  const text = '<b>Down</b> & back in < 1 hour <img src=x onerror=alert(1)>';
  await withPage(() => workerResponse('normal', undefined, { NOTICE_TEXT: text, NOTICE_LEVEL: 'warn' }), async (p) => {
    assert.equal(p.q('#notice').hidden, false);
    assert.equal(p.q('#notice').getAttribute('data-level'), 'warn');
    assert.equal(p.q('#notice-text').textContent, text);
    assert.equal(p.q('#notice-text').children.length, 0, 'no elements were created');
    assert.equal(p.q('#notice img'), null);
  });
});

test('status.js treats the Worker\'s last-resort 503 as unavailable', { skip: NO_JSDOM }, async (t) => {
  t.mock.method(console, 'error', () => {});
  await withPage(() => workerResponse('normal', () => { throw new Error('x'); }), async (p) => {
    assert.deepEqual(p.row('[data-svc="watch"]'), { state: 'na', word: 'Status unavailable', bulb: 'dashed' });
    assert.equal(p.must('#sign').getAttribute('data-watch'), 'na');
    assert.deepEqual(p.row('[data-game="mc-hardcore"]'), { state: 'na', word: 'Status unavailable', bulb: 'dashed' });
    assert.deepEqual(p.ticket('mc-hardcore'), { state: 'na', word: 'No status', detail: 'Live status unavailable', bulb: 'dashed' });
    assert.deepEqual(p.row('[data-game="zomboid"]'), { state: 'nocheck', word: 'No live check · just try joining', bulb: 'dashed' });
    assert.equal(p.q('#now-updated').textContent, 'Live status couldn’t load');
    assert.equal(p.must('#now-na').hidden, false);
    assert.equal(p.must('#hero-down').hidden, true, 'unavailable is not "down"');
    assert.equal(p.must('#notice').hidden, true);
  });
});
