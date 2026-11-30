/*
 * homebknet /ticket: read the private link, ask the Worker how the request stands, and on
 * approval unlock the login in this browser. Needs ticket-core.js.
 * The part of the link after "#" stays here: only the request id and the token go to the server,
 * never the key, and nothing secret is logged. /api/requests/ack (which deletes the sealed login on
 * the server) is sent only once the login is on screen.
 */
(function () {
  'use strict';

  var doc = document;
  var T = window.HBKTicket;
  var owner = doc.documentElement.getAttribute('data-owner') || 'the owner';
  var ticket = null;
  var frag = null;
  var fromLink = false; // true when the ticket came from this page's address, not from storage
  var seq = 0; // each check gets a number; a late answer for an older link is ignored

  function el(id) { return doc.getElementById(id); }

  // Each state: title, text, which buttons show. "bulb" drives the bulb: lit, off or dashed.
  var STATES = {
    loading: { title: 'Opening your ticket', text: 'Checking with the server…', bulb: 'dash' },
    pending: { title: 'Waiting for ' + owner, text: 'Your request is in. Most requests are answered within a day. Come back to this link any time.', bulb: 'off', retry: true },
    approved: { title: 'You’re in', text: 'Here’s your login for the Jellyfin app or the browser.', bulb: 'lit' },
    denied: { title: 'Not this time', text: owner + ' didn’t approve this request.', bulb: 'off', fresh: true },
    picked_up: { title: 'Already picked up', text: 'The login for this ticket was already shown once, so it can’t be shown again. If you didn’t save it, text ' + owner + ' to reset the password.', bulb: 'off' },
    missing: { title: 'Ticket not found', text: 'This link doesn’t match a request. Requests are deleted 30 days after they’re answered, or the link may have been cut off when it was copied.', bulb: 'dash', fresh: true },
    nolink: { title: 'No ticket here', text: 'Open the private link you got when you sent your request. Lost it? You can send a new one.', bulb: 'dash', fresh: true },
    locked: { title: 'Couldn’t unlock your login', text: 'This link couldn’t open the login it was sent. Make sure you opened the whole link, then try again, or text ' + owner + '.', bulb: 'dash', retry: true },
    error: { title: 'Couldn’t check your ticket', text: 'The server didn’t answer. Check your connection and try again.', bulb: 'dash', retry: true },
    busy: { title: 'Couldn’t check your ticket', text: 'Too many checks for now. Wait a few minutes and try again.', bulb: 'dash', retry: true }
  };

  function show(name, extra) {
    var s = STATES[name];
    var box = el('tk');
    box.hidden = false;
    box.setAttribute('data-state', name);
    box.setAttribute('data-bulb', s.bulb);
    box.setAttribute('aria-busy', name === 'loading' ? 'true' : 'false');
    el('tk-title-text').textContent = s.title;
    el('tk-text').textContent = s.text + (extra || '');
    el('tk-retry').hidden = !s.retry;
    el('tk-new').hidden = !s.fresh;
    if (name !== 'approved') {
      el('tk-creds').hidden = true;
      el('tk-access').hidden = true;
    }
    var live = el('live');
    if (live && name !== 'loading') live.textContent = s.title;
  }

  function showCreds(c, access) {
    el('tk-user').textContent = c.username;
    el('tk-pass').textContent = c.password;
    el('tk-server').textContent = c.server;
    el('tk-creds').hidden = false;
    var a = el('tk-access');
    a.textContent = typeof access === 'string' ? access.slice(0, 200) : '';
    a.hidden = !a.textContent;
    show('approved');
  }

  // Resolves to the state shown. Exported for the tests.
  function check() {
    if (!ticket) { seq++; show('nolink'); return Promise.resolve('nolink'); }
    show('loading');
    var mine = ++seq;
    var t = ticket, f = frag, viaLink = fromLink;
    var auth = { id: t.id, token: t.token };
    return T.post('/api/requests/status', auth).then(function (res) {
      if (mine !== seq) return 'stale';
      var d = res.data || {};
      if (res.status === 404) { T.forgetTicket(f); show('missing'); return 'missing'; }
      if (res.status === 429) { show('busy'); return 'busy'; }
      if (res.status !== 200) { show('error'); return 'error'; }
      // The server knows this ticket, so it is worth keeping. Saved only now, never before an answer.
      if (viaLink && d.state !== 'picked_up') T.saveTicket(f);
      if (d.state === 'pending') { show('pending'); return 'pending'; }
      if (d.state === 'denied') {
        var note = typeof d.note === 'string' ? d.note.trim().slice(0, 200) : '';
        show('denied', note ? ' Note from ' + owner + ': “' + note + '”' : '');
        return 'denied';
      }
      if (d.state === 'picked_up') { T.forgetTicket(f); show('picked_up'); return 'picked_up'; }
      if (d.state === 'approved') {
        return T.openSealed(d.sealed, t.key, t.id).then(function (creds) {
          if (mine !== seq) return 'stale'; // never show (or ack) a login for a link no longer open
          showCreds(creds, d.access);
          // Only now, with the login on screen, tell the server it was picked up.
          return new Promise(function (resolve) { setTimeout(resolve, 0); }).then(function () {
            // A new link opened in that gap: leave this one unacknowledged so it can still be picked up.
            if (mine !== seq) return null;
            return T.post('/api/requests/ack', auth);
          }).then(function (ack) {
            if (!ack) return 'stale';
            if (ack.status === 204) T.forgetTicket(f);
            return 'approved';
          });
        }, function () {
          if (mine !== seq) return 'stale';
          show('locked');
          return 'locked';
        });
      }
      show('error');
      return 'error';
    });
  }

  // Reads the ticket from the address, or from this browser's copy when the address has none.
  function read() {
    var hash = location.hash.replace(/^#/, '');
    fromLink = !!hash;
    frag = hash || T.loadTicket() || '';
    ticket = T.decodeFragment(frag);
    window.HBKTicketPage.last = check();
  }

  function start() {
    if (!el('tk') || !T) return;
    el('tk-retry').addEventListener('click', function () { window.HBKTicketPage.last = check(); });
    // A new link pasted into the same tab: show that ticket, not the old one.
    window.addEventListener('hashchange', function () {
      el('tk-creds').hidden = true;
      el('tk-user').textContent = '';
      el('tk-pass').textContent = '';
      el('tk-server').textContent = '';
      read();
    });
    read();
  }

  window.HBKTicketPage = { check: check, last: null };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start);
  else start();
})();
