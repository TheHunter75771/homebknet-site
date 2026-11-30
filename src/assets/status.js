/*
 * homebknet live status, for the homepage sign and the game tickets.
 * The page is complete without this file. It ships with every bulb dashed and the word
 * "Status unavailable" (or "No live check" for a game that has none); this script fetches
 * /status.json (same origin, served by a Worker) and fills in the real state.
 * Every state is a bulb AND a word: lit = running, outlined = asleep or offline, dashed = unknown.
 */
(function () {
  'use strict';

  var STATUS_URL = '/status.json';
  var POLL_MS = 60000;
  var TIMEOUT_MS = 6000;
  // 0 turns this off. Set to e.g. 15 to treat data older than that as unavailable.
  var STALE_MINUTES = 0;

  var doc = document;
  var owner = doc.documentElement.getAttribute('data-owner') || 'the owner';
  var KNOWN = { online: 1, offline: 1, starting: 1, unknown: 1 };

  function $(sel, root) { return (root || doc).querySelector(sel); }
  function $$(sel, root) { return Array.prototype.slice.call((root || doc).querySelectorAll(sel)); }

  // Raw state from the JSON to what the page shows. Offline is normal for games ("asleep").
  // A game whose card says it has no live check keeps saying so unless the data has real news.
  function toKey(state, isGame, noCheck) {
    if (!KNOWN[state]) state = 'unknown';
    if (noCheck && (state === 'unknown' || state === 'offline')) return 'nocheck';
    if (state === 'offline' && isGame) return 'asleep';
    return state;
  }

  function isNum(n) { return typeof n === 'number' && isFinite(n) && n >= 0; }
  function count(g) {
    return isNum(g.players) && isNum(g.maxPlayers) && g.maxPlayers > 0 ? g.players + ' of ' + g.maxPlayers : '';
  }

  var WATCH_WORD = { online: 'Open now', offline: 'Offline', starting: 'Starting', unknown: 'Unknown', na: 'Status unavailable' };

  function signWord(key, g) {
    if (key === 'online') return count(g) ? count(g) + ' playing' : 'Online';
    return { asleep: 'Asleep', starting: 'Starting', unknown: 'Unknown', na: 'Status unavailable',
      nocheck: 'No live check · just try joining' }[key] || 'Unknown';
  }

  function stub(key, g) {
    switch (key) {
      case 'online': return ['Online', count(g) || 'Ready to join'];
      case 'asleep': return ['Asleep', 'Ask ' + owner + ' to start it'];
      case 'starting': return ['Starting', 'Try again in a minute'];
      case 'nocheck': return ['No live check', 'Just try joining'];
      case 'na': return ['No status', 'Live status unavailable'];
      default: return ['Unknown', 'Can’t check right now'];
    }
  }

  function setText(el, text) { if (el) el.textContent = text; }

  function minutesSince(iso) {
    var t = Date.parse(iso);
    if (!isFinite(t)) return null;
    return Math.max(0, Math.floor((Date.now() - t) / 60000));
  }

  function agoText(mins) {
    if (mins === null) return 'Live';
    if (mins < 1) return 'Live, updated just now';
    if (mins < 60) return 'Live, updated ' + mins + ' min ago';
    var hrs = Math.floor(mins / 60);
    return 'Live, updated ' + hrs + (hrs === 1 ? ' hour' : ' hours') + ' ago';
  }

  var dismissedNotice = null;

  function renderNotice(notice) {
    var box = $('#notice');
    if (!box) return;
    var text = notice && typeof notice.text === 'string' ? notice.text.trim() : '';
    if (!text || text === dismissedNotice) { box.hidden = true; return; }
    box.setAttribute('data-level', notice.level === 'warn' ? 'warn' : 'info');
    $('#notice-text').textContent = text;
    box.hidden = false;
  }

  function render(data, note) {
    var ok = !!(data && typeof data === 'object');
    var mins = ok ? minutesSince(data.updated) : null;
    if (ok && STALE_MINUTES > 0 && mins !== null && mins > STALE_MINUTES) {
      ok = false;
      note = 'Status is out of date';
    }

    // Watch
    var wKey = ok ? toKey(data.watch && data.watch.state, false, false) : 'na';
    var wRow = $('.sign-row[data-svc="watch"]');
    if (wRow) {
      wRow.setAttribute('data-state', wKey);
      setText($('[data-word]', wRow), WATCH_WORD[wKey]);
    }
    var sign = $('#sign');
    if (sign) sign.setAttribute('data-watch', wKey);
    var heroDown = $('#hero-down');
    if (heroDown) heroDown.hidden = wKey !== 'offline';

    // Games: match rows and tickets to JSON entries by id
    var list = ok && Array.isArray(data.games) ? data.games : [];
    var byId = {};
    list.forEach(function (g) { if (g && typeof g.id === 'string') byId[g.id] = g; });

    $$('[data-game]').forEach(function (el) {
      var id = el.getAttribute('data-game');
      var g = byId[id] || {};
      var noCheck = el.hasAttribute('data-nocheck');
      var key = ok ? toKey(g.state, true, noCheck) : (noCheck ? 'nocheck' : 'na');
      el.setAttribute('data-state', key);
      if (el.classList.contains('sign-row')) {
        setText($('[data-word]', el), signWord(key, g));
      } else {
        var s = stub(key, g);
        setText($('[data-word]', el), s[0]);
        setText($('[data-detail]', el), s[1]);
      }
    });

    setText($('#now-updated'), ok ? agoText(mins) : (note || 'Live status couldn’t load'));
    var na = $('#now-na');
    if (na) na.hidden = ok;

    renderNotice(ok ? data.notice : null);
  }

  function load() {
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, TIMEOUT_MS);
    return fetch(STATUS_URL, { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined, headers: { accept: 'application/json' } })
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (data) { render(data); })
      .catch(function () { render(null); })
      .then(function () { clearTimeout(timer); });
  }

  function initNotice() {
    var x = $('#notice-x');
    if (!x) return;
    x.addEventListener('click', function () {
      dismissedNotice = $('#notice-text').textContent;
      $('#notice').hidden = true;
    });
  }

  function start() {
    initNotice();
    if (typeof fetch !== 'function') return;
    setText($('#now-updated'), 'Checking live status…');
    load();
    setInterval(function () {
      if (doc.visibilityState === 'visible') load();
    }, POLL_MS);
    doc.addEventListener('visibilitychange', function () {
      if (doc.visibilityState === 'visible') load();
    });
  }

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start);
  else start();
})();
