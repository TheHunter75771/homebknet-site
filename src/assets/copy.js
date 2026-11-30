/*
 * homebknet copy buttons, shared by every page.
 * A button with data-copy copies the [data-copy-value] next to it. Buttons stay hidden unless the
 * clipboard can actually work; if writing fails, the text is selected instead.
 */
(function () {
  'use strict';

  var RESET_MS = 2400;
  var doc = document;

  function canCopy() { return !!(navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext); }

  function bind(btn) {
    if (!btn || btn.getAttribute('data-copy-bound') || !canCopy()) return;
    var value = btn.parentElement && btn.parentElement.querySelector('[data-copy-value]');
    if (!value) return;
    btn.setAttribute('data-copy-bound', '1');
    btn.hidden = false;
    var label = btn.getAttribute('data-copy-label') || 'Address';
    var live = doc.getElementById('live');
    var reset = null;
    btn.addEventListener('click', function () {
      var text = value.textContent.trim();
      clearTimeout(reset);
      navigator.clipboard.writeText(text).then(function () {
        btn.setAttribute('data-copied', 'done');
        if (live) live.textContent = label + ' copied to your clipboard';
      }, function () {
        var sel = window.getSelection();
        var range = doc.createRange();
        range.selectNodeContents(value);
        sel.removeAllRanges();
        sel.addRange(range);
        btn.setAttribute('data-copied', 'selected');
        if (live) live.textContent = label + ' selected. Copy it from your device’s menu.';
      }).then(function () {
        reset = setTimeout(function () {
          btn.removeAttribute('data-copied');
          if (live) live.textContent = '';
        }, RESET_MS);
      });
    });
  }

  function bindAll(root) {
    Array.prototype.forEach.call((root || doc).querySelectorAll('[data-copy]'), bind);
  }

  window.HBKCopy = { bind: bind, bindAll: bindAll };
  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', function () { bindAll(); });
  else bindAll();
})();
