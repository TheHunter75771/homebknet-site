/*
 * homebknet /request: send an account request and hand back the private pickup link.
 * Needs ticket-core.js. The form ships disabled (it can't work without this script) and the
 * <noscript> note tells people to text instead.
 */
(function () {
  'use strict';

  var doc = document;
  var T = window.HBKTicket;
  var owner = doc.documentElement.getAttribute('data-owner') || 'the owner';

  var FIELDS = {
    name: 'rq-name', username: 'rq-user', contact: 'rq-contact', houseCode: 'rq-code', agree: 'rq-ok'
  };
  var MESSAGES = {
    name: { empty: 'Add your name, so ' + owner + ' knows who’s asking.',
      invalid: 'Use up to 60 characters, without < or >.' },
    username: { invalid: 'Use 2 to 32 lowercase letters, numbers, dots, dashes or underscores. Or leave it empty.' },
    contact: { invalid: 'Keep it under 100 characters: a phone number or an email.' },
    houseCode: { empty: 'Add the house code ' + owner + ' gave you.',
      wrong: 'That house code isn’t right. Check it with ' + owner + '.' },
    agree: { empty: 'Tick this box to send the request.' }
  };
  var GENERAL = {
    limit: 'No more requests can be sent from here today. Try again tomorrow, or text ' + owner + '.',
    network: 'Couldn’t reach the server. Check your connection and try again.',
    server: 'Something went wrong on our side. Try again in a few minutes, or text ' + owner + '.',
    crypto: 'This browser can’t make a private link. Try an up-to-date browser, or text ' + owner + '.',
    invalid: 'Something in the form wasn’t accepted. Check each field and try again.',
    origin: 'The server didn’t accept a request from this page. Open homebknet.us directly and try again, or text ' + owner + '.'
  };

  function el(id) { return doc.getElementById(id); }

  function clearErrors() {
    Object.keys(FIELDS).forEach(function (f) {
      var input = el(FIELDS[f]);
      var err = el(FIELDS[f] + '-err');
      if (input) input.removeAttribute('aria-invalid');
      if (err) { err.textContent = ''; err.hidden = true; }
    });
    var g = el('rq-err');
    g.textContent = '';
    g.hidden = true;
  }

  function fieldError(field, kind) {
    var input = el(FIELDS[field]);
    var err = el(FIELDS[field] + '-err');
    var msgs = MESSAGES[field] || {};
    if (!input || !err) return generalError('invalid');
    err.textContent = msgs[kind] || msgs.invalid || msgs.empty || GENERAL.invalid;
    err.hidden = false;
    input.setAttribute('aria-invalid', 'true');
    input.focus();
  }

  function generalError(kind) {
    var g = el('rq-err');
    g.textContent = GENERAL[kind] || GENERAL.server;
    g.hidden = false;
  }

  function values() {
    return {
      name: el('rq-name').value, username: el('rq-user').value, contact: el('rq-contact').value,
      houseCode: el('rq-code').value, agree: el('rq-ok').checked
    };
  }

  function busy(on) {
    var btn = el('rq-send');
    btn.disabled = on;
    btn.textContent = on ? 'Sending…' : 'Send request';
    el('rq-form').setAttribute('aria-busy', on ? 'true' : 'false');
  }

  // What the page does with the Worker's answer. Exported for the tests.
  function handle(res, keys) {
    if (res.status === 201 && res.data && typeof res.data.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(res.data.id)) {
      var ticket = { id: res.data.id, token: keys.token, key: keys.key };
      var frag = T.encodeFragment(ticket);
      T.saveTicket(frag);
      showDone(location.origin + '/ticket#' + frag);
      return 'sent';
    }
    if (res.status === 400) {
      var f = res.data && res.data.field;
      if (f && FIELDS[f]) fieldError(f, 'invalid'); else generalError('invalid');
      return 'invalid';
    }
    if (res.status === 403) {
      if (res.data && res.data.error === 'code') { fieldError('houseCode', 'wrong'); return 'code'; }
      generalError('origin');
      return 'origin';
    }
    if (res.status === 429) { generalError('limit'); return 'limit'; }
    if (res.status === 0) { generalError('network'); return 'network'; }
    generalError('server');
    return 'server';
  }

  function showDone(link) {
    el('rq-form').hidden = true;
    el('rq-link').textContent = link;
    el('rq-open').setAttribute('href', link);
    var done = el('rq-done');
    done.hidden = false;
    done.focus();
  }

  function submit(ev) {
    ev.preventDefault();
    if (el('rq-send').disabled) return null;
    clearErrors();
    var checked = T.checkRequest(values());
    if (!checked.body) { fieldError(checked.field, checked.error); return null; }
    busy(true);
    var keys;
    return T.makeRequestKeys().then(function (k) {
      keys = k;
      var body = checked.body;
      body.tokenHash = k.tokenHash;
      body.pubKey = k.pubKey;
      return T.post('/api/requests', body);
    }, function () {
      return { status: -1 };
    }).then(function (res) {
      if (res.status === -1) { generalError('crypto'); return 'crypto'; }
      return handle(res, keys);
    }).then(function (outcome) {
      if (outcome !== 'sent') busy(false);
      return outcome;
    });
  }

  function start() {
    var form = el('rq-form');
    if (!form || !T) return;
    form.addEventListener('submit', function (ev) { window.HBKRequest.last = submit(ev); });
    el('rq-fields').disabled = false;
  }

  window.HBKRequest = { handle: handle, last: null };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start);
  else start();
})();
