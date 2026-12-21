/*
 * Luna service for Tailscale Manager.
 *
 * Talks to tailscaled through its LocalAPI (HTTP over the unix socket),
 * the same API used by the official GUI clients. Reading the status works
 * as any user; changing settings requires root, which Homebrew Channel's
 * elevate-service grants to this service.
 *
 * Runs on the TV's Node.js (v8 on webOS 6): keep the syntax ES2017-safe
 * (no optional chaining, no object spread, no Array.prototype.flat).
 */
'use strict';

var Service = require('webos-service');
var http = require('http');
var fs = require('fs');
var pkg = require('./package.json');
var updater = require('./updater');

// Boot script link: create or migrate it once the service runs as root.
try { updater.ensureInitScript(); } catch (e) { console.error('boot script: ' + e.message); }
var checker = require('./checker');
var i18n = require('./i18n');

var service = new Service(pkg.name);

var SOCKET_PATH = '/var/run/tailscale/tailscaled.sock';
var LOCALAPI_TIMEOUT_MS = 10000;

// --- LocalAPI client ---

function localApi(method, path, body, timeoutMs, timeoutText) {
  return new Promise(function (resolve, reject) {
    var payload = body === undefined ? null : JSON.stringify(body);
    var headers = {
      Host: 'local-tailscaled.sock',
      'Sec-Tailscale': 'localapi'
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    var req = http.request({
      socketPath: SOCKET_PATH,
      method: method,
      path: '/localapi/v0/' + path,
      headers: headers
    }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        var text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error('tailscaled ' + res.statusCode + ': ' + text.trim()));
          return;
        }
        if (!text) { resolve(null); return; }
        try { resolve(JSON.parse(text)); } catch (e) { resolve(text); }
      });
    });
    req.setTimeout(timeoutMs || LOCALAPI_TIMEOUT_MS, function () {
      req.abort();
      reject(new Error(timeoutText || 'tailscaled did not answer in time'));
    });
    req.on('error', function (err) {
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
        reject(new Error('tailscaled is not running'));
      } else {
        reject(err);
      }
    });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// --- Helpers ---

var ZERO_TIME = '0001-01-01T00:00:00Z';

function trimDot(name) {
  return name ? name.replace(/\.$/, '') : '';
}

function summarizeNode(n) {
  if (!n) return null;
  return {
    id: n.ID || n.PublicKey,
    hostName: n.HostName || '',
    dnsName: trimDot(n.DNSName),
    os: n.OS || '',
    ips: n.TailscaleIPs || [],
    online: !!n.Online,
    active: !!n.Active,
    lastSeen: n.LastSeen && n.LastSeen !== ZERO_TIME ? n.LastSeen : null,
    exitNode: !!n.ExitNode,
    exitNodeOption: !!n.ExitNodeOption,
    relay: n.Relay || '',
    curAddr: n.CurAddr || '',
    rxBytes: n.RxBytes || 0,
    txBytes: n.TxBytes || 0,
    created: n.Created && n.Created !== ZERO_TIME ? n.Created : null,
    keyExpiry: n.KeyExpiry || null,
    tags: n.Tags || [],
    routes: n.PrimaryRoutes || [],
    // Mullvad exit nodes (Tailscale's add-on): hundreds of them, by city.
    mullvad: /\.mullvad\.ts\.net\.?$/.test(n.DNSName || ''),
    location: n.Location ? [n.Location.City, n.Location.Country].filter(Boolean).join(', ') : ''
  };
}

function summarizeStatus(st) {
  var peers = Object.keys(st.Peer || {}).map(function (k) {
    return summarizeNode(st.Peer[k]);
  });
  peers.sort(function (a, b) {
    if (a.online !== b.online) return a.online ? -1 : 1;
    return a.hostName.toLowerCase() < b.hostName.toLowerCase() ? -1 : 1;
  });
  var tailnet = st.CurrentTailnet || {};
  var exitNode = peers.filter(function (p) { return p.exitNode; })[0] || null;
  return {
    backendState: st.BackendState,
    authURL: st.AuthURL || '',
    version: st.Version || '',
    tailnet: { name: tailnet.Name || '', magicDNSSuffix: tailnet.MagicDNSSuffix || '' },
    self: summarizeNode(st.Self),
    peers: peers,
    exitNodeId: exitNode ? exitNode.id : '',
    health: st.Health || []
  };
}

// Wraps a promise-returning handler into a Luna method.
function register(name, handler) {
  service.register(name, function (message) {
    Promise.resolve()
      .then(function () { return handler(message.payload || {}); })
      .then(function (result) {
        var out = result || {};
        out.returnValue = true;
        message.respond(out);
      })
      .catch(function (err) {
        message.respond({ returnValue: false, errorText: err && err.message ? err.message : String(err) });
      });
  });
}

