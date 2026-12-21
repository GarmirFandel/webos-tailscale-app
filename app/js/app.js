/*
 * Tailscale Manager UI: polls the Luna service and renders the state.
 * Rendering only touches the DOM when the generated HTML changes, so the
 * focused element survives the periodic refresh.
 */
(function () {
  'use strict';

  var POLL_MS = 5000;
  var POLL_FAST_MS = 2000;
  var HBCHANNEL_EXEC = 'luna://org.webosbrew.hbchannel.service/exec';
  var APP_MANAGER_LAUNCH = 'luna://com.webos.applicationManager/launch';
  var HBCHANNEL_ID = 'org.webosbrew.hbchannel';
  var KEY_EXPIRY_WARN_DAYS = 14;
  // Health messages nobody can act on from here: /etc is read-only on webOS
  // (DNS configuration), the kernel lacks some iptables targets, and the app
  // never accepts subnet routes (they would cut the TV off its own LAN).
  var WEBOS_HEALTH = /read-only file system|iptables|ip6tables|accept-routes/i;
  var ELEVATE_CMD = '/media/developer/apps/usr/palm/services/org.webosbrew.hbchannel.service/elevate-service com.github.garmirfandel.tailscale.service';

  var state = {
    info: null,
    status: null,
    statusError: null,
    actionError: null,
    // The service did not answer getInfo (cleared once it does).
    serviceError: null,
    // Account active before "Add another account": back to it if that login is abandoned.
    addFromId: null,
    busy: false,
    // Open overlay: null | 'peer' | 'login' | 'logout' | 'update' | 'settings'
    overlay: null,
    // Overlays below the open one ({ overlay, focusKey }), e.g. settings >
    // accounts > log out: closing one returns to the previous.
    stack: [],
    // Accounts on this TV: { currentId, profiles: [{ id, name, tailnet, current }] }
    profiles: null,
    // The login overlay saw a login address (it closes once the login is done).
    loginSawUrl: false,
    // Devices shown: 'all' | 'online' | 'exit'
    peerFilter: loadPref('peerFilter', 'all'),
    // Last ping in the device detail: { id, pending } | { id, result } | { id, error }
    ping: null,
    showQr: false,
    // Tailscale Manager's own update check (Homebrew Channel repository)
    app: null,
    // Versions offered: { loading } | { error } | { installed, latest, versions: [{ version, date, latest }] }
    versions: null,
    // Version waiting for confirmation
    pickVersion: null,
    // Action in progress, shown with a spinner: { key, label }
    pending: null,
    nameSaving: false,
    // Name dialog: 'login' | 'add' | 'rename'
    nameMode: null,
    detailId: null,
    // Element to focus again when the overlay closes.
    returnFocusKey: null,
    // checkUpdate result: { installed, latest, updateAvailable } or { error }
    update: null,
    updateAt: 0,
    // Install/update job from the service: { state, step, progress, error, version }
    job: null,
    // Service settings: { notify, lastCheck, scheduled }
    settings: null,
    // Root access being requested (true at launch until the automatic
    // attempt is over): a quiet note instead of the warning banner.
    elevating: true
  };
  var pollTimer = null;
  var jobTimer = null;
  var UPDATE_RECHECK_MS = 30 * 60 * 1000;

  var $ = function (id) { return document.getElementById(id); };

  function loadPref(key, def) {
    try { return localStorage.getItem('tsm.' + key) || def; } catch (e) { return def; }
  }
  function savePref(key, value) {
    try { localStorage.setItem('tsm.' + key, value); } catch (e) { /* not kept */ }
  }

  // --- Icons: 24x24 line drawings made of straight lines and circle arcs
  // (exact geometry, no free-hand curves). ---

  // Gear: one closed outline, 8 teeth (inner radius 7.2, tips 9.6), and a hub.
  function gearPath() {
    var pts = [];
    for (var i = 0; i < 8; i++) {
      var a = i * 45;
      [[7.2, a - 14], [9.6, a - 8], [9.6, a + 8], [7.2, a + 14]].forEach(function (p) {
        var t = p[1] * Math.PI / 180;
        pts.push((12 + p[0] * Math.cos(t)).toFixed(2) + ' ' + (12 + p[0] * Math.sin(t)).toFixed(2));
      });
    }
    return 'M' + pts.join(' L') + ' Z M15 12 A3 3 0 1 1 9 12 A3 3 0 1 1 15 12';
  }

  var ICONS = {
    // Power: 270 degree arc (radius 7, open at the top) and a bar.
    power: 'M7.05 7.05 A7 7 0 1 0 16.95 7.05 M12 3 V12',
    download: 'M12 4 V15 M7 10 L12 15 L17 10 M5 20 H19',
    play: 'M8 5 L19 12 L8 19 Z',
    // Circular arrow: 315 degree arc, arrowhead at 45 degrees to its tangent.
    refresh: 'M19 12 A7 7 0 1 1 16.95 7.05 M16.95 3.05 V7.05 H12.95',
    external: 'M14 4 H20 V10 M20 4 L11 13 M18 14 V19 H5 V6 H10',
    close: 'M6 6 L18 18 M18 6 L6 18',
    login: 'M14 4 H19 V20 H14 M4 12 H14 M10 8 L14 12 L10 16',
    logout: 'M10 4 H5 V20 H10 M9 12 H20 M16 8 L20 12 L16 16',
    settings: gearPath(),
    pulse: 'M3 12 H7 L10 5 L14 19 L17 12 H21',
    plus: 'M12 5 V19 M5 12 H19',
    check: 'M5 12 L10 17 L19 7',
    chevron: 'M9 5 L16 12 L9 19',
    back: 'M19 12 H5 M11 6 L5 12 L11 18',
    qr: 'M4 4 H10 V10 H4 Z M14 4 H20 V10 H14 Z M4 14 H10 V20 H4 Z M14 14 H16 V16 H14 Z M18 18 H20 V20 H18 Z'
  };

  var BUTTON_ICONS = {
    install: 'download', update: 'download', 'start-daemon': 'play',
    connect: 'power', disconnect: 'power', login: 'login',
    'exit-use': 'external', 'exit-stop': 'close', settings: 'settings',
    'check-updates': 'refresh', logout: 'logout', 'logout-confirm': 'logout',
    'open-hbc': 'download', ping: 'pulse', qr: 'qr',
    'add-account': 'plus', reauth: 'refresh'
  };

  function icon(name, cls) {
    return ICONS[name] ? '<svg class="icon' + (cls ? ' ' + cls : '') + '" viewBox="0 0 24 24"><path d="' + ICONS[name] + '"/></svg>' : '';
  }

  // --- Formatting ---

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

  function formatDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleDateString('en-GB', { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function formatBytes(n) {
    if (!n) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return (n / Math.pow(1024, i)).toFixed(i ? 1 : 0) + ' ' + units[i];
  }

  function ipv4(node) { return (node.ips || []).filter(function (ip) { return ip.indexOf(':') < 0; })[0] || ''; }
  function ipv6(node) { return (node.ips || []).filter(function (ip) { return ip.indexOf(':') >= 0; })[0] || ''; }

  function connectionText(p) {
    if (!p.online) return '—';
    if (p.curAddr) return 'Direct (' + p.curAddr + ')';
    if (p.relay) return 'Relayed via DERP ' + p.relay.toUpperCase();
    return '—';
  }

  function findPeer(id) {
    var peers = state.status ? state.status.peers : [];
    return peers.filter(function (p) { return p.id === id; })[0] || null;
  }

  // Replaces innerHTML only when it actually changed.
  function setHtml(el, html) {
    if (el.__html !== html) { el.innerHTML = html; el.__html = html; }
  }

  // Spinning circle, in place of an icon while something is in progress.
  function spinner(cls) {
    return '<span class="spinner' + (cls ? ' ' + cls : '') + '"></span>';
  }

  // The action in progress: { key, label }. Its control shows the spinner and
  // keeps the focus (it is not disabled like the other buttons meanwhile).
  function isPending(key) {
    return !!(state.pending && state.pending.key === key);
  }

  function button(key, label, cls, disabled, extra) {
    var pending = isPending(key);
    return '<button class="btn ' + (cls || '') + ' focusable" data-key="' + key + '" data-action="' + key + '"' +
      (disabled && !pending ? ' disabled' : '') + (extra || '') + '>' +
      (pending ? spinner() + esc(state.pending.label) : icon(BUTTON_ICONS[key]) + esc(label)) + '</button>';
  }

  // Logged in = any state except NeedsLogin/NoState.
  function loggedIn() {
    var b = state.statusError ? null : backend();
    return b === 'Running' || b === 'Starting' || b === 'Stopped' || b === 'NeedsMachineAuth';
  }

  function daysUntil(iso) {
    return (new Date(iso).getTime() - Date.now()) / 86400000;
  }

  function kvList(rows) {
    return '<dl class="kv">' + rows.filter(function (r) { return r; }).map(function (r) {
      return '<dt>' + esc(r[0]) + '</dt><dd' + (r[2] ? ' class="mono"' : '') + '>' + esc(r[1]) + '</dd>';
    }).join('') + '</dl>';
  }

  function isRoot() {
    return !!(state.info && state.info.elevated);
  }

  function canWrite() {
    return isRoot() && !state.busy && !state.statusError;
  }

  // Tailscale binaries missing: known only once checkUpdate answered as root
  // (without root the service is jailed and cannot see them).
  function notInstalled() {
    return !!(state.update && !state.update.error && state.update.root && !state.update.installed);
  }

  function versionText() {
    var u = state.update;
    var v = (u && u.installed) || (state.status && (state.status.version || '').split('-')[0]) || '';
    if (!v) return '—';
    if (!u || u.error) return v;
    return u.updateAvailable ? v + ' · ' + u.latest + ' available' : v + ' · up to date';
  }

  // --- Rendering ---

  var STATES = {
    Running: ['Connected', 'state-good'],
    Starting: ['Connecting…', 'state-warn'],
    Stopped: ['Disconnected', 'state-muted'],
    NeedsLogin: ['Login required', 'state-warn'],
    NeedsMachineAuth: ['Waiting for admin approval', 'state-warn'],
    NoState: ['Starting…', 'state-muted']
  };

  function backend() { return state.status ? state.status.backendState : null; }

  // Connected / connecting / disconnected: a switch that also says the state.
  // Any other state: a plain label.
  function renderState() {
    var label, cls;
    if (notInstalled()) { label = 'Not installed'; cls = 'state-muted'; }
    else if (state.statusError) { label = 'Not running'; cls = 'state-bad'; }
    else if (!state.status) { label = 'Loading…'; cls = 'state-muted'; }
    else {
      var s = STATES[backend()] || [backend(), 'state-muted'];
      label = s[0]; cls = s[1];
    }
    var b = state.statusError ? null : backend();
    var html;
    if (b === 'Running' || b === 'Starting' || b === 'Stopped') {
      var pending = isPending('conn-toggle') || isPending('connect');
      var on = pending ? state.pending.on : b !== 'Stopped';
      if (pending) { label = state.pending.label; cls = 'state-warn'; }
      var spin = pending || b === 'Starting';
      html = '<button class="conn focusable ' + cls + '" role="switch" aria-checked="' + on +
        '" data-key="conn-toggle" data-action="conn-toggle"' + (canWrite() || pending ? '' : ' disabled') + '>' + esc(label) +
        '<span class="switch' + (on ? ' on' : '') + '"><span class="knob">' + (spin ? spinner() : '') + '</span></span></button>';
    } else {
      html = '<div class="state ' + cls + '"><span class="state-dot"></span>' + esc(label) + '</div>';
    }
    setHtml($('state-box'), html);
  }

  function renderBanner() {
    if (!$('app-version').textContent && state.info && state.info.serviceVersion) {
      $('app-version').textContent = 'v' + state.info.serviceVersion;
    }
    var noRoot = !!(state.info && !state.info.elevated);
    $('topnote').hidden = !(noRoot && state.elevating);
    var banner = $('banner');
    if (noRoot && !state.elevating) {
      banner.hidden = false;
      setHtml(banner,
        '<span>The service has no root access, so Tailscale can only be viewed, not controlled.</span>' +
        button('elevate', 'Grant root access', 'btn-primary'));
    } else {
      banner.hidden = true;
    }
  }

  function renderSelf() {
    var st = state.status;
    var title, html;
    if (notInstalled()) {
      title = '<h2>Not installed</h2>';
      html = '<p class="muted">Install the latest stable version of Tailscale from pkgs.tailscale.com. ' +
        'It starts automatically with the TV.</p>';
    } else if (state.statusError) {
      title = '<h2>Tailscale</h2>';
      html = '<p class="muted">' + esc(state.statusError) + '</p>' + kvList([['Version', versionText()]]);
    } else if (!st || !st.self) {
      title = '<h2>…</h2>';
      html = '';
    } else {
      var self = st.self;
      var exit = findPeer(st.exitNodeId);
      title = '<h2>' + esc(self.hostName) + '</h2><div class="subtitle">This TV</div>';
      html = kvList([
        ['IPv4', ipv4(self) || '—', true],
        ['IPv6', ipv6(self) || '—', true],
        ['DNS name', self.dnsName || '—'],
        ['Tailnet', st.tailnet.name || '—'],
        ['Exit node', exit ? exit.hostName + (exit.mullvad && exit.location ? ' (' + exit.location + ')' : '') : 'None'],
        ['Version', versionText()]
      ]);
    }
    setHtml($('self-title'), title);
    setHtml($('self-body'), html);

    var warnings = [];
    if (st && st.self && !state.statusError && !notInstalled()) {
      if (st.self.keyExpiry) {
        var days = daysUntil(st.self.keyExpiry);
        if (days < 0) warnings.push('The key of this TV has expired: log in again to reconnect.');
        else if (days < KEY_EXPIRY_WARN_DAYS) {
          warnings.push('The key of this TV expires ' + (days < 1 ? 'today' : 'in ' + Math.ceil(days) + ' days') +
            '. Renew it, or turn off key expiry for this TV in the Tailscale admin console.');
        }
      }
      (st.health || []).filter(function (h) { return !WEBOS_HEALTH.test(h); })
        .slice(0, 2).forEach(function (h) { warnings.push(h); });
    }
    var warn = $('self-warn');
    warn.hidden = !warnings.length;
    setHtml(warn, warnings.map(function (w) { return '<p>' + esc(w) + '</p>'; }).join(''));
  }

  function toggle(key, label, desc, on, disabled, alert) {
    return '<button class="toggle focusable" role="switch" aria-checked="' + !!on + '" data-key="' + key +
      '" data-action="' + key + '"' + (disabled ? ' disabled' : '') + '><span class="toggle-text">' +
      '<span class="toggle-label">' + esc(label) + '</span>' +
      '<span class="toggle-desc' + (alert ? ' alert' : '') + '">' + esc(desc) + '</span></span>' +
      '<span class="switch' + (on ? ' on' : '') + '"><span class="knob"></span></span></button>';
  }

  function updateText(installed, u) {
    if (!installed) return '—';
    if (!u || u.error || !u.latest) return installed;
    return u.updateAvailable ? installed + ' · ' + u.latest + ' available' : installed + ' · up to date';
  }

  function appVersion() {
    return (state.app && state.app.installed) || (state.info && state.info.serviceVersion) || '';
  }

  function currentProfile() {
    var p = state.profiles;
    return p ? p.profiles.filter(function (x) { return x.current; })[0] || null : null;
  }

  function accountCount() { return state.profiles ? state.profiles.profiles.length : 0; }

  // Selected row: a check on the left; the others keep the same empty space.
  function checkSlot(on) {
    return '<span class="check-slot">' + (on ? icon('check', 'check') : '') + '</span>';
  }

  function accountRow(p, w, isDefault) {
    var letter = (p.displayName || p.name || '?').charAt(0).toUpperCase();
    var pending = isPending('profile-' + p.id);
    var desc = pending ? state.pending.label : (p.tailnet && p.tailnet !== p.name ? p.tailnet : '');
    return '<button class="toggle account focusable" data-key="profile-' + esc(p.id) + '" data-action="profile" data-id="' +
      esc(p.id) + '"' + (w || p.current || pending ? '' : ' disabled') + (isDefault ? ' data-default' : '') + '>' +
      (pending ? '<span class="check-slot">' + spinner('check') + '</span>' : checkSlot(p.current)) + '<span class="avatar' +
      (p.current ? ' current' : '') + '">' + esc(letter) +
      '</span><span class="toggle-text"><span class="toggle-label">' + esc(p.name) + '</span>' +
      (desc ? '<span class="toggle-desc">' + esc(desc) + '</span>' : '') +
      '</span></button>';
  }

  // After a logout, when other accounts are on the TV.
  function renderSwitch() {
    if (state.overlay !== 'switch-account') return;
    var w = canWrite() || backend() === 'NeedsLogin';
    var others = state.profiles ? state.profiles.profiles.filter(function (p) {
      return !p.current && p.id !== state.loggedOutId;
    }) : [];
    $('switch-text').textContent = 'You logged out of ' + (state.loggedOutName || 'your account') +
      '. Use another account on this TV, or log in later.';
    setHtml($('switch-list'), others.map(function (p, i) { return accountRow(p, w, i === 0); }).join(''));
  }

  function renderAccounts() {
    if (state.overlay !== 'accounts') return;
    var w = canWrite();
    var list = state.profiles ? state.profiles.profiles : [];
    setHtml($('accounts-list'), list.length ? list.map(function (p, i) {
      return accountRow(p, w, p.current || (!currentProfile() && i === 0));
    }).join('') : '<p class="note">No account on this TV yet.</p>');

    var buttons = button('add-account', 'Add another account', '', !w);
    if (loggedIn()) buttons += button('reauth', 'Reauthenticate', '', !w) + button('logout', 'Log out', 'btn-danger', !w);
    setHtml($('accounts-buttons'), buttons);
    $('accounts-note').textContent = state.actionError ||
      (list.length > 1 ? 'Switching takes a few seconds; each account keeps its own settings, exit node included.' : '');
  }

  function renderVersions() {
    if (state.overlay !== 'versions') return;
    var v = state.versions;
    var root = isRoot() && !state.busy;
    var html = '';
    if (!v || v.loading) html = '<p class="note">' + spinner() + 'Loading the versions…</p>';
    else if (v.error) html = '<p class="note">Cannot load the versions: ' + esc(v.error) + '</p>';
    else {
      var installed = (state.update && state.update.installed) || v.installed;
      html = v.versions.map(function (x, i) {
        var cur = x.version === installed;
        var tags = (x.latest ? '<span class="tag tag-strong version-tag">Latest</span>' : '');
        return '<button class="toggle account focusable" data-key="version-' + esc(x.version) + '" data-action="pick-version" data-version="' +
          esc(x.version) + '"' + (root ? '' : ' disabled') + (cur || (!installed && i === 0) ? ' data-default' : '') +
          '>' + checkSlot(cur) + '<span class="toggle-text"><span class="toggle-label">Tailscale ' + esc(x.version) + tags + '</span>' +
          (x.date ? '<span class="toggle-desc">Released ' + esc(formatDate(x.date)) + '</span>' : '') +
          '</span></button>';
      }).join('');
    }
    setHtml($('versions-list'), html);
    $('versions-note').textContent = state.actionError || 'The latest patch of each recent stable version, from pkgs.tailscale.com.';
  }

  function renderVersionConfirm() {
    if (state.overlay !== 'version-confirm') return;
    var v = state.pickVersion;
    var latest = state.versions && state.versions.latest;
    var older = latest && v !== latest;
    $('version-confirm-title').textContent = 'Install Tailscale ' + v + '?';
    $('version-confirm-text').textContent = older
      ? 'This replaces the installed version with an older one, without the security fixes of ' + latest +
        '. Tailscale is offline for a few seconds; if ' + v + ' does not start, the current version is restored. ' +
        'You will not be notified about ' + latest + ' again, only about newer versions.'
      : 'Tailscale is offline for a few seconds while it restarts.';
    setHtml($('version-confirm-buttons'),
      button('close-overlay', 'Cancel', '', false, ' data-default') +
      button('install-version', 'Install ' + v, older ? 'btn-danger' : 'btn-primary'));
  }

  function renderSettings() {
    if (state.overlay !== 'settings') return;
    var root = isRoot() && !state.busy;
    var w = canWrite();
    var s = state.settings || {};
    var html = '';
    if (!notInstalled() && !state.statusError) {
      var cur = currentProfile();
      html += '<button class="toggle focusable" data-key="accounts" data-action="accounts" data-default><span class="toggle-text">' +
        '<span class="toggle-label">Accounts</span><span class="toggle-desc">' +
        esc(cur ? cur.name + (accountCount() > 1 ? ' · ' + accountCount() + ' accounts on this TV' : '') : 'Not logged in') +
        '</span></span>' + icon('chevron', 'chevron') + '</button>';
    }
    if (state.status && state.status.self && !state.statusError && loggedIn()) {
      html += '<button class="toggle focusable" data-key="device-name" data-action="rename"><span class="toggle-text">' +
        '<span class="toggle-label">Device name</span><span class="toggle-desc">' + esc(state.status.self.hostName) +
        ' · the name of this TV in the tailnet</span></span>' + icon('chevron', 'chevron') + '</button>';
    }
    if (!notInstalled() && state.update && state.update.installed) {
      html += '<button class="toggle focusable" data-key="versions" data-action="versions"><span class="toggle-text">' +
        '<span class="toggle-label">Tailscale version</span><span class="toggle-desc">' +
        esc(state.update.installed) + ' installed · choose another version</span></span>' + icon('chevron', 'chevron') + '</button>';
    }
    if (s.bootStart !== null && s.bootStart !== undefined) {
      html += toggle('toggle-boot', 'Start with the TV', 'Tailscale starts by itself when the TV turns on.', s.bootStart, !root);
    }
    html += toggle('toggle-notify', 'Update notifications',
      'A TV notification when Tailscale or this app has a new version.', s.notify, !root);
    setHtml($('settings-toggles'), html);

    var buttons = button('check-updates', 'Check for updates', '', state.busy);
    if (state.app && state.app.updateAvailable) buttons += button('open-hbc', 'Homebrew Channel');
    setHtml($('settings-buttons'), buttons);

    var installed = state.update && state.update.installed;
    setHtml($('settings-info'), (state.actionError ? '<p class="error">' + esc(state.actionError) + '</p>' : '') + kvList([
      ['Tailscale Manager', updateText(appVersion(), state.app)],
      ['Tailscale', notInstalled() ? 'Not installed' : updateText(installed, state.update)],
      ['Last check', s.lastCheck ? timeAgo(s.lastCheck) : 'Never']
    ]) + '<p class="legal">Unofficial app, not affiliated with Tailscale Inc. ' +
      'Tailscale is a registered trademark of Tailscale Inc.</p>');
  }

  function renderActions() {
    var w = canWrite();
    var b = state.statusError ? null : backend();
    var root = isRoot() && !state.busy;
    var html = '';
    if (notInstalled()) html += button('install', 'Install Tailscale', 'btn-primary', !root);
    else if (state.statusError && state.update && state.update.installed &&
             !(state.job && state.job.state === 'running')) {
      html += button('start-daemon', 'Start Tailscale', 'btn-primary', !root);
    }
    if (state.update && state.update.updateAvailable) {
      html += button('update', 'Update to ' + state.update.latest, 'btn-primary', !root);
    }
    if (state.status && !state.statusError && state.status.exitNodeId) html += button('exit-stop', 'Stop using exit node', '', !w);
    if (state.app && state.app.updateAvailable) {
      html += button('open-hbc', 'Get Tailscale Manager ' + state.app.latest);
    }
    setHtml($('actions'), html);

    var err = $('error');
    var text = state.actionError || state.serviceError;
    err.hidden = !text;
    err.textContent = text || '';
  }

  function peerTags(p) {
    var tags = [];
    if (p.exitNode) tags.push(['Exit node · in use', true]);
    else if (p.exitNodeOption) tags.push(['Exit node', false]);
    // Connection type, known only while traffic flows.
    if (p.online && p.active) tags.push([p.curAddr ? 'Direct' : 'Relay' + (p.relay ? ' · ' + p.relay.toUpperCase() : ''), false]);
    (p.tags || []).forEach(function (t) { tags.push([t.replace(/^tag:/, ''), false]); });
    return tags;
  }

  function renderTags(tags) {
    if (!tags.length) return '';
    return '<span class="tags">' + tags.map(function (t) {
      return '<span class="tag' + (t[1] ? ' tag-strong' : '') + '">' + esc(t[0]) + '</span>';
    }).join('') + '</span>';
  }

  // Disconnected or logged out: the devices make way for the one action.
  function renderPeersOff() {
    var b = state.statusError ? null : backend();
    var off = b === 'Stopped' || b === 'NeedsLogin' || b === 'NeedsMachineAuth';
    $('peers-off').hidden = !off;
    $('peer-grid').hidden = off;
    if (!off) return false;
    $('peer-count').textContent = '';
    setHtml($('peer-filter'), '');
    var w = canWrite();
    var tailnet = state.status && state.status.tailnet ? state.status.tailnet.name : '';
    setHtml($('peers-off'), b === 'NeedsMachineAuth'
      ? icon('login', 'big-icon') + '<h2>Waiting for approval</h2><p>Approve this TV in the Tailscale admin console ' +
        '(Machines page). It connects by itself once approved.</p>'
      : b === 'Stopped'
      ? icon('power', 'big-icon') + '<h2>Not connected</h2><p>Connect again to talk to the other devices in ' +
        (tailnet ? 'the <b>' + esc(tailnet) + '</b> tailnet' : 'your tailnet') + '.</p>' +
        button('connect', 'Connect', 'btn-primary', !w)
      : icon('login', 'big-icon') + '<h2>Log in to Tailscale</h2><p>Log in with your phone to add this TV to your tailnet.</p>' +
        button('login', 'Log in', 'btn-primary', !w));
    return true;
  }

  function renderPeers() {
    if (renderPeersOff()) return;
    var st = state.status;
    var everyone = st && !state.statusError ? st.peers : [];
    // Mullvad exit nodes (hundreds) get their own filter, by location.
    var mullvad = everyone.filter(function (p) { return p.mullvad; }).sort(function (a, b) {
      return (a.location || a.hostName) < (b.location || b.hostName) ? -1 : 1;
    });
    var peers = everyone.filter(function (p) { return !p.mullvad; });
    var online = peers.filter(function (p) { return p.online; }).length;
    $('peer-count').textContent = peers.length ? '· ' + online + ' of ' + peers.length + ' online' : '';

    var f = state.peerFilter;
    if (f === 'mullvad' && !mullvad.length) f = 'all';
    var chips = [['all', 'All'], ['online', 'Online'], ['exit', 'Exit nodes']];
    if (mullvad.length) chips.push(['mullvad', 'Mullvad · ' + mullvad.length]);
    setHtml($('peer-filter'), everyone.length ? chips.map(function (c) {
      return '<button class="chip focusable' + (f === c[0] ? ' selected' : '') + '" data-key="filter-' + c[0] +
        '" data-action="filter" data-filter="' + c[0] + '">' + c[1] + '</button>';
    }).join('') : '');
    var shown = f === 'mullvad' ? mullvad : peers.filter(function (p) {
      return f === 'online' ? p.online : f === 'exit' ? p.exitNodeOption : true;
    });

    var html;
    if (!everyone.length) {
      html = '<p class="empty">' + (st ? 'No other devices in this tailnet.' : '') + '</p>';
    } else if (!shown.length) {
      html = '<p class="empty">' + (f === 'online' ? 'No device is online.' : 'No device offers itself as exit node.') + '</p>';
    } else {
      html = shown.map(function (p) {
        return '<button class="peer focusable' + (p.online ? '' : ' offline') + '" data-key="peer-' + esc(p.id) +
          '" data-action="peer" data-id="' + esc(p.id) + '">' +
          '<span class="peer-head"><span class="dot' + (p.online ? ' on' : '') + '"></span>' +
          '<span class="peer-name">' + esc(p.hostName) + '</span></span>' +
          '<span class="peer-meta"><span class="mono">' + esc(ipv4(p)) + '</span><br>' + esc((p.mullvad && p.location) || p.os || '?') + ' · ' +
          (p.online ? 'Online' : 'Last seen ' + esc(timeAgo(p.lastSeen) || 'never')) + '</span>' +
          renderTags(peerTags(p)) +
          '</button>';
      }).join('');
    }
    setHtml($('peer-grid'), html);
  }

  function renderPeerDetail() {
    var p = state.overlay === 'peer' ? findPeer(state.detailId) : null;
    if (state.overlay === 'peer' && !p) { state.overlay = null; return; } // device left the tailnet

    if (!p) return;
    var routes = (p.routes || []).filter(function (r) { return r !== '0.0.0.0/0' && r !== '::/0'; });
    var expiry = p.keyExpiry ? formatDate(p.keyExpiry) : 'Never';
    setHtml($('peer-detail'),
      '<div class="detail-head"><span class="dot' + (p.online ? ' on' : '') + '"></span><h2>' + esc(p.hostName) + '</h2>' +
      (p.exitNode ? '<span class="tag tag-strong">Exit node · in use</span>' : '') + '</div>' +
      kvList([
        ['Status', p.online ? 'Online' : 'Offline · last seen ' + (timeAgo(p.lastSeen) || 'never')],
        ['IPv4', ipv4(p) || '—', true],
        ['IPv6', ipv6(p) || '—', true],
        ['DNS name', p.dnsName || '—'],
        p.location ? ['Location', p.location] : null,
        ['OS', p.os || '—'],
        ['Connection', connectionText(p)],
        (p.rxBytes || p.txBytes) ? ['Traffic', '↓ ' + formatBytes(p.rxBytes) + ' · ↑ ' + formatBytes(p.txBytes)] : null,
        routes.length ? ['Subnet routes', routes.join(', '), true] : null,
        p.tags && p.tags.length ? ['Tags', p.tags.join(', ')] : null,
        ['Key expiry', expiry],
        p.created ? ['Added', formatDate(p.created)] : null
      ]) +
      (p.exitNodeOption && !p.exitNode
        ? '<p class="note">As exit node, all internet traffic from this TV goes through ' + esc(p.hostName) +
          '. Devices on your home network can still reach the TV.</p>'
        : '') + pingLine(p));

    var ip = ipv4(p) || ipv6(p);
    $('peer-qr-box').hidden = !(state.showQr && ip);
    if (state.showQr && ip) {
      renderQr($('peer-qr'), ip);
      $('peer-qr-text').textContent = ip;
    }

    var w = canWrite();
    var pinging = state.ping && state.ping.id === p.id && state.ping.pending;
    var buttons = '';
    if (p.exitNode) buttons += button('exit-stop', 'Stop using as exit node', 'btn-primary', !w, ' data-default');
    else if (p.exitNodeOption) buttons += button('exit-use', 'Use as exit node', 'btn-primary', !w || !p.online, ' data-default');
    if (pinging) state.pending = { key: 'ping', label: 'Pinging…' };
    buttons += button('ping', 'Ping', '', !p.online || !!state.statusError || pinging);
    if (pinging) state.pending = null;
    buttons += button('qr', state.showQr ? 'Hide QR code' : 'QR code', '', !ip);
    buttons += button('close-overlay', 'Close', '', false, p.exitNodeOption ? '' : ' data-default');
    setHtml($('peer-buttons'), buttons);
  }

  function pingLine(p) {
    var pg = state.ping;
    if (!pg || pg.id !== p.id || pg.pending) return '';
    if (pg.error) return '<p class="ping error">Ping failed: ' + esc(pg.error) + '</p>';
    var r = pg.result;
    var how = r.endpoint ? 'direct (' + r.endpoint + ')' : 'relayed via DERP' + (r.derp ? ' ' + r.derp.toUpperCase() : '');
    return '<p class="ping">Ping: ' + r.latencyMs + ' ms · ' + esc(how) + '</p>';
  }

  // QR code as an SVG path, regenerated only when the URL changes.
  function renderQr(box, url) {
    if (box.__url === url) return;
    box.__url = url;
    box.hidden = !url;
    if (!url) { box.innerHTML = ''; return; }
    var qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    var n = qr.getModuleCount();
    var d = '';
    for (var r = 0; r < n; r++) {
      for (var c = 0; c < n; c++) {
        if (qr.isDark(r, c)) d += 'M' + c + ' ' + r + 'h1v1h-1z';
      }
    }
    box.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + n + ' ' + n +
      '" shape-rendering="crispEdges"><path fill="#000" d="' + d + '"/></svg>';
  }

  function renderJob() {
    var job = state.job || { state: 'running', step: 'Starting…' };
    var running = job.state === 'running';
    var installing = job.installing;
    $('update-title').textContent = job.state === 'error'
      ? (installing ? 'Installation failed' : 'Update failed')
      : (installing ? 'Installing Tailscale' : 'Updating Tailscale') + (job.version ? ' ' + job.version : '');
    $('update-step').textContent = job.state === 'error' ? job.error : (job.step || '');
    $('update-step').className = job.state === 'error' ? 'error' : 'muted';
    var hasBar = running && typeof job.progress === 'number';
    $('update-progress').hidden = !hasBar;
    if (hasBar) $('update-bar').style.width = Math.round(job.progress * 100) + '%';
    $('update-note').hidden = !running;
    setHtml($('update-buttons'), running ? '' : button('close-overlay', 'Close', 'btn-primary', false, ' data-default'));
  }

  function renderOverlays() {
    renderPeerDetail();
    if (state.overlay === 'login') {
      var url = state.status && state.status.authURL;
      setHtml($('login-url'), url ? esc(url) : spinner() + 'Waiting for the login address…');
      renderQr($('login-qr'), url || '');
    }
    if (state.overlay === 'update') renderJob();
    renderSettings();
    renderAccounts();
    renderSwitch();
    renderVersions();
    $('name-overlay').hidden = state.overlay !== 'name';
    renderVersionConfirm();
    $('versions-overlay').hidden = state.overlay !== 'versions';
    $('version-confirm-overlay').hidden = state.overlay !== 'version-confirm';
    $('switch-overlay').hidden = state.overlay !== 'switch-account';
    $('settings-overlay').hidden = state.overlay !== 'settings';
    $('accounts-overlay').hidden = state.overlay !== 'accounts';
    $('update-overlay').hidden = state.overlay !== 'update';
    $('peer-overlay').hidden = state.overlay !== 'peer';
    $('login-overlay').hidden = state.overlay !== 'login';
    $('logout-overlay').hidden = state.overlay !== 'logout';
  }

  function isVisible(el) {
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && !el.disabled;
  }

  // Keeps the focus on the same logical element across re-renders, and
  // inside the open overlay (if any).
  function restoreFocus(preferredKey) {
    var overlay = document.querySelector('.overlay:not([hidden])');
    var scope = overlay || document;
    if (preferredKey) {
      var el = scope.querySelector('.focusable[data-key="' + preferredKey + '"]');
      if (el && isVisible(el)) { el.focus({ preventScroll: true }); return; }
    }
    var active = document.activeElement;
    if (active && active !== document.body && scope.contains(active) && isVisible(active)) return;
    if (overlay) {
      var def = overlay.querySelector('.focusable[data-default]');
      if (def && isVisible(def)) { def.focus({ preventScroll: true }); return; }
    }
    Nav.focusFirst();
  }

  function render(preferredKey) {
    var focusedKey = preferredKey ||
      (document.activeElement && document.activeElement.getAttribute('data-key'));
    renderState();
    renderBanner();
    renderSelf();
    renderActions();
    renderPeers();
    renderOverlays();
    restoreFocus(focusedKey);
  }

  // --- Overlays ---

  function openOverlay(name, extra) {
    var key = document.activeElement && document.activeElement.getAttribute('data-key');
    // Settings and accounts stay underneath what they open.
    if (/^(settings|accounts|versions)$/.test(state.overlay || '')) state.stack.push({ overlay: state.overlay, focusKey: key });
    else { state.stack = []; state.returnFocusKey = key; }
    state.overlay = name;
    if (name === 'login') state.loginSawUrl = false;
    for (var k in extra) state[k] = extra[k];
    render('__none__'); // let restoreFocus pick the overlay's default button
  }

  // The login of "Add another account" was abandoned: the TV sits on a new,
  // empty account. Go back to the one it was using.
  function abandonedLogin() {
    var id = state.addFromId;
    state.addFromId = null;
    var b = backend();
    if (!id || b === 'Running' || b === 'Starting' || b === 'NeedsMachineAuth') return;
    return runPending({ key: 'login', label: 'Back to your account…' }, function () {
      return Luna.service('switchProfile', { id: id }).then(function () {
        return waitFor(function () {
          return state.profiles && state.profiles.currentId === id && backend() !== 'Starting' && backend() !== 'NoState';
        }, 15000);
      });
    });
  }

  function closeOverlay() {
    if (state.overlay === 'login') { state.overlay = null; state.stack = []; render(state.returnFocusKey); return abandonedLogin(); }
    var prev = state.stack.pop();
    if (prev) {
      state.overlay = prev.overlay;
      render(prev.focusKey || '__none__');
      return;
    }
    state.overlay = null;
    state.detailId = null;
    render(state.returnFocusKey);
  }

  // --- Data ---

  function loadInfo() {
    return Luna.service('getInfo').then(function (res) { state.info = res; state.serviceError = null; })
      .catch(function (err) { state.info = null; state.serviceError = 'Service error: ' + err.message; });
  }

  function loadSettings() {
    return Luna.service('getSettings').then(function (res) { state.settings = res; })
      .catch(function () { state.settings = null; });
  }

  function loadStatus() {
    return Luna.service('status').then(function (res) {
      state.status = res;
      state.statusError = null;
      // Done once the login address went away and the TV is connected
      // (a re-authentication starts while already connected).
      if (state.overlay === 'login') {
        if (res.authURL) state.loginSawUrl = true;
        // Logged in: connected, or waiting for an admin to approve the TV.
        else if (state.loginSawUrl && (res.backendState === 'Running' || res.backendState === 'NeedsMachineAuth')) {
          state.overlay = null; state.stack = []; state.addFromId = null;
        }
      }
    }).catch(function (err) {
      state.statusError = err.message;
    });
  }

  // Installed vs latest version. Cheap for the service (it caches the
  // release index), but it runs the tailscale binary: not on every poll.
  function loadUpdate(force) {
    state.updateAt = Date.now();
    return Luna.service('checkUpdate', { force: !!force })
      .then(function (res) { state.update = res; })
      .catch(function (err) {
        state.update = { error: err.message, installed: state.update && state.update.installed };
      });
  }

  function loadProfiles() {
    return Luna.service('profiles').then(function (res) { state.profiles = res; })
      .catch(function () { /* tailscaled not running: keep the last list */ });
  }

  function loadAppUpdate(force) {
    return Luna.service('checkAppUpdate', { force: !!force })
      .then(function (res) { state.app = res; })
      .catch(function () { /* offline or no repository: nothing to show */ });
  }

  function updateDue() {
    return !state.update || Date.now() - state.updateAt > UPDATE_RECHECK_MS;
  }

  function refresh(forceUpdateCheck) {
    clearTimeout(pollTimer);
    var tasks = [loadInfo(), loadStatus(), loadSettings(), loadProfiles()];
    if (forceUpdateCheck === true || updateDue()) {
      tasks.push(loadUpdate(forceUpdateCheck === true));
      tasks.push(loadAppUpdate(forceUpdateCheck === true));
    }
    return Promise.all(tasks).then(function () {
      render();
      var fast = state.overlay === 'login' || state.overlay === 'peer' || state.overlay === 'accounts';
      if (!document.hidden) pollTimer = setTimeout(refresh, fast ? POLL_FAST_MS : POLL_MS);
    });
  }

  // --- Install / update job ---

  function pollJob() {
    clearTimeout(jobTimer);
    return Luna.service('updateStatus').then(function (res) {
      var installing = state.job && state.job.installing;
      state.job = res.job;
      state.job.installing = installing;
      if (res.job.state === 'running') {
        if (state.overlay !== 'update') openOverlay('update');
        else render();
        jobTimer = setTimeout(pollJob, 1000);
      } else if (state.overlay === 'update') {
        // Finished: the installed version and the daemon state changed.
        return refresh(true);
      }
    }).catch(function (err) {
      state.job = { state: 'error', error: err.message };
      render();
    });
  }

  // --- Name of the TV in the tailnet: asked before a login, changeable later ---

  var NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

  function showNameError() {
    $('name-error').hidden = false;
    $('name-error').textContent = state.actionError;
    state.actionError = null;
    render('name-input');
  }

  function openName(mode) {
    state.nameMode = mode;
    var rename = mode === 'rename';
    $('name-title').textContent = rename ? 'Device name' : 'Name this TV';
    $('name-text').textContent = rename
      ? 'The name of this TV in your tailnet. The address (MagicDNS name) follows it, unless you renamed the TV in the Tailscale admin console.'
      : 'This is how the TV shows up in your tailnet. You can change it later in the settings.';
    $('name-save').textContent = rename ? 'Save' : 'Continue';
    $('name-error').hidden = true;
    var input = $('name-input');
    input.value = '';
    input.placeholder = 'Loading…';
    openOverlay('name');
    return Luna.service('getName').then(function (res) {
      if (state.overlay !== 'name' || input.value) return;
      input.value = rename ? (res.name || res.current || res.suggested) : res.suggested;
    }).catch(function () { /* the field stays empty: the user types a name */ })
      .then(function () { input.placeholder = 'living-room-tv'; });
  }

  function startJob(installing, version) {
    state.job = { state: 'running', step: 'Starting…', installing: installing, version: version };
    // The progress screen replaces whatever panel led here.
    state.overlay = null;
    state.stack = [];
    openOverlay('update');
    return Luna.service('startUpdate', version ? { version: version } : {}).then(pollJob).catch(function (err) {
      state.job = { state: 'error', error: err.message, installing: installing };
      render();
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

  // While busy the buttons are disabled and lose focus: afterwards focus
  // the button that replaced the one pressed.
  // runAction with a spinner on the control that started it.
  function runPending(pending, fn) {
    if (state.pending) return Promise.resolve();
    state.pending = pending;
    return runAction(fn).then(function () { state.pending = null; render(); });
  }

  // Refresh about every second until cond() holds (the change is visible), or ms.
  function waitFor(cond, ms) {
    var end = Date.now() + ms;
    function step() {
      return refresh().then(function () {
        if (cond() || Date.now() > end) return;
        return new Promise(function (r) { setTimeout(r, 1000); }).then(step);
      });
    }
    return new Promise(function (r) { setTimeout(r, 500); }).then(step);
  }

  function setExitNode(id) {
    var inOverlay = state.overlay === 'peer';
    var nextKey = inOverlay ? (id ? 'exit-stop' : 'exit-use') : 'settings';
    return runPending({ key: id ? 'exit-use' : 'exit-stop', label: id ? 'Connecting…' : 'Stopping…' }, function () {
      return Luna.service('setExitNode', { id: id }).then(function () {
        return waitFor(function () { return state.status && (state.status.exitNodeId || '') === (id || ''); }, 10000);
      });
    }).then(function () { render(nextKey); });
  }

  function setRunning(key, on) {
    return runPending({ key: key, label: on ? 'Connecting…' : 'Disconnecting…', on: on }, function () {
      return Luna.service('setRunning', { running: on }).then(function () {
        return waitFor(function () {
          var b = backend();
          return on ? b !== 'Starting' && b !== 'Stopped' : b === 'Stopped';
        }, 15000);
      });
    });
  }

  var ACTIONS = {
    connect: function () {
      return setRunning('connect', true).then(function () { render('conn-toggle'); });
    },
    'conn-toggle': function () {
      if (state.pending) return;
      var on = backend() === 'Stopped';
      return setRunning('conn-toggle', on)
        // Turned off: the big Connect button is the obvious next step.
        .then(function () { render(on ? 'conn-toggle' : 'connect'); });
    },
    accounts: function () { openOverlay('accounts'); },
    versions: function () {
      openOverlay('versions');
      if (state.versions && !state.versions.error && !state.versions.loading) return;
      state.versions = { loading: true };
      render('__none__');
      return Luna.service('listVersions')
        .then(function (res) { state.versions = res; })
        .catch(function (err) { state.versions = { error: err.message }; })
        // The list arrived after the panel opened: focus the installed version.
        .then(function () { render(state.update && state.update.installed ? 'version-' + state.update.installed : '__none__'); });
    },
    'pick-version': function (el) {
      var v = el.getAttribute('data-version');
      if (state.update && state.update.installed === v) return;
      state.pickVersion = v;
      openOverlay('version-confirm');
    },
    'install-version': function () { return startJob(true, state.pickVersion); },
    profile: function (el) {
      var id = el.getAttribute('data-id');
      if (state.profiles && state.profiles.currentId === id) return;
      var fromSwitch = state.overlay === 'switch-account';
      return runPending({ key: 'profile-' + id, label: 'Switching…' }, function () {
        return Luna.service('switchProfile', { id: id }).then(function () {
          return waitFor(function () {
            var b = backend();
            return state.profiles && state.profiles.currentId === id && b !== 'Starting' && b !== 'NoState';
          }, 15000);
        });
      })
        .then(function () {
          if (fromSwitch) { state.overlay = null; state.stack = []; render('conn-toggle'); }
          else render('profile-' + id);
        });
    },
    'add-account': function () { openName('add'); },
    rename: function () { openName('rename'); },
    'name-save': function () {
      var name = $('name-input').value.trim();
      var err = !name ? 'Enter a name.' : !NAME_RE.test(name)
        ? 'Use letters, digits and hyphens (up to 63), not starting or ending with a hyphen.' : '';
      $('name-error').hidden = !err;
      $('name-error').textContent = err;
      if (err) { render('name-input'); return; }
      if (state.nameSaving) return;
      var mode = state.nameMode;
      var btn = $('name-save'), btnLabel = btn.textContent;
      state.nameSaving = true;
      btn.innerHTML = spinner() + (mode === 'rename' ? 'Saving…' : 'Please wait…');
      function done() { state.nameSaving = false; btn.textContent = btnLabel; }
      if (mode === 'rename') {
        // Close only once the new name is in the TV card (it goes through Tailscale's servers).
        return runAction(function () {
          return Luna.service('setName', { name: name }).then(function () {
            return waitFor(function () {
              var me = state.status && state.status.self;
              return !!me && me.hostName.toLowerCase() === name.toLowerCase();
            }, 15000);
          });
        }).then(function () { done(); if (!state.actionError) closeOverlay(); else showNameError(); });
      }
      var cur = currentProfile();
      state.addFromId = mode === 'add' && cur ? cur.id : null;
      return runAction(function () {
        return Luna.service(mode === 'add' ? 'addProfile' : 'login', { name: name })
          .then(function () { openOverlay('login'); });
      }).then(function () { done(); if (state.overlay === 'name' && state.actionError) showNameError(); });
    },
    reauth: function () {
      return runAction(function () {
        return Luna.service('login').then(function () { openOverlay('login'); });
      });
    },
    login: function () { openName('login'); },
    'check-updates': function () {
      if (state.pending) return;
      state.pending = { key: 'check-updates', label: 'Checking…' };
      state.busy = true;
      state.actionError = null;
      render();
      return refresh(true).then(function () { state.busy = false; state.pending = null; render('check-updates'); });
    },
    settings: function () { openOverlay('settings'); },
    'open-hbc': function () {
      return Luna.call(APP_MANAGER_LAUNCH, { id: HBCHANNEL_ID })
        .catch(function (err) { state.actionError = 'Cannot open Homebrew Channel: ' + err.message; render(); });
    },
    filter: function (el) {
      state.peerFilter = el.getAttribute('data-filter');
      savePref('peerFilter', state.peerFilter);
      render('filter-' + state.peerFilter);
    },
    ping: function () {
      var p = findPeer(state.detailId);
      if (!p) return;
      var id = p.id;
      state.ping = { id: id, pending: true };
      render('ping');
      return Luna.service('ping', { ip: ipv4(p) || ipv6(p) })
        .then(function (res) { state.ping = { id: id, result: res }; })
        .catch(function (err) { state.ping = { id: id, error: err.message }; })
        .then(function () { render('ping'); });
    },
    qr: function () { state.showQr = !state.showQr; render('qr'); },
    install: function () { return startJob(true); },
    'toggle-notify': function () {
      var on = !(state.settings && state.settings.notify);
      return runAction(function () { return Luna.service('setSettings', { notify: on }); })
        .then(function () { render('toggle-notify'); });
    },
    'toggle-boot': function () {
      var on = !(state.settings && state.settings.bootStart);
      return runAction(function () { return Luna.service('setSettings', { bootStart: on }); })
        .then(function () { render('toggle-boot'); });
    },
    update: function () { return startJob(false); },
    'start-daemon': function () {
      return runAction(function () { return Luna.service('startDaemon'); })
        .then(function () { render('settings'); });
    },
    peer: function (el) { openOverlay('peer', { detailId: el.getAttribute('data-id'), ping: null, showQr: false }); },
    'exit-use': function () { return setExitNode(state.detailId); },
    'exit-stop': function () { return setExitNode(''); },
    logout: function () { openOverlay('logout'); },
    'logout-confirm': function () {
      var cur = currentProfile();
      state.loggedOutId = cur ? cur.id : null;
      state.loggedOutName = cur ? cur.name : '';
      state.overlay = null;
      state.stack = [];
      state.returnFocusKey = 'login';
      return runAction(function () { return Luna.service('logout'); })
        .then(function () {
          var others = state.profiles ? state.profiles.profiles.filter(function (p) {
            return !p.current && p.id !== state.loggedOutId;
          }) : [];
          if (others.length) {
            state.overlay = 'switch-account';
            render('__none__');
          } else {
            render('login');
          }
        });
    },
    'close-overlay': closeOverlay,
    // Straight back to the main screen, whatever opened this overlay.
    'close-all': function () {
      var wasLogin = state.overlay === 'login';
      state.stack = [];
      state.overlay = null;
      state.detailId = null;
      render(state.returnFocusKey);
      if (wasLogin) return abandonedLogin();
    },
    elevate: function () { return elevate(); }
  };

  // Root access through Homebrew Channel's elevate-service. Every install or
  // update of the app resets it, so the app also asks for it by itself.
  function elevate() {
    state.elevating = true;
    return runAction(function () {
      return Luna.call(HBCHANNEL_EXEC, { command: ELEVATE_CMD })
        // The new permissions only apply to a fresh service process.
        .then(function () { return Luna.service('restart').catch(function () {}); })
        .then(function () {
          // Re-check what is installed, now that the service can see it.
          state.update = null;
          return delay(1500);
        });
    }).then(function () {
      state.elevating = false;
      render();
    });
  }

  // Once per launch: if it fails (e.g. no Homebrew Channel), the banner stays
  // with its manual button and the error.
  function autoElevate() {
    if (!state.info || state.info.elevated) {
      state.elevating = false;
      render();
      return Promise.resolve();
    }
    return elevate().then(function () {
      if (state.info && !state.info.elevated && !state.actionError) {
        state.actionError = 'Could not get root access automatically.';
        render();
      }
    });
  }

  document.addEventListener('click', function (e) {
    var el = e.target.closest && e.target.closest('[data-action]');
    if (el && !el.disabled && ACTIONS[el.getAttribute('data-action')]) {
      ACTIONS[el.getAttribute('data-action')](el);
    }
  });

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refresh();
    else clearTimeout(pollTimer);
  });

  window.App = {
    // Back key: close the open overlay first; otherwise nav.js exits the app.
    onBack: function () {
      // An install/update cannot be cancelled: keep its screen until it ends.
      if (state.overlay === 'update' && state.job && state.job.state === 'running') return true;
      if (state.overlay) { closeOverlay(); return true; }
      return false;
    }
  };

  // The app's own version, from appinfo.json (XHR: fetch() cannot read
  // file:// URLs on the TV). Falls back to the service's version.
  function showAppVersion() {
    var xhr = new XMLHttpRequest();
    xhr.onload = function () {
      try {
        var v = JSON.parse(xhr.responseText).version;
        if (v) $('app-version').textContent = 'v' + v;
      } catch (e) { /* keep the fallback */ }
    };
    xhr.open('GET', 'appinfo.json');
    xhr.send();
  }

  // Opened from the update notification: re-check and focus Update.
  function handleLaunch(params) {
    if (!params || params.action !== 'update') return;
    if (state.overlay && !(state.overlay === 'update' && state.job && state.job.state === 'running')) {
      state.overlay = null;
    }
    refresh(true).then(function () { render('update'); });
  }

  function parseLaunchParams() {
    try { return JSON.parse((window.PalmSystem && PalmSystem.launchParams) || '{}'); } catch (e) { return {}; }
  }

  // The app was already running and got launched again (e.g. from a notification).
  document.addEventListener('webOSRelaunch', function (e) { handleLaunch(e.detail || parseLaunchParams()); });

  // A job may still be running if the app was closed and reopened.
  $('settings-btn').innerHTML = icon('settings');
  Array.prototype.forEach.call(document.querySelectorAll('[data-icon]'), function (el) {
    el.innerHTML = icon(el.getAttribute('data-icon'));
  });
  showAppVersion();
  refresh().then(autoElevate).then(function () {
    handleLaunch(parseLaunchParams());
    return Luna.service('updateStatus').then(function (res) {
      if (res.job && res.job.state === 'running') pollJob();
    }).catch(function () {});
  });
})();
