/*
 * Spatial navigation for the TV remote: arrow keys move the focus to the
 * nearest `.focusable` element in that direction; OK (Enter) clicks the
 * focused button natively. The Magic Remote pointer focuses on hover.
 */
(function () {
  'use strict';

  var KEYS = { 37: 'left', 38: 'up', 39: 'right', 40: 'down' };
  var KEY_BACK = 461;

  function isVisible(el) {
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !el.disabled;
  }

  // Inside an open overlay only its own elements are reachable.
  function candidates() {
    var scope = document.querySelector('.overlay:not([hidden])') || document;
    return Array.prototype.filter.call(scope.querySelectorAll('.focusable'), isVisible);
  }

  function focusEl(el) {
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    // A scrolling panel: on its first or last control, show its top or its
    // end too (text there cannot take the focus).
    var box = el.closest('.overlay-box');
    if (box && box.scrollHeight > box.clientHeight) {
      var list = candidates();
      if (el === list[list.length - 1]) box.scrollTop = box.scrollHeight;
      // Not hidden under the title row, which stays on top.
      var head = box.querySelector('.overlay-head');
      if (head && head.contains(el)) box.scrollTop = 0;
      else if (head) {
        var hidden = head.getBoundingClientRect().bottom + 12 - el.getBoundingClientRect().top;
        if (hidden > 0) box.scrollTop -= hidden;
      }
    }
  }

  function move(dir) {
    var list = candidates();
    var cur = document.activeElement;
    if (list.indexOf(cur) < 0) { focusEl(list[0]); return; }

    var a = cur.getBoundingClientRect();
    var acx = a.left + a.width / 2, acy = a.top + a.height / 2;
    var best = null, bestScore = Infinity;

    list.forEach(function (el) {
      if (el === cur) return;
      var b = el.getBoundingClientRect();
      var bcx = b.left + b.width / 2, bcy = b.top + b.height / 2;
      var gap, offset;
      switch (dir) {
        case 'left':  if (b.right > a.left + 2) return;  gap = a.left - b.right;  offset = Math.abs(bcy - acy); break;
        case 'right': if (b.left < a.right - 2) return;  gap = b.left - a.right;  offset = Math.abs(bcy - acy); break;
        case 'up':    if (b.bottom > a.top + 2) return;  gap = a.top - b.bottom;  offset = Math.abs(bcx - acx); break;
        case 'down':  if (b.top < a.bottom - 2) return;  gap = b.top - a.bottom;  offset = Math.abs(bcx - acx); break;
      }
      var score = gap + offset * 2;
      if (score < bestScore) { bestScore = score; best = el; }
    });

    if (best) focusEl(best);
  }

  document.addEventListener('keydown', function (e) {
    var dir = KEYS[e.keyCode];
    // In a text field left/right move the cursor.
    var typing = document.activeElement && document.activeElement.tagName === 'INPUT';
    if (typing && (dir === 'left' || dir === 'right')) return;
    if (dir) {
      e.preventDefault();
      move(dir);
    } else if (e.keyCode === KEY_BACK) {
      e.preventDefault();
      if (window.App && window.App.onBack && window.App.onBack()) return;
      if (window.PalmSystem && window.PalmSystem.platformBack) window.PalmSystem.platformBack();
      else window.close();
    }
  });

  // A pointer click on empty space would blur the focused element and leave
  // the arrow keys with nothing to start from: keep the current focus.
  document.addEventListener('mousedown', function (e) {
    if (!(e.target.closest && e.target.closest('.focusable'))) e.preventDefault();
  });

  document.addEventListener('mouseover', function (e) {
    var el = e.target.closest && e.target.closest('.focusable');
    if (el && el !== document.activeElement) el.focus({ preventScroll: true });
  });

  window.Nav = {
    focusFirst: function () { focusEl(candidates()[0]); },
    focusKey: function (key) {
      var el = document.querySelector('.focusable[data-key="' + key + '"]');
      if (el && isVisible(el)) { el.focus({ preventScroll: true }); return true; }
      return false;
    }
  };
})();