// --- Methods ---

// Not "info": webos-service reserves that name (it lists the methods).
// tvLocale: the TV's menu language (e.g. 'it-IT'), for the app's language.
register('getInfo', function () {
  return i18n.tvLocale().then(function (locale) {
    return {
      serviceVersion: pkg.version,
      uid: process.getuid(),
      elevated: process.getuid() === 0,
      daemonSocket: fs.existsSync(SOCKET_PATH),
      tvLocale: locale
    };
  });
});

register('status', function () {
  return localApi('GET', 'status').then(summarizeStatus);
});

// Disco ping (the path Tailscale itself uses): latency, and whether the
// connection is direct or relayed.
register('ping', function (params) {
  if (typeof params.ip !== 'string' || !/^[0-9a-f.:]+$/i.test(params.ip)) throw new Error('"ip" must be an IP address');
  return localApi('POST', 'ping?type=disco&ip=' + encodeURIComponent(params.ip), undefined,
    6000, 'no answer from the device').then(function (r) {
    if (r.Err) throw new Error(r.Err);
    return {
      latencyMs: Math.round((r.LatencySeconds || 0) * 10000) / 10,
      endpoint: r.Endpoint || '',
      derp: r.DERPRegionCode || ''
    };
  });
});

register('setRunning', function (params) {
  if (typeof params.running !== 'boolean') {
    throw new Error('"running" must be a boolean');
  }
  return localApi('PATCH', 'prefs', {
    WantRunning: params.running,
    WantRunningSet: true
  }).then(function () { return { running: params.running }; });
});

// Routes all internet traffic through a peer ("" stops using one).
// LAN access stays allowed, so the TV remains reachable from home (SSH,
// casting, DLNA). Works on webOS even without kernel policy routing:
// tailscaled binds its own sockets to the physical interface.
register('setExitNode', function (params) {
  if (typeof params.id !== 'string') {
    throw new Error('"id" must be a string (empty to stop using an exit node)');
  }
  var prefs = {
    ExitNodeID: params.id,
    ExitNodeIDSet: true,
    ExitNodeIP: '',
    ExitNodeIPSet: true
  };
  if (params.id) {
    prefs.ExitNodeAllowLANAccess = true;
    prefs.ExitNodeAllowLANAccessSet = true;
  }
  return localApi('PATCH', 'prefs', prefs).then(function () { return { id: params.id }; });
});

// Starts an interactive login; the URL then appears in status().authURL.
// {name} first sets the name this TV gets in the tailnet.
register('login', function (params) {
  return applyName(params.name)
    .then(function () { return localApi('POST', 'login-interactive'); })
    .then(function () { return {}; });
});

// --- Device name (Tailscale's "Hostname" preference) ---

var NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i;

function applyName(name) {
  if (name === undefined || name === null || name === '') return Promise.resolve();
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    return Promise.reject(new Error('Use letters, digits and hyphens (up to 63), not starting or ending with a hyphen'));
  }
  return localApi('PATCH', 'prefs', { Hostname: name, HostnameSet: true });
}

function toName(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '');
}

function webosSetting(uri, params) {
  return new Promise(function (resolve) {
    try {
      service.call(uri, params, function (m) { resolve(m && m.payload ? m.payload : {}); });
    } catch (e) { resolve({}); }
    setTimeout(function () { resolve({}); }, 5000);
  });
}

// A name for the TV: the one given in the TV's settings if renamed there,
// otherwise "lg-" + the model ("[LG] webOS TV OLED55C15LA" -> lg-oled55c15la).
function suggestName() {
  return Promise.all([
    webosSetting('luna://com.webos.service.settings/getSystemSettings', { category: 'network', keys: ['deviceName'] }),
    webosSetting('luna://com.webos.service.tv.systemproperty/getSystemInfo', { keys: ['modelName'] })
  ]).then(function (r) {
    var deviceName = (r[0].settings && r[0].settings.deviceName) || '';
    var model = r[1].modelName || '';
    if (deviceName && !/^\[LG\]\s*webOS TV/i.test(deviceName)) return toName(deviceName) || 'lg-tv';
    return model ? 'lg-' + toName(model) : 'lg-tv';
  });
}

// { name (set in Tailscale, or "" when it uses the system's), current (the
// name the tailnet shows), suggested }
register('getName', function () {
  return Promise.all([
    localApi('GET', 'prefs').catch(function () { return {}; }),
    localApi('GET', 'status').catch(function () { return {}; }),
    suggestName()
  ]).then(function (r) {
    return {
      name: r[0].Hostname || '',
      current: (r[1].Self && r[1].Self.HostName) || '',
      suggested: r[2]
    };
  });
});

