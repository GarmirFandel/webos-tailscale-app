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
  var t = I18N.t;
  var th = I18N.html;

  function loadPref(key, def) {
    try { return localStorage.getItem('tsm.' + key) || def; } catch (e) { return def; }
  }
  function savePref(key, value) {
    try { localStorage.setItem('tsm.' + key, value); } catch (e) { /* not kept */ }
  }

  // --- Language: 'auto' (the TV's menu language) or a code of I18N.NAMES.
  // Kept by the app (it works without root) and copied to the service, for
  // the notifications. ---

  function languageChoice() {
    return loadPref('lang', '') || (state.settings && state.settings.language) || 'auto';
  }

  function tvLanguage() {
    return (state.info && state.info.tvLocale) || navigator.language || 'en';
  }

  // Returns true when the language changed.
  function applyLanguage() {
    var c = languageChoice();
    // Until the service tells the TV's language: the one used last time.
    var code = c !== 'auto' ? c : state.info && state.info.tvLocale ? state.info.tvLocale : loadPref('lastLang', '') || tvLanguage();
    var changed = I18N.set(code);
    if (changed) savePref('lastLang', I18N.lang);
    return changed;
  }

  // The service keeps its own copy (it writes the notifications).
  var languageSynced = false;
  function syncLanguage() {
    var mine = loadPref('lang', '');
    var s = state.settings;
    if (!s || !s.language) return;
    // First launch after a reinstall: take the service's choice back.
    if (!mine) { if (s.language !== 'auto') savePref('lang', s.language); return; }
    if (mine !== s.language && isRoot() && !languageSynced) {
      languageSynced = true;
      Luna.service('setSettings', { language: mine }).then(function (res) { state.settings = res; })
        .catch(function () { languageSynced = false; });
    }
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
    // Triangle with an exclamation mark (the dot: a zero-length line, round cap).
    warning: 'M12 3 L22 20 H2 Z M12 9 V14 M12 17 V17',
    back: 'M19 12 H5 M11 6 L5 12 L11 18',
    qr: 'M4 4 H10 V10 H4 Z M14 4 H20 V10 H14 Z M4 14 H10 V20 H4 Z M14 14 H16 V16 H14 Z M18 18 H20 V20 H18 Z'
  };

  var BUTTON_ICONS = {
    install: 'download', update: 'download', 'start-daemon': 'play',
    connect: 'power', disconnect: 'power', login: 'login',
    'exit-use': 'external', 'exit-stop': 'close', settings: 'settings',
    'check-updates': 'refresh', logout: 'logout', 'logout-confirm': 'logout',
    'open-hbc': 'download', ping: 'pulse', qr: 'qr',
    'add-account': 'plus', reauth: 'refresh', recheck: 'check'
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
    if (sec < 90) return t('just now');
    var min = sec / 60;
    if (min < 60) return t('{n} min ago', { n: Math.round(min) });
    var h = min / 60;
    if (h < 36) return t('{n} h ago', { n: Math.round(h) });
    return t('{n} days ago', { n: Math.round(h / 24) });
  }

  function formatDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleDateString(I18N.lang === 'en' ? 'en-GB' : I18N.lang, { year: 'numeric', month: 'short', day: 'numeric' });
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
    if (p.curAddr) return t('Direct ({addr})', { addr: p.curAddr });
    if (p.relay) return t('Relayed via DERP {r}', { r: p.relay.toUpperCase() });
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
    return v || '—';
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
    if (notInstalled()) { label = t('Not installed'); cls = 'state-muted'; }
    else if (state.statusError) { label = t('Not running'); cls = 'state-bad'; }
    else if (!state.status) { label = t('Loading…'); cls = 'state-muted'; }
    else {
      var s = STATES[backend()] || [backend(), 'state-muted'];
      label = t(s[0]); cls = s[1];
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
        '<span>' + esc(t('The service has no root access, so Tailscale can only be viewed, not controlled.')) + '</span>' +
        button('elevate', t('Grant root access'), 'btn-primary'));
    } else {
      banner.hidden = true;
    }
  }

  function renderSelf() {
    var st = state.status;
    var title, html;
    if (notInstalled()) {
      title = '<h2>' + esc(t('Not installed')) + '</h2>';
      html = '<p class="muted">' + esc(t('Install the latest stable version of Tailscale from pkgs.tailscale.com. It starts automatically with the TV.')) + '</p>';
    } else if (state.statusError) {
      title = '<h2>Tailscale</h2>';
      html = '<p class="muted">' + esc(state.statusError) + '</p>' + kvList([[t('Version'), versionText()]]);
    } else if (!st || !st.self) {
      title = '<h2>…</h2>';
      html = '';
    } else {
      var self = st.self;
      var exit = findPeer(st.exitNodeId);
      title = '<h2>' + esc(self.hostName) + '</h2><div class="subtitle">' + esc(t('This TV')) + '</div>';
      html = kvList([
        ['IPv4', ipv4(self) || '—', true],
        ['IPv6', ipv6(self) || '—', true],
        [t('DNS name'), self.dnsName || '—'],
        [t('Tailnet'), st.tailnet.name || '—'],
        [t('Exit node'), exit ? exit.hostName + (exit.mullvad && exit.location ? ' (' + exit.location + ')' : '') : t('None')],
        [t('Version'), versionText()]
      ]);
    }
    setHtml($('self-title'), title);
    setHtml($('self-body'), html);

    var warnings = [];
    if (st && st.self && !state.statusError && !notInstalled()) {
      if (st.self.keyExpiry) {
        var days = daysUntil(st.self.keyExpiry);
        if (days < 0) warnings.push(t('The key of this TV has expired: log in again to reconnect.'));
        else if (days < 1) warnings.push(t('The key of this TV expires today. Renew it, or turn off key expiry for this TV in the Tailscale admin console.'));
        else if (days < KEY_EXPIRY_WARN_DAYS) {
          warnings.push(t('The key of this TV expires in {n} days. Renew it, or turn off key expiry for this TV in the Tailscale admin console.', { n: Math.ceil(days) }));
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
    $('switch-text').textContent = state.loggedOutName
      ? t('You logged out of {name}. Use another account on this TV, or log in later.', { name: state.loggedOutName })
      : t('You logged out. Use another account on this TV, or log in later.');
    setHtml($('switch-list'), others.map(function (p, i) { return accountRow(p, w, i === 0); }).join(''));
  }

  function renderAccounts() {
    if (state.overlay !== 'accounts') return;
    var w = canWrite();
    var list = state.profiles ? state.profiles.profiles : [];
    setHtml($('accounts-list'), list.length ? list.map(function (p, i) {
      return accountRow(p, w, p.current || (!currentProfile() && i === 0));
    }).join('') : '<p class="note">' + esc(t('No account on this TV yet.')) + '</p>');

    var buttons = button('add-account', t('Add another account'), '', !w);
    if (loggedIn()) buttons += button('reauth', t('Reauthenticate'), '', !w) + button('logout', t('Log out'), 'btn-danger', !w);
    setHtml($('accounts-buttons'), buttons);
    $('accounts-note').textContent = state.actionError ||
      (list.length > 1 ? t('Switching takes a few seconds; each account keeps its own settings, exit node included.') : '');
  }

  function renderVersions() {
    if (state.overlay !== 'versions') return;
    var v = state.versions;
    var root = isRoot() && !state.busy;
    var html = '';
    if (!v || v.loading) html = '<p class="note">' + spinner() + esc(t('Loading the versions…')) + '</p>';
    else if (v.error) html = '<p class="note">' + esc(t('Cannot load the versions: {e}', { e: v.error })) + '</p>';
    else {
      var installed = (state.update && state.update.installed) || v.installed;
      html = v.versions.map(function (x, i) {
        var cur = x.version === installed;
        var tags = (x.latest ? '<span class="tag tag-strong version-tag">' + esc(t('Latest')) + '</span>' : '');
        return '<button class="toggle account focusable" data-key="version-' + esc(x.version) + '" data-action="pick-version" data-version="' +
          esc(x.version) + '"' + (root ? '' : ' disabled') + (cur || (!installed && i === 0) ? ' data-default' : '') +
          '>' + checkSlot(cur) + '<span class="toggle-text"><span class="toggle-label">Tailscale ' + esc(x.version) + tags + '</span>' +
          (x.date ? '<span class="toggle-desc">' + esc(t('Released {date}', { date: formatDate(x.date) })) + '</span>' : '') +
          '</span></button>';
      }).join('');
    }
    setHtml($('versions-list'), html);
    $('versions-note').textContent = state.actionError || t('The latest patch of each recent stable version, from pkgs.tailscale.com.');
  }

  function renderLanguage() {
    if (state.overlay !== 'language') return;
    var choice = languageChoice();
    var rows = ['auto'].concat(I18N.codes()).map(function (c) {
      var on = c === choice;
      var label = c === 'auto' ? I18N.t('Same as the TV') : I18N.NAMES[c];
      var desc = c === 'auto' ? I18N.NAMES[I18N.pick(tvLanguage())] : '';
      return '<button class="toggle account focusable" data-key="lang-' + c + '" data-action="pick-language" data-lang="' + c + '"' +
        (on ? ' data-default' : '') + '>' + checkSlot(on) + '<span class="toggle-text"><span class="toggle-label">' + esc(label) +
        '</span>' + (desc ? '<span class="toggle-desc">' + esc(desc) + '</span>' : '') + '</span></button>';
    });
    setHtml($('language-list'), rows.join(''));
  }

  function renderVersionConfirm() {
    if (state.overlay !== 'version-confirm') return;
    var v = state.pickVersion;
    var latest = state.versions && state.versions.latest;
    var older = latest && v !== latest;
    $('version-confirm-title').textContent = t('Install Tailscale {v}?', { v: v });
    $('version-confirm-text').textContent = older
      ? t('This replaces the installed version with an older one, without the security fixes of {latest}. Tailscale is offline for a few seconds; if {v} does not start, the current version is restored. You will not be notified about {latest} again, only about newer versions.', { v: v, latest: latest })
      : t('Tailscale is offline for a few seconds while it restarts.');
    setHtml($('version-confirm-buttons'),
      button('close-overlay', t('Cancel'), '', false, ' data-default') +
      button('install-version', t('Install {v}', { v: v }), older ? 'btn-danger' : 'btn-primary'));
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
        '<span class="toggle-label">' + esc(t('Accounts')) + '</span><span class="toggle-desc">' +
        esc(cur ? (accountCount() > 1 ? t('{name} · {n} accounts on this TV', { name: cur.name, n: accountCount() }) : cur.name) : t('Not logged in')) +
        '</span></span>' + icon('chevron', 'chevron') + '</button>';
    }
    if (state.status && state.status.self && !state.statusError && loggedIn()) {
      html += '<button class="toggle focusable" data-key="device-name" data-action="rename"><span class="toggle-text">' +
        '<span class="toggle-label">' + esc(t('Device name')) + '</span><span class="toggle-desc">' +
        esc(t('{name} · the name of this TV in the tailnet', { name: state.status.self.hostName })) + '</span></span>' + icon('chevron', 'chevron') + '</button>';
    }
    html += '<button class="toggle focusable" data-key="language" data-action="language"><span class="toggle-text">' +
      '<span class="toggle-label">' + esc(t('Language')) + '</span><span class="toggle-desc">' +
      esc(languageChoice() === 'auto' ? t('Same as the TV ({lang})', { lang: I18N.NAMES[I18N.lang] }) : I18N.NAMES[I18N.lang]) +
      '</span></span>' + icon('chevron', 'chevron') + '</button>';
    if (!notInstalled() && state.update && state.update.installed) {
      html += '<button class="toggle focusable" data-key="versions" data-action="versions"><span class="toggle-text">' +
        '<span class="toggle-label">' + esc(t('Tailscale version')) + '</span><span class="toggle-desc">' +
        esc(t('{v} installed · choose another version', { v: state.update.installed })) + '</span></span>' + icon('chevron', 'chevron') + '</button>';
    }
    if (s.bootStart !== null && s.bootStart !== undefined) {
      html += toggle('toggle-boot', t('Start with the TV'), t('Tailscale starts by itself when the TV turns on.'), s.bootStart, !root);
    }
    html += toggle('toggle-notify', t('Update notifications'),
      t('A TV notification when Tailscale or this app has a new version.'), s.notify, !root);
    setHtml($('settings-toggles'), html);

    var buttons = '<div class="check-row">' + button('check-updates', t('Check for updates'), '', state.busy) +
      '<span class="last-check">' + esc(t('Last check')) + ': ' + esc(s.lastCheck ? timeAgo(s.lastCheck) : t('Never')) + '</span></div>';
    if (state.app && state.app.updateAvailable) buttons += button('open-hbc', 'Homebrew Channel');
    setHtml($('settings-buttons'), buttons);

    setHtml($('settings-info'), (state.actionError ? '<p class="error">' + esc(state.actionError) + '</p>' : '') + '<p class="legal">' + esc(t('Unofficial app, not affiliated with Tailscale Inc. Tailscale is a registered trademark of Tailscale Inc.')) + '</p>');
  }

  function renderActions() {
    var w = canWrite();
    var b = state.statusError ? null : backend();
    var root = isRoot() && !state.busy;
    var html = '';
    if (notInstalled()) html += button('install', t('Install Tailscale'), 'btn-primary', !root);
    else if (state.statusError && state.update && state.update.installed &&
             !(state.job && state.job.state === 'running')) {
      html += button('start-daemon', t('Start Tailscale'), 'btn-primary', !root);
    }
    // Always there once the check answered: Update, or "up to date" (which checks again).
    if (state.update && state.update.updateAvailable) {
      html += button('update', t('Update to {v}', { v: state.update.latest }), 'btn-primary', !root);
    } else if (state.update && !state.update.error && state.update.installed && state.update.latest && !notInstalled()) {
      var checking = isPending('recheck');
      html += '<div class="actions-row uptodate"><span class="uptodate-text">' +
        (checking ? spinner() + esc(state.pending.label) : icon('check') + esc(t('Tailscale is up to date'))) + '</span>' +
        '<button class="btn square-btn focusable" data-key="recheck" data-action="recheck" aria-label="' + esc(t('Check for updates')) + '"' +
        (state.busy && !checking ? ' disabled' : '') + '>' + icon('refresh') + '</button></div>';
    }
    if (state.status && !state.statusError && state.status.exitNodeId) html += button('exit-stop', t('Stop using exit node'), '', !w);
    if (state.app && state.app.updateAvailable) {
      html += button('open-hbc', t('Get Tailscale Manager {v}', { v: state.app.latest }));
    }
    setHtml($('actions'), html);

    var err = $('error');
    var text = state.actionError || state.serviceError;
    err.hidden = !text;
    err.textContent = text || '';
  }

  function peerTags(p) {
    var tags = [];
    if (p.exitNode) tags.push([t('Exit node · in use'), true]);
    else if (p.exitNodeOption) tags.push([t('Exit node'), false]);
    // Connection type, known only while traffic flows.
    if (p.online && p.active) tags.push([p.curAddr ? t('Direct') : t('Relay') + (p.relay ? ' · ' + p.relay.toUpperCase() : ''), false]);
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
      ? icon('login', 'big-icon') + '<h2>' + esc(t('Waiting for approval')) + '</h2><p>' +
        esc(t('Approve this TV in the Tailscale admin console (Machines page). It connects by itself once approved.')) + '</p>'
      : b === 'Stopped'
      ? icon('power', 'big-icon') + '<h2>' + esc(t('Not connected')) + '</h2><p>' +
        (tailnet ? th('Connect again to talk to the other devices in the {tailnet} tailnet.', { tailnet: '<b>' + esc(tailnet) + '</b>' })
          : esc(t('Connect again to talk to the other devices in your tailnet.'))) + '</p>' +
        button('connect', t('Connect'), 'btn-primary', !w)
      : icon('login', 'big-icon') + '<h2>' + esc(t('Log in to Tailscale')) + '</h2><p>' +
        esc(t('Log in with your phone to add this TV to your tailnet.')) + '</p>' +
        button('login', t('Log in'), 'btn-primary', !w));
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
    $('peer-count').textContent = peers.length ? '· ' + t('{online} of {total} online', { online: online, total: peers.length }) : '';

    var f = state.peerFilter;
    if (f === 'mullvad' && !mullvad.length) f = 'all';
    var chips = [['all', t('All')], ['online', t('Online')], ['exit', t('Exit nodes')]];
    if (mullvad.length) chips.push(['mullvad', 'Mullvad · ' + mullvad.length]);
    setHtml($('peer-filter'), everyone.length ? chips.map(function (c) {
      return '<button class="chip focusable' + (f === c[0] ? ' selected' : '') + '" data-key="filter-' + c[0] +
        '" data-action="filter" data-filter="' + c[0] + '">' + esc(c[1]) + '</button>';
    }).join('') : '');
    var shown = f === 'mullvad' ? mullvad : peers.filter(function (p) {
      return f === 'online' ? p.online : f === 'exit' ? p.exitNodeOption : true;
    });

    var html;
    if (!everyone.length) {
      html = '<p class="empty">' + (st ? esc(t('No other devices in this tailnet.')) : '') + '</p>';
    } else if (!shown.length) {
      html = '<p class="empty">' + esc(f === 'online' ? t('No device is online.') : t('No device offers itself as exit node.')) + '</p>';
    } else {
      html = shown.map(function (p) {
        return '<button class="peer focusable' + (p.online ? '' : ' offline') + '" data-key="peer-' + esc(p.id) +
          '" data-action="peer" data-id="' + esc(p.id) + '">' +
          '<span class="peer-head"><span class="dot' + (p.online ? ' on' : '') + '"></span>' +
          '<span class="peer-name">' + esc(p.hostName) + '</span></span>' +
          '<span class="peer-meta"><span class="mono">' + esc(ipv4(p)) + '</span><br>' + esc((p.mullvad && p.location) || p.os || '?') + ' · ' +
          esc(p.online ? t('Online') : t('Last seen {when}', { when: timeAgo(p.lastSeen) || t('never') })) + '</span>' +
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
    var expiry = p.keyExpiry ? formatDate(p.keyExpiry) : t('Never');
    setHtml($('peer-detail'),
      '<div class="detail-head"><span class="dot' + (p.online ? ' on' : '') + '"></span><h2>' + esc(p.hostName) + '</h2>' +
      (p.exitNode ? '<span class="tag tag-strong">' + esc(t('Exit node · in use')) + '</span>' : '') + '</div>' +
      kvList([
        [t('Status'), p.online ? t('Online') : t('Offline · last seen {when}', { when: timeAgo(p.lastSeen) || t('never') })],
        ['IPv4', ipv4(p) || '—', true],
        ['IPv6', ipv6(p) || '—', true],
        [t('DNS name'), p.dnsName || '—'],
        p.location ? [t('Location'), p.location] : null,
        [t('OS'), p.os || '—'],
        [t('Connection'), connectionText(p)],
        (p.rxBytes || p.txBytes) ? [t('Traffic'), '↓ ' + formatBytes(p.rxBytes) + ' · ↑ ' + formatBytes(p.txBytes)] : null,
        routes.length ? [t('Subnet routes'), routes.join(', '), true] : null,
        p.tags && p.tags.length ? [t('Tags'), p.tags.join(', ')] : null,
        [t('Key expiry'), expiry],
        p.created ? [t('Added'), formatDate(p.created)] : null
      ]) +
      (p.exitNodeOption && !p.exitNode
        ? '<p class="note">' + esc(t('As exit node, all internet traffic from this TV goes through {name}. Devices on your home network can still reach the TV.', { name: p.hostName })) + '</p>'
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
    if (p.exitNode) buttons += button('exit-stop', t('Stop using as exit node'), 'btn-primary', !w, ' data-default');
    else if (p.exitNodeOption) buttons += button('exit-use', t('Use as exit node'), 'btn-primary', !w || !p.online, ' data-default');
    if (pinging) state.pending = { key: 'ping', label: t('Pinging…') };
    buttons += button('ping', t('Ping'), '', !p.online || !!state.statusError || pinging);
    if (pinging) state.pending = null;
    buttons += button('qr', state.showQr ? t('Hide QR code') : t('QR code'), '', !ip);
    buttons += button('close-overlay', t('Close'), '', false, p.exitNodeOption ? '' : ' data-default');
    setHtml($('peer-buttons'), buttons);
  }

  function pingLine(p) {
    var pg = state.ping;
    if (!pg || pg.id !== p.id || pg.pending) return '';
    if (pg.error) return '<p class="ping error">' + esc(t('Ping failed: {e}', { e: pg.error })) + '</p>';
    var r = pg.result;
    var how = r.endpoint ? t('direct ({addr})', { addr: r.endpoint })
      : r.derp ? t('relayed via DERP {r}', { r: r.derp.toUpperCase() }) : t('relayed via DERP');
    return '<p class="ping">' + esc(t('Ping: {ms} ms · {how}', { ms: r.latencyMs, how: how })) + '</p>';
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
    var job = state.job || { state: 'running', stepT: ['Starting…', {}] };
    var running = job.state === 'running';
    var installing = job.installing;
    $('update-title').textContent = job.state === 'error'
      ? (installing ? t('Installation failed') : t('Update failed'))
      : (installing ? t('Installing Tailscale') : t('Updating Tailscale')) + (job.version ? ' ' + job.version : '');
    // The service sends English texts with their key (stepT, errorT).
    $('update-step').textContent = job.state === 'error'
      ? (job.errorT ? t(job.errorT[0], job.errorT[1]) : job.error)
      : (job.stepT ? t(job.stepT[0], job.stepT[1]) : (job.step || ''));
    $('update-step').className = job.state === 'error' ? 'error' : 'muted';
    var hasBar = running && typeof job.progress === 'number';
    $('update-progress').hidden = !hasBar;
    if (hasBar) $('update-bar').style.width = Math.round(job.progress * 100) + '%';
    $('update-note').hidden = !running;
    setHtml($('update-buttons'), running ? '' : button('close-overlay', t('Close'), 'btn-primary', false, ' data-default'));
  }

  function renderOverlays() {
    renderPeerDetail();
    if (state.overlay === 'login') {
      var url = state.status && state.status.authURL;
      setHtml($('login-url'), url ? esc(url) : spinner() + esc(t('Waiting for the login address…')));
      renderQr($('login-qr'), url || '');
    }
    if (state.overlay === 'update') renderJob();
    renderSettings();
    renderAccounts();
    renderSwitch();
    renderVersions();
    $('name-overlay').hidden = state.overlay !== 'name';
    renderVersionConfirm();
    renderLanguage();
    $('language-overlay').hidden = state.overlay !== 'language';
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
    if (/^(settings|accounts|versions|language)$/.test(state.overlay || '')) state.stack.push({ overlay: state.overlay, focusKey: key });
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
    return runPending({ key: 'login', label: t('Back to your account…') }, function () {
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
      .catch(function (err) { state.info = null; state.serviceError = t('Service error: {e}', { e: err.message }); });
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
      syncLanguage();
      applyLanguage();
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
    $('name-title').textContent = rename ? t('Device name') : t('Name this TV');
    $('name-text').textContent = rename
      ? t('The name of this TV in your tailnet. The address (MagicDNS name) follows it, unless you renamed the TV in the Tailscale admin console.')
      : t('This is how the TV shows up in your tailnet. You can change it later in the settings.');
    $('name-save').textContent = rename ? t('Save') : t('Continue');
    $('name-error').hidden = true;
    var input = $('name-input');
    input.value = '';
    input.placeholder = t('Loading…');
    openOverlay('name');
    return Luna.service('getName').then(function (res) {
      if (state.overlay !== 'name' || input.value) return;
      input.value = rename ? (res.name || res.current || res.suggested) : res.suggested;
    }).catch(function () { /* the field stays empty: the user types a name */ })
      .then(function () { input.placeholder = 'living-room-tv'; });
  }

  function startJob(installing, version) {
    state.job = { state: 'running', stepT: ['Starting…', {}], installing: installing, version: version };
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
    return runPending({ key: id ? 'exit-use' : 'exit-stop', label: id ? t('Connecting…') : t('Stopping…') }, function () {
      return Luna.service('setExitNode', { id: id }).then(function () {
        return waitFor(function () { return state.status && (state.status.exitNodeId || '') === (id || ''); }, 10000);
      });
    }).then(function () { render(nextKey); });
  }

  function setRunning(key, on) {
    return runPending({ key: key, label: on ? t('Connecting…') : t('Disconnecting…'), on: on }, function () {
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
    language: function () { openOverlay('language'); },
    'pick-language': function (el) {
      var c = el.getAttribute('data-lang');
      savePref('lang', c);
      languageSynced = false;
      applyLanguage();
      render('lang-' + c);
      if (isRoot()) {
        languageSynced = true;
        return Luna.service('setSettings', { language: c }).then(function (res) { state.settings = res; })
          .catch(function () { languageSynced = false; });
      }
    },
    profile: function (el) {
      var id = el.getAttribute('data-id');
      if (state.profiles && state.profiles.currentId === id) return;
      var fromSwitch = state.overlay === 'switch-account';
      return runPending({ key: 'profile-' + id, label: t('Switching…') }, function () {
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
      var err = !name ? t('Enter a name.') : !NAME_RE.test(name)
        ? t('Use letters, digits and hyphens (up to 63), not starting or ending with a hyphen.') : '';
      $('name-error').hidden = !err;
      $('name-error').textContent = err;
      if (err) { render('name-input'); return; }
      if (state.nameSaving) return;
      var mode = state.nameMode;
      var btn = $('name-save'), btnLabel = btn.textContent;
      state.nameSaving = true;
      btn.innerHTML = spinner() + esc(mode === 'rename' ? t('Saving…') : t('Please wait…'));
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
    recheck: function () { return ACTIONS['check-updates']('recheck'); },
    'check-updates': function (el) {
      if (state.pending) return;
      var key = el === 'recheck' ? 'recheck' : 'check-updates';
      state.pending = { key: key, label: t('Checking…') };
      state.busy = true;
      state.actionError = null;
      render();
      return refresh(true).then(function () {
        state.busy = false;
        state.pending = null;
        // From "up to date": a newer version replaced it with Update.
        render(key === 'recheck' && state.update && state.update.updateAvailable ? 'update' : key);
      });
    },
    settings: function () { openOverlay('settings'); },
    'open-hbc': function () {
      return Luna.call(APP_MANAGER_LAUNCH, { id: HBCHANNEL_ID })
        .catch(function (err) { state.actionError = t('Cannot open Homebrew Channel: {e}', { e: err.message }); render(); });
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
        state.actionError = t('Could not get root access automatically.');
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
  applyLanguage();
  I18N.applyStatic();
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
