/*
 * Tailscale Manager UI: polls the Luna service and renders the state.
 * Rendering only touches the DOM when the generated HTML changes, so the
 * focused element survives the periodic refresh.
 */
(function () {
  'use strict';

  var POLL_MS = 5000;
  var POLL_LOGIN_MS = 2000;
  var HBCHANNEL_EXEC = 'luna://org.webosbrew.hbchannel.service/exec';
  var ELEVATE_CMD = '/media/developer/apps/usr/palm/services/org.webosbrew.hbchannel.service/elevate-service com.garmirfandel.tailscale.service';

  var state = {
    info: null,
    status: null,
    statusError: null,
    actionError: null,
    busy: false,
    loginRequested: false
  };
  var pollTimer = null;

  var $ = function (id) { return document.getElementById(id); };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function timeAgo(iso) {
    if (!iso) return '';
    var sec = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
    if (sec < 90) return 'just now';
    var min = sec / 60;
    if (min < 60) return Math.round(min) + ' min ago';
    var h = min / 60;
    if (h < 36) return Math.round(h) + ' h ago';
    return Math.round(h / 24) + ' days ago';
  }

  function ipv4(node) { return (node.ips || []).filter(function (ip) { return ip.indexOf(':') < 0; })[0] || ''; }
  function ipv6(node) { return (node.ips || []).filter(function (ip) { return ip.indexOf(':') >= 0; })[0] || ''; }

  // Replaces innerHTML only when it actually changed.
  function setHtml(el, html) {
    if (el.__html !== html) { el.innerHTML = html; el.__html = html; }
  }

  // --- Rendering ---

  var STATES = {
    Running: ['Connected', 'pill-good'],
    Starting: ['Connecting…', 'pill-warn'],
    Stopped: ['Disconnected', 'pill-muted'],
    NeedsLogin: ['Login required', 'pill-warn'],
    NeedsMachineAuth: ['Waiting for admin approval', 'pill-warn'],
    NoState: ['Starting…', 'pill-muted']
  };

  function backend() { return state.status ? state.status.backendState : null; }

  function renderPill() {
    var label, cls;
    if (state.statusError) { label = 'Daemon not reachable'; cls = 'pill-bad'; }
    else if (!state.status) { label = 'Loading…'; cls = 'pill-muted'; }
    else {
      var s = STATES[backend()] || [backend(), 'pill-muted'];
      label = s[0]; cls = s[1];
    }
    var pill = $('state-pill');
    pill.textContent = label;
    pill.className = 'pill ' + cls;
  }

  function renderBanner() {
    var banner = $('banner');
    if (state.info && !state.info.elevated) {
      banner.hidden = false;
      setHtml(banner,
        '<span>The service has no root access, so Tailscale can only be viewed, not controlled.</span>' +
        '<button class="btn btn-primary focusable" data-key="elevate" data-action="elevate">Grant root access</button>');
    } else {
      banner.hidden = true;
    }
  }

  function renderSelf() {
    var st = state.status;
    var html;
    if (state.statusError) {
      html = '<h2>tailscaled</h2><p class="muted">' + esc(state.statusError) + '</p>';
    } else if (!st || !st.self) {
      html = '<h2>…</h2>';
    } else {
      var self = st.self;
      var rows = [
        ['IPv4', ipv4(self) || '—'],
        ['IPv6', ipv6(self) || '—'],
        ['DNS name', self.dnsName || '—'],
        ['Tailnet', st.tailnet.name || '—'],
        ['Version', (st.version || '').split('-')[0] || '—']
      ];
      html = '<h2>' + esc(self.hostName) + '</h2><span class="muted">This TV</span>' +
        '<dl class="kv">' + rows.map(function (r) {
          return '<dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + '</dd>';
        }).join('') + '</dl>';
    }
    setHtml($('self-card'), html);
  }

  function button(key, label, cls, disabled) {
    return '<button class="btn ' + cls + ' focusable" data-key="' + key + '" data-action="' + key + '"' +
      (disabled ? ' disabled' : '') + '>' + esc(label) + '</button>';
  }

  function renderActions() {
    var canWrite = !!(state.info && state.info.elevated) && !state.busy && !state.statusError;
    var b = backend();
    var html = '';
    if (b === 'Running' || b === 'Starting') html += button('disconnect', 'Disconnect', 'btn-danger', !canWrite);
    else if (b === 'Stopped') html += button('connect', 'Connect', 'btn-primary', !canWrite);
    else if (b === 'NeedsLogin') html += button('login', 'Log in', 'btn-primary', !canWrite);
    html += button('refresh', 'Refresh', '', state.busy);
    setHtml($('actions'), html);

    var err = $('error');
    err.hidden = !state.actionError;
    err.textContent = state.actionError || '';
  }

  function renderPeers() {
    var st = state.status;
    var peers = st && !state.statusError ? st.peers : [];
    var online = peers.filter(function (p) { return p.online; }).length;
    $('peer-count').textContent = peers.length ? '(' + online + ' of ' + peers.length + ' online)' : '';

    var html;
    if (!peers.length) {
      html = '<p class="empty">' + (st ? 'No other devices in this tailnet.' : '') + '</p>';
    } else {
      html = peers.map(function (p) {
        var tags = [];
        if (p.exitNode) tags.push('Exit node in use');
        else if (p.exitNodeOption) tags.push('Exit node');
        if (p.online && p.active) tags.push(p.curAddr ? 'Direct' : 'Relayed' + (p.relay ? ' (' + p.relay + ')' : ''));
        return '<div class="peer focusable' + (p.online ? '' : ' offline') + '" tabindex="0" data-key="peer-' + esc(p.id) + '">' +
          '<div class="peer-head"><span class="dot' + (p.online ? ' on' : '') + '"></span>' +
          '<span class="peer-name">' + esc(p.hostName) + '</span></div>' +
          '<div class="peer-meta">' + esc(ipv4(p)) + ' · ' + esc(p.os || '?') + '<br>' +
          (p.online ? 'Online' : 'Last seen ' + esc(timeAgo(p.lastSeen) || 'never')) + '</div>' +
          tags.map(function (t) { return '<span class="tag">' + esc(t) + '</span>'; }).join('') +
          '</div>';
      }).join('');
    }
    setHtml($('peer-grid'), html);
  }

  function renderLogin() {
    var st = state.status;
    var show = state.loginRequested && !!st;
    var overlay = $('login-overlay');
    var wasHidden = overlay.hidden;
    overlay.hidden = !show;
    if (show) {
      $('login-url').textContent = st.authURL || 'Waiting for the login address…';
      if (wasHidden) Nav.focusKey('login-close');
    }
  }

  function render() {
    var focusedKey = document.activeElement && document.activeElement.getAttribute('data-key');
    renderPill();
    renderBanner();
    renderSelf();
    renderActions();
    renderPeers();
    renderLogin();
    // Restore focus if the focused element was re-created or disappeared.
    if (!focusedKey || !Nav.focusKey(focusedKey)) {
      if (!document.activeElement || document.activeElement === document.body) Nav.focusFirst();
    }
  }

  // --- Data ---

  function loadInfo() {
    return Luna.service('getInfo').then(function (res) { state.info = res; })
      .catch(function (err) { state.info = null; state.actionError = 'Service error: ' + err.message; });
  }

  function loadStatus() {
    return Luna.service('status').then(function (res) {
      state.status = res;
      state.statusError = null;
      if (state.loginRequested && res.backendState === 'Running') state.loginRequested = false;
    }).catch(function (err) {
      state.statusError = err.message;
    });
  }

  function refresh() {
    clearTimeout(pollTimer);
    return Promise.all([loadInfo(), loadStatus()]).then(function () {
      render();
      if (!document.hidden) pollTimer = setTimeout(refresh, state.loginRequested ? POLL_LOGIN_MS : POLL_MS);
    });
  }

  // --- Actions ---

  function runAction(fn) {
    state.busy = true;
    state.actionError = null;
    render();
    return Promise.resolve().then(fn)
      .catch(function (err) { state.actionError = err.message; })
      .then(function () { state.busy = false; return refresh(); });
  }

  var ACTIONS = {
    connect: function () { return runAction(function () { return Luna.service('setRunning', { running: true }); }); },
    disconnect: function () { return runAction(function () { return Luna.service('setRunning', { running: false }); }); },
    login: function () {
      return runAction(function () {
        return Luna.service('login').then(function () { state.loginRequested = true; });
      });
    },
    refresh: function () { return runAction(function () {}); },
    elevate: function () {
      return runAction(function () {
        return Luna.call(HBCHANNEL_EXEC, { command: ELEVATE_CMD })
          // The new permissions only apply to a fresh service process.
          .then(function () { return Luna.service('restart').catch(function () {}); })
          .then(function () { return delay(1500); });
      });
    }
  };

  document.addEventListener('click', function (e) {
    var el = e.target.closest && e.target.closest('[data-action]');
    if (el && !el.disabled && ACTIONS[el.getAttribute('data-action')]) {
      ACTIONS[el.getAttribute('data-action')]();
    }
  });

  $('login-close').addEventListener('click', function () {
    state.loginRequested = false;
    render();
  });

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refresh();
    else clearTimeout(pollTimer);
  });

  window.App = {
    // Back key: close the login overlay first; otherwise let nav.js exit.
    onBack: function () {
      if (state.loginRequested) { state.loginRequested = false; render(); return true; }
      return false;
    }
  };

  refresh();
})();
