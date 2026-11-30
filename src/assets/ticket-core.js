/*
 * homebknet ticket core: the shared logic behind /request and /ticket. No DOM in here.
 *
 * Contract v1, C1 and C2 (see the account requests plan):
 * - On submit the browser makes a 32-byte secret token and an ECDH P-256 key pair.
 * - It sends only tokenHash (hex SHA-256 of the token) and pubKey (base64url of the raw 65-byte key).
 * - The pickup link is /ticket#<base64url JSON {v:1, i:id, t:token, k:{d,x,y}}>. The part after "#"
 *   never leaves the browser: it is not sent in requests, and this file never logs it.
 * - The login comes back sealed to pubKey: ephemeral ECDH P-256, HKDF-SHA-256 (32 zero bytes of salt,
 *   info "homebknet-ticket-v1"), AES-256-GCM with the request id as additional data.
 */
(function (root) {
  'use strict';

  var INFO = 'homebknet-ticket-v1';
  var STORE_KEY = 'homebknet-ticket';
  var TIMEOUT_MS = 15000;
  var CURVE = { name: 'ECDH', namedCurve: 'P-256' };

  function subtle() {
    var c = root.crypto;
    if (!c || !c.subtle || !c.getRandomValues) throw new Error('nocrypto');
    return c.subtle;
  }

  function utf8(s) { return new TextEncoder().encode(s); }
  function fromUtf8(b) { return new TextDecoder('utf-8', { fatal: true }).decode(b); }

  // ---- base64url, no padding ---------------------------------------------------
  function b64u(bytes) {
    var u = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
    var s = '';
    for (var i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function unb64u(str) {
    if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str) || str.length % 4 === 1) throw new Error('b64');
    var s = str.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function hex(bytes) {
    var u = new Uint8Array(bytes);
    var s = '';
    for (var i = 0; i < u.length; i++) s += (u[i] < 16 ? '0' : '') + u[i].toString(16);
    return s;
  }

  // ---- the pickup link -----------------------------------------------------------
  function isStr(v) { return typeof v === 'string' && v.length > 0 && v.length <= 200; }

  function encodeFragment(t) {
    return b64u(utf8(JSON.stringify({ v: 1, i: t.id, t: t.token, k: { d: t.key.d, x: t.key.x, y: t.key.y } })));
  }

  // Returns {id, token, key:{d,x,y}} or null for anything that is not a v1 ticket.
  function decodeFragment(frag) {
    try {
      var s = String(frag || '').replace(/^#/, '').trim();
      if (!s || s.length > 2000) return null;
      var o = JSON.parse(fromUtf8(unb64u(s)));
      if (!o || o.v !== 1 || !isStr(o.i) || !isStr(o.t) || !o.k) return null;
      if (!isStr(o.k.d) || !isStr(o.k.x) || !isStr(o.k.y)) return null;
      if (!/^[A-Za-z0-9_-]+$/.test(o.i) || unb64u(o.t).length !== 32) return null;
      return { id: o.i, token: o.t, key: { d: o.k.d, x: o.k.x, y: o.k.y } };
    } catch (e) {
      return null;
    }
  }

  function ticketUrl(origin, t) { return origin.replace(/\/+$/, '') + '/ticket#' + encodeFragment(t); }

  // ---- keys for a new request ----------------------------------------------------
  // Resolves to {token, tokenHash, pubKey, key:{d,x,y}}. Only tokenHash and pubKey go to the server.
  function makeRequestKeys() {
    var s = subtle();
    var token = root.crypto.getRandomValues(new Uint8Array(32));
    return Promise.all([
      s.digest('SHA-256', token),
      s.generateKey(CURVE, true, ['deriveBits'])
    ]).then(function (r) {
      var pair = r[1];
      return Promise.all([s.exportKey('raw', pair.publicKey), s.exportKey('jwk', pair.privateKey)]).then(function (k) {
        var raw = new Uint8Array(k[0]);
        if (raw.length !== 65 || raw[0] !== 4) throw new Error('key');
        return { token: b64u(token), tokenHash: hex(r[0]), pubKey: b64u(raw), key: { d: k[1].d, x: k[1].x, y: k[1].y } };
      });
    });
  }

  // ---- open the sealed login -------------------------------------------------------
  // Resolves to {username, password, server}; rejects if anything does not check out.
  function openSealed(sealed, key, id) {
    var s;
    try {
      s = subtle();
      if (!sealed || sealed.v !== 1) throw new Error('sealed');
      var epk = unb64u(sealed.epk);
      var iv = unb64u(sealed.iv);
      var ct = unb64u(sealed.ct);
      if (epk.length !== 65 || epk[0] !== 4 || iv.length !== 12 || ct.length < 17) throw new Error('sealed');
    } catch (e) {
      return Promise.reject(e);
    }
    var jwk = { kty: 'EC', crv: 'P-256', d: key.d, x: key.x, y: key.y, ext: true };
    return Promise.all([
      s.importKey('jwk', jwk, CURVE, false, ['deriveBits']),
      s.importKey('raw', epk, CURVE, false, [])
    ]).then(function (k) {
      return s.deriveBits({ name: 'ECDH', public: k[1] }, k[0], 256);
    }).then(function (bits) {
      return s.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    }).then(function (hk) {
      return s.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: utf8(INFO) },
        hk, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    }).then(function (aes) {
      return s.decrypt({ name: 'AES-GCM', iv: iv, additionalData: utf8(id), tagLength: 128 }, aes, ct);
    }).then(function (pt) {
      var o = JSON.parse(fromUtf8(new Uint8Array(pt)));
      if (!o || typeof o.username !== 'string' || typeof o.password !== 'string' || typeof o.server !== 'string') throw new Error('payload');
      return { username: o.username, password: o.password, server: o.server };
    });
  }

  // ---- the request API (same origin) ---------------------------------------------
  // Resolves to {status, data}; status 0 means the network failed or timed out.
  function post(path, body, fetchImpl) {
    var f = fetchImpl || root.fetch;
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, TIMEOUT_MS);
    return Promise.resolve().then(function () {
      return f(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
        credentials: 'same-origin',
        referrerPolicy: 'no-referrer',
        signal: ctrl ? ctrl.signal : undefined
      });
    }).then(function (res) {
      if (res.status === 204) return { status: 204, data: null };
      return res.json().then(function (d) { return { status: res.status, data: d }; }, function () { return { status: res.status, data: null }; });
    }, function () {
      return { status: 0, data: null };
    }).then(function (r) { clearTimeout(timer); return r; });
  }

  // ---- this browser's copy of the link -------------------------------------------
  function storage() { try { return root.localStorage || null; } catch (e) { return null; } }
  function saveTicket(frag) { try { var s = storage(); if (s) s.setItem(STORE_KEY, frag); return !!s; } catch (e) { return false; } }
  function loadTicket() { try { var s = storage(); return s ? s.getItem(STORE_KEY) : null; } catch (e) { return null; } }
  function forgetTicket(frag) {
    // Only ever removes this browser's copy when it is the same ticket, so a stale link can't wipe a good one.
    try { var s = storage(); if (s && frag && s.getItem(STORE_KEY) === frag) s.removeItem(STORE_KEY); } catch (e) { /* nothing to do */ }
  }

  // ---- the form, checked the same way the Worker checks it ----------------------
  var CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
  // Returns {body} ready to send, or {field, error} for the first field that is wrong.
  function checkRequest(f) {
    var name = String(f.name || '').trim();
    var username = String(f.username || '').trim().toLowerCase();
    var contact = String(f.contact || '').trim();
    var houseCode = String(f.houseCode || '').trim();
    if (!name) return { field: 'name', error: 'empty' };
    if (name.length > 60 || CONTROL.test(name) || /[<>]/.test(name)) return { field: 'name', error: 'invalid' };
    if (username && !/^[a-z0-9._-]{2,32}$/.test(username)) return { field: 'username', error: 'invalid' };
    if (contact.length > 100 || CONTROL.test(contact)) return { field: 'contact', error: 'invalid' };
    if (!houseCode) return { field: 'houseCode', error: 'empty' };
    if (f.agree !== true) return { field: 'agree', error: 'empty' };
    var body = { name: name, houseCode: houseCode, agree: true };
    if (username) body.username = username;
    if (contact) body.contact = contact;
    return { body: body };
  }

  root.HBKTicket = {
    b64u: b64u, unb64u: unb64u, hex: hex,
    encodeFragment: encodeFragment, decodeFragment: decodeFragment, ticketUrl: ticketUrl,
    makeRequestKeys: makeRequestKeys, openSealed: openSealed, post: post,
    saveTicket: saveTicket, loadTicket: loadTicket, forgetTicket: forgetTicket,
    checkRequest: checkRequest
  };
})(typeof window !== 'undefined' ? window : globalThis);