register('setName', function (params) {
  if (!params.name) throw new Error('Enter a name');
  return applyName(params.name).then(function () { return { name: params.name }; });
});

// --- Accounts (Tailscale "profiles", one per login) ---

function summarizeProfile(p, currentId) {
  var u = p.UserProfile || {};
  var n = p.NetworkProfile || {};
  return {
    id: p.ID,
    name: u.LoginName || p.Name || '',
    displayName: u.DisplayName || '',
    tailnet: n.DomainName || '',
    current: !!currentId && p.ID === currentId
  };
}

register('profiles', function () {
  return Promise.all([localApi('GET', 'profiles/'), localApi('GET', 'profiles/current').catch(function () { return null; })])
    .then(function (r) {
      var currentId = r[1] && r[1].ID ? r[1].ID : '';
      return {
        currentId: currentId,
        profiles: (r[0] || []).filter(function (p) { return p.ID; }).map(function (p) { return summarizeProfile(p, currentId); })
      };
    });
});

// Switches to another account already logged in on this TV.
register('switchProfile', function (params) {
  if (typeof params.id !== 'string' || !/^[0-9a-zA-Z]+$/.test(params.id)) throw new Error('"id" must be a profile ID');
  return localApi('POST', 'profiles/' + params.id).then(function () { return { id: params.id }; });
});

// Starts an empty account and its login; the URL then appears in
// status().authURL. The other accounts stay on the TV.
register('addProfile', function (params) {
  return localApi('PUT', 'profiles/')
    // Settings belong to each account: name the TV in the new one.
    .then(function () { return applyName(params.name); })
    .then(function () { return localApi('POST', 'login-interactive'); })
    .then(function () { return {}; });
});

// Logs this device out of the tailnet (a new login is needed afterwards).
register('logout', function () {
  return localApi('POST', 'logout').then(function () { return {}; });
});

// --- Install / update ---

// Installed vs latest stable version ({force:true} skips the 30 min cache).
register('checkUpdate', function (params) {
  return updater.checkUpdate(!!params.force);
});

// Starts installing/updating to the latest stable version in the
// background; poll updateStatus for progress.
// {version} installs that version instead (one of listVersions). After a
// downgrade the update notification skips the version left behind.
register('startUpdate', function (params) {
  var version = typeof params.version === 'string' && params.version ? params.version : null;
  return updater.startUpdate(holdService, version, function (installed, latest) {
    if (installed !== latest) checker.skipVersion(latest);
  }).then(function (job) { return { job: job }; });
});

// Stable versions offered for installation ({force:true} skips the cache).
register('listVersions', function (params) {
  return updater.listVersions(!!params.force);
});

register('updateStatus', function () {
  return { job: updater.getJob() };
});

// Starts tailscaled when the binaries are installed but it is not running.
register('startDaemon', function () {
  return updater.startDaemon();
});

// --- Background update check ---

// Called hourly by the boot script; checks at most once a day and shows a
// TV notification once per new version. {force:true} checks and notifies now;
// {test:true} shows the notification even without an update ({test:"app"}
// the one for Tailscale Manager).
// Latest Tailscale Manager in the Homebrew Channel repository ({force:true}
// skips the 6 h cache).
register('checkAppUpdate', function (params) {
  return checker.appUpdate(!!params.force);
});

register('backgroundCheck', function (params) {
  return checker.backgroundCheck(updater.checkUpdate, !!params.force, params.test);
});

// { notify, lastCheck, scheduled, bootStart (null if Tailscale is missing) }
register('getSettings', function () {
  var s = checker.getSettings();
  s.bootStart = updater.getBootStart();
  return s;
});

// {notify: bool} turns the update notifications on or off;
// {language: 'auto' | 'it' | ...} is the language of the notifications;
// {bootStart: bool} chooses whether Tailscale starts with the TV.
register('setSettings', function (params) {
  if (process.getuid() !== 0) throw new Error('The service needs root access to change settings');
  var s = checker.setSettings(params);
  if (typeof params.bootStart === 'boolean') updater.setBootStart(params.bootStart);
  s.bootStart = updater.getBootStart();
  return s;
});

checker.ensureInstalled();

// Keeps this service process alive (webos-service exits it after a few idle
// seconds) until the returned function is called.
function holdService() {
  var activity = null;
  var released = false;
  try {
    service.activityManager.create('tailscale-update', function (a) {
      activity = a;
      if (released) service.activityManager.complete(activity);
    });
  } catch (e) { /* best effort */ }
  return function () {
    released = true;
    if (activity) {
      try { service.activityManager.complete(activity); } catch (e) { /* ignore */ }
    }
  };
}

// Exits so that the next call starts a fresh process (needed after
// elevate-service, which only takes effect on a new process).
register('restart', function () {
  setTimeout(function () { process.exit(0); }, 300);
  return {};
});
