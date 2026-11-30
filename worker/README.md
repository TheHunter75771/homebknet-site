# homebknet-status Worker

The Cloudflare Worker behind `https://homebknet.us/status.json` and the account-request API under
`https://homebknet.us/api/*`. The homepage's `status.js` fetches the status file every 60 seconds and fills
in the status chips; the site's `/request` and `/ticket` pages and the mediaserver dashboard use the API
(see [Account requests](#account-requests)). The Worker is routed on those two paths only; everything else
on `homebknet.us` stays on Cloudflare Pages. It has no runtime dependencies (plain ES modules).

The response shape is the one in the site's `fixtures/status.normal.json`:

```json
{ "updated": "2026-10-25T18:30:00Z",
  "watch": { "state": "online" },
  "games": [{ "id": "mc-hardcore", "name": "Minecraft Hardcore", "address": "game.homebknet.us:25565",
              "state": "online", "players": 2, "maxPlayers": 20, "version": "26.1.2" }, "..."],
  "notice": null }
```

`state` is `online`, `offline`, `starting` or `unknown`. `updated` is when the probes ran.

## What it checks

| Service | How | Result |
| --- | --- | --- |
| Watch (Jellyfin) | `GET https://watch.homebknet.us/watch/health` through the tunnel, 4 s timeout, redirects not followed | `200` with body `Healthy` is **online**. Any other status (502/503/530 from the tunnel, 3xx, 4xx), any other body, or no answer in 4 s is **offline**. Only a failure inside the Worker itself (fetch throwing) is **unknown**. |
| Minecraft Hardcore | Java Edition Server List Ping over TCP to `game.homebknet.us:25565` (`cloudflare:sockets`), 4 s timeout, response capped at 64 KiB | A valid status response is **online**, with `players.online`, `players.max` and `version.name`. Counts must be whole numbers from 0 to 100,000; the version must be letters, digits, spaces and `. + _ -`, at most 32 characters. Anything else becomes `null`. Refused, reset, closed or silent is **offline** (the game PC is often asleep; the page shows "Asleep"). An answer that isn't a usable status (truncated, oversize, garbage, stalled halfway) is **unknown**. |
| Project Zomboid | Not probed | Always **unknown**. See below. |

The game list is `src/games.js`. Its `id`, `name` and `address` mirror the site's `content/games.json`,
and a test fails if the two disagree. Each game also has a `probe`: `minecraft-java` or `none`.

The Worker never emits `starting`. A Minecraft server that is still loading typically drops status
pings without a reply, which looks the same as a dead relay, so the Worker reports `offline` rather
than guess.

### Why Project Zomboid is unknown

The Zomboid server talks UDP only (port 16261). Workers can open outbound TCP sockets but cannot send
UDP, so there is nothing the Worker can ask. Rather than guess, it reports `unknown`, and the page says
"Can't check this one right now. It might still be running." Showing a real state needs a push-based
source (the game PC reporting in), which doesn't exist yet.

## Behaviour and safety

- **Caching.** One probe round is reused for `CACHE_SECONDS` (default 30, clamped to 30..60): first from
  the isolate's memory, then from the data center's Cache API under a fixed internal key. The notice
  isn't cached; a change shows on the next request.
- **One round at a time.** While a round is running, other requests in the same isolate wait for its
  result (polling the isolate's memory on their own timers, up to that round's 4.5 s deadline) instead of
  probing too. If the round dies without a result, a waiter probes itself when that still fits under the
  page's 6 s timeout, and otherwise answers `unknown` (never cached). Separate isolates don't share this,
  so a burst can still cost one round per isolate; Cloudflare's per-account request limits cap the rest.
- **Fixed targets.** The only hosts it contacts are in `src/watch.js` and `src/games.js`. Nothing in the
  request (path, query, headers) changes them.
- **Methods.** `GET` and `HEAD` on `/status.json`. Other methods get `405`, other paths `404`.
- **Failures stay local.** A probe that throws or hangs makes only its own entry `unknown`; the response is
  still `200` with the full document. Error details go to the Worker log, never into the response. If the
  handler itself breaks, the answer is a bare `503 {"error":"unavailable"}`, which the page shows as
  "Status unavailable".
- **Headers.** `Content-Type: application/json; charset=utf-8`, `Cache-Control: no-store`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and a
  `default-src 'none'` CSP. No CORS headers (the page is same-origin).
- **No workers.dev address** and no preview URLs, so the only way in is the route.

## Tests

```bash
cd worker
npm test          # node --test, offline; no install needed
npm run mutate    # breaks 55 guards one at a time and checks the tests catch each one
```

`fetch`, `connect`, `caches.default` and the D1 database are all faked, so nothing touches the network.
The D1 stand-in (`test/helpers/fake-d1.mjs`) knows exactly the statements in `src/sql.js`.
`test/sql.test.mjs` runs `migrations/` and those same statements on real SQLite (Python's built-in
`sqlite3`, skipped if there is no `python3`) and checks the stand-in gives the same answer at every step. One group of tests
feeds the Worker's output through the site's real `status.js` in jsdom. It needs the site's dev tools
installed (`npm install` in the site's `tools/`) and is skipped otherwise. The shape checks against every
fixture always run.

A privacy test fails on private addresses, admin app names or private-network names anywhere in this
folder. To also check words that must never be published but can't be listed in a public file, put them
in `test/private-words.local.txt`, one per line (`#` starts a comment). That file is git-ignored; the test
runs when it exists and is skipped otherwise.

## Deploy

Before you start, `homebknet.us` must be on the Cloudflare account you sign in with. The route only
runs once the apex has a proxied DNS record; the Pages custom domain creates one. Deploying needs Node 22
or newer (wrangler's requirement); the tests alone run on Node 20.

```bash
cd worker
npm ci                # installs the pinned wrangler from package-lock.json, for deploying only
npm test              # on the committed wrangler.toml (see below)
npx wrangler login    # opens a browser; sign in to the account that has homebknet.us
npx wrangler deploy
```

Run `npm test` before you paste the real D1 `database_id` into `wrangler.toml` (one-time setup in
[Account requests](#account-requests)): a config test insists on the committed placeholder, so with
the real id in place it fails. After that, a deploy is just `npx wrangler deploy`; run the tests on a
clean checkout (or let CI run them) before it.

`wrangler deploy` uploads the Worker, sets the three vars from `wrangler.toml`, adds the routes
`homebknet.us/status.json` and `homebknet.us/api/*`, and sets the daily cron. Run `npm run check` first if
you want to see the bundle without uploading. Before the first deploy with the API, do the one-time
setup in [Account requests](#account-requests): a deploy with the placeholder `database_id` won't work.

`wrangler` is pinned to an exact version because it holds the Cloudflare login. `compatibility_date` is
the date that version's bundled runtime declares (`node -p "require('workerd').compatibilityDate"`
after `npm ci`); a test fails if it's newer than the locked runtime. `package.json` also pins `undici`
through `overrides`, because the wrangler release ships an older one with known advisories; it is only
used by wrangler's local runtime, never by the deployed Worker.

To upgrade: set the new wrangler version in `package.json`, run `npm install`, set `compatibility_date`
to the new `workerd` date, check `npm audit` (drop or raise the `undici` override if the new release no
longer needs it), then `npm test` and `npm run check`.

## Maintenance notice

The banner at the top of the homepage comes from two vars:

- `NOTICE_TEXT`: plain text, at most 200 characters. Line breaks fold to spaces. `&`, `<` and `>` are fine;
  the page shows them as typed.
- `NOTICE_LEVEL`: `info` (default) or `warn`.

Text with control, bidi or invisible characters, or over 200 characters, is dropped rather than shown
half-right (`npx wrangler tail homebknet-status` shows why). Empty means no banner.

From the terminal (quote each `KEY:value`; colons in the text are fine):

```bash
npx wrangler deploy --var "NOTICE_TEXT:Planned maintenance tonight, 11 pm to midnight." --var NOTICE_LEVEL:info
npx wrangler deploy   # clears it again (wrangler.toml has an empty NOTICE_TEXT)
```

Or in the Cloudflare dashboard: Workers & Pages > homebknet-status > Settings > Variables and Secrets,
edit `NOTICE_TEXT` (and `NOTICE_LEVEL`), then deploy. The next `npx wrangler deploy` puts the
`wrangler.toml` values back, which clears a dashboard notice.

## Verify after deploying

```bash
curl -sI https://homebknet.us/status.json | grep -iE '^(content-type|cache-control):'
# content-type: application/json; charset=utf-8
# cache-control: no-store
curl -s https://homebknet.us/status.json
```

Those two headers together prove the Worker answered. If you see `content-type: text/html`, Pages
answered instead: the route isn't active yet (no proxied DNS record for the apex, or the deploy didn't
run). In the body, `updated` should be within the last minute, and Minecraft should show `offline` while
the game PC is asleep.

If Watch shows `offline` while Jellyfin works in a browser, check that the tunnel serves
`https://watch.homebknet.us/watch/health` and that no WAF or bot rule blocks requests without a browser.

If Minecraft is always `offline` even while you're playing, check that `game.homebknet.us` is still
DNS-only (grey cloud). Workers can't open sockets to Cloudflare-proxied addresses, so a proxied record
makes every ping fail.

## Account requests

Friends ask for a streaming account on `homebknet.us/request`; the mediaserver dashboard polls the
queue and answers. The contract is C1/C2 in the site plan; this is the Worker's side of it.

| Route | Who | What |
| --- | --- | --- |
| `POST /api/requests` | the `/request` page | `{name, username?, contact?, houseCode, tokenHash, pubKey, agree:true}` &rarr; `201 {"id"}` |
| `POST /api/requests/status` | the `/ticket` page | `{id, token}` &rarr; `{state, note?, sealed?, access?}` |
| `POST /api/requests/ack` | the `/ticket` page | `{id, token}` &rarr; `204`; an approved request drops its ciphertext and becomes `picked_up` |
| `GET /api/admin/requests` | dashboard | every stored request, newest first |
| `POST /api/admin/requests/:id/approve` | dashboard | `{sealed, access}` &rarr; `204`, `409` if not pending |
| `POST /api/admin/requests/:id/deny` | dashboard | `{note?}` &rarr; `204`, `409` if not pending |

The rules:

- **Secrets** `HOUSE_CODE`, `ADMIN_TOKEN` and `IP_SALT` are Worker secrets, never vars and never in this
  repo. If any is missing or blank, or the `DB` binding is missing, every `/api/*` route answers
  `503 {"error":"unavailable"}`. It never runs open.
- **Admin routes** need `Authorization: Bearer <ADMIN_TOKEN>`, else `401`.
- **Public POSTs** refuse an `Origin` other than `https://homebknet.us` (`403 {"error":"origin"}`).
  Requests without an `Origin` header (not a browser) are let through.
- **Every POST** needs `Content-Type: application/json` (`415`) and a body of at most 4 KB (`413`; the
  declared length is checked before reading, and a body without one is cut off at 4 KB).
- **Validation** failures are `400 {"error":"invalid","field":"<name>"}`. Name: 1-60 characters, no
  control, bidi or invisible characters (zero-width joiner and non-joiner are fine: names and emoji
  need them), no `<` or `>`. Username: optional, `a-z 0-9 . _ -`, 2-32 after
  lowercasing. Contact: optional, up to 100 characters, no control characters. `pubKey` must be a raw
  P-256 public key. `sealed` must be `{"v":1,"epk","iv","ct"}` with base64url values of the C1 sizes, at
  most 2 KB.
- **House code**: compared trimmed and case-insensitively, in constant time. Wrong: `403 {"error":"code"}`.
- **Limits** per client per UTC day: 3 stored requests, 10 wrong house codes, then `429 {"error":"limit"}`
  for everything (even the right code). At most 50 pending requests in total, then `429`. The client is
  `CF-Connecting-IP`: an IPv4 address as is, an IPv6 address by its /64 (one connection can rotate
  through a whole /64), and IPv4-mapped IPv6 (`::ffff:a.b.c.d`) as the IPv4 address. It is kept only
  as an HMAC-SHA-256 under `IP_SALT`; the address itself is never stored.
- **Many IPv4 addresses** (a botnet, a large proxy pool) each get their own 10 guesses. The Worker
  can't tell them apart from real friends; only a Cloudflare WAF or rate-limiting rule on
  `homebknet.us/api/requests` can cap that volume. The 50-pending cap bounds the queue either way, and
  a house code worth guessing should be more than one short word.
- **Pickup links**: an unknown id and a wrong token get the identical `404`. Only the SHA-256 of the
  token is stored, and the password is stored only as ciphertext that the link alone can open.
- **Retention**: a daily cron deletes requests answered more than 30 days ago, pending requests older
  than 30 days, and per-client counters older than 2 days.
- **Headers**: the same set as `/status.json` (`Cache-Control: no-store` included), no CORS headers.
- **Logs** say what happened ("request stored"), never who: no names, contacts, tokens, keys or addresses.

### One-time setup

Signed in with `npx wrangler login` (see [Deploy](#deploy)), from this folder:

0. Run the tests while `wrangler.toml` still has the placeholder id: `npm test`.
1. Create the database:

   ```bash
   npx wrangler d1 create homebknet-requests
   ```

   It prints a `database_id`. Paste it over the all-zero placeholder in `wrangler.toml`
   (`[[d1_databases]]`). The id is not a secret, but keep that edit local (don't commit it): this repo
   is public and the test suite expects the placeholder.

   Optional: `git update-index --skip-worktree wrangler.toml` hides the edit from `git status` and
   `git add`. Side effects: git then ignores *every* local change to that file (a var you edit there
   won't be committed either), `git stash` doesn't stash it, and a `git pull` or checkout that changes
   `wrangler.toml` stops with "would be overwritten". Before any of those, run
   `git update-index --no-skip-worktree wrangler.toml`, put the placeholder back
   (`git checkout wrangler.toml`), and paste the id in again afterwards.
2. Create the tables:

   ```bash
   npx wrangler d1 migrations apply homebknet-requests --remote
   ```

3. Set the three secrets. Each command asks for the value; nothing is echoed or saved in your shell
   history.

   ```bash
   npx wrangler secret put HOUSE_CODE    # the word you hand out to friends
   npx wrangler secret put ADMIN_TOKEN   # a long random string, e.g. from: openssl rand -base64 32
   npx wrangler secret put IP_SALT       # another long random string; never reuse ADMIN_TOKEN
   ```

   Put the same `ADMIN_TOKEN` in the dashboard's Settings (`requestsToken`). `IP_SALT` is never needed
   anywhere else.
4. Deploy: `npx wrangler deploy`.

Check it answered (the API refuses a GET on the public route, which proves it's the Worker):

```bash
curl -si https://homebknet.us/api/requests | grep -iE '^(HTTP|cache-control|allow)'
# HTTP/2 405, cache-control: no-store, allow: POST
```

A `503` there means a secret or the database binding is missing. To change the house code later, run
`npx wrangler secret put HOUSE_CODE` again; it takes effect without a deploy. Later schema changes go
in a new numbered file in `migrations/`, applied with the same `migrations apply` command.

## Adding a game server

1. Add it to the site's `content/games.json` (that's the source of truth).
2. Add the same `id`, `name` and `address` to `src/games.js`, with `probe: 'minecraft-java'` for a Java
   Edition server or `probe: 'none'` for anything else.
3. `npm test` (on the committed `wrangler.toml`, see [Deploy](#deploy)), then `npx wrangler deploy`.

## Files

```
src/index.js        entry: wires fetch, cloudflare:sockets, caches.default and the isolate state in;
                    sends /api/* to api.js; the daily cron runs retention
src/handler.js      /status.json: routing, isolate memory and Cache API, notice, headers, the document
src/api.js          /api/*: account requests, pickup, admin, limits, retention
src/sql.js          every D1 statement the API runs
migrations/         D1 schema (wrangler d1 migrations apply)
src/watch.js        Jellyfin health probe
src/minecraft.js    VarInt, Server List Ping packets, response parsing and validation
src/games.js        the game list and each game's probe type
test/               node:test suites, fakes in test/helpers/, mutation runner in mutations.mjs
wrangler.toml       name, routes, D1 binding (placeholder id), cron, vars
package-lock.json   the pinned wrangler and its dependencies (dev only)
```

References: [TCP sockets in Workers](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/),
[Server List Ping](https://minecraft.wiki/w/Java_Edition_protocol/Server_List_Ping).
