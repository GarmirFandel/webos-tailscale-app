/*
 * Fake service responses, used ONLY when the page runs outside webOS
 * (desktop browser, for layout work). On the TV PalmServiceBridge exists
 * and this file does nothing.
 */
(function () {
  'use strict';
  if (typeof PalmServiceBridge !== 'undefined') return;

  var running = true;
  var loggedOut = false;
  var langSetting = 'auto';
  var exitNodeId = '';
  var loginStarted = false;
  // ?mock=missing in the URL simulates a TV without Tailscale.
  var installed = /mock=missing/.test(location.search) ? null : '1.106.6';
  var jobStart = 0;
  var selfName = 'living-room-tv';
  var jobTarget = '1.108.0';
  var notifyOn = true;
  var bootOn = true;
  var profiles = [
    { id: 'a1', name: 'alice@example.com', displayName: 'Alice', tailnet: 'example.github' },
    { id: 'b2', name: 'work@example.org', displayName: 'Work', tailnet: 'example.org' }
  ];
  var currentProfile = 'a1';
  // ?mock=warn: a health warning and a key about to expire.
  var warn = /mock=warn/.test(location.search);
  // ?mock=appupdate: a newer Tailscale Manager in the repository.
  var APP_VERSION = '1.1.0';
  var appLatest = /mock=appupdate/.test(location.search) ? '1.1.0' : APP_VERSION;
  // ?mock=noroot simulates the service without root (as after an app update).
  var rooted = !/mock=noroot/.test(location.search);
  var JOB_MS = 6000;

  function jobRunning() { return jobStart && Date.now() - jobStart < JOB_MS; }

  function mockJob() {
    if (!jobStart) return { state: 'idle' };
    var t = (Date.now() - jobStart) / JOB_MS;
    var v = jobTarget;
    if (t >= 1) { installed = v; return { state: 'done', stepT: ['Tailscale {v} is installed', { v: v }], version: v }; }
    if (t < 0.6) return { state: 'running', stepT: ['Downloading Tailscale {v}…', { v: v }], progress: t / 0.6, version: v };
    return { state: 'running', stepT: [t < 0.8 ? 'Verifying the download…' : 'Starting Tailscale…', {}], progress: null, version: v };
  }

  var ago = function (min) { return new Date(Date.now() - min * 60000).toISOString(); };
  var peer = function (name, os, ip, online, lastSeenMin, extra) {
    var p = {
      id: 'id-' + name, hostName: name, dnsName: name + '.example.ts.net', os: os,
      ips: [ip, 'fd7a:115c:a1e0::' + ip.split('.')[3]],
      online: online, active: online, lastSeen: online ? null : ago(lastSeenMin),
      exitNode: false, exitNodeOption: false, relay: 'fra', curAddr: '',
      rxBytes: online ? 1843200 : 0, txBytes: online ? 524288 : 0,
      created: '2025-06-25T21:05:55Z', keyExpiry: '2027-03-01T10:00:00Z', tags: [], routes: []
    };
    for (var k in extra) p[k] = extra[k];
    return p;
  };

  function peers() {
    var list = [
      peer('nas', 'linux', '100.64.0.2', true, 0, { exitNodeOption: true, curAddr: '192.168.1.20:41641', routes: ['0.0.0.0/0', '::/0', '192.168.1.0/24'] }),
      peer('vps', 'linux', '100.64.0.8', true, 0, { exitNodeOption: true, tags: ['tag:server'] }),
      peer('desktop-pc', 'windows', '100.64.0.3', true),
      peer('phone', 'android', '100.64.0.4', false, 60 * 48),
      peer('laptop', 'macOS', '100.64.0.5', false, 95),
      peer('raspberry', 'linux', '100.64.0.6', false, 60 * 24 * 71, { exitNodeOption: true })
    ];
    // ?mock=mullvad: a tailnet with the Mullvad add-on (many exit nodes).
    if (/mock=mullvad/.test(location.search)) {
      [['us-nyc', 'New York, USA'], ['us-lax', 'Los Angeles, USA'], ['de-fra', 'Frankfurt, Germany'],
       ['it-mil', 'Milan, Italy'], ['gb-lon', 'London, UK'], ['jp-tyo', 'Tokyo, Japan']].forEach(function (c, i) {
        for (var n = 1; n <= 8; n++) {
          var m = peer(c[0] + '-wg-' + (300 + n), 'linux', '100.70.' + i + '.' + n, true, 0, { exitNodeOption: true });
          m.dnsName = m.hostName + '.mullvad.ts.net';
          m.mullvad = true;
          m.location = c[1];
          list.push(m);
        }
      });
    }
    list.forEach(function (p) { p.exitNode = p.id === exitNodeId; });
    return list;
  }

  window.MockLuna = function (uri, params) {
    var method = uri.split('/').pop();
    return new Promise(function (resolve) {
      setTimeout(function () {
        if (method === 'getInfo') resolve({ returnValue: true, serviceVersion: APP_VERSION, uid: rooted ? 0 : 1000, elevated: rooted, daemonSocket: true,
          // ?tv=de-DE: the TV's menu language.
          tvLocale: (/[?&]tv=([\w-]+)/.exec(location.search) || [])[1] || 'en-GB' });
        else if (method === 'logout') {
          running = false; loggedOut = true; exitNodeId = ''; loginStarted = false;
          // Like tailscaled: logging out removes that account from the TV.
          profiles = profiles.filter(function (p) { return p.id !== currentProfile; });
          currentProfile = '';
          resolve({ returnValue: true });
        }
        else if (method === 'setRunning') { running = params.running; resolve({ returnValue: true }); }
        else if (method === 'login') { loginStarted = true; resolve({ returnValue: true }); }
        else if (method === 'setExitNode') { setTimeout(function () { exitNodeId = params.id; }, 2000); resolve({ returnValue: true }); }
        else if (method === 'exec') { rooted = true; resolve({ returnValue: true }); }
        else if (method === 'getSettings') resolve({ returnValue: true, notify: notifyOn, lastCheck: null, scheduled: true, bootStart: installed ? bootOn : null, language: langSetting });
        else if (method === 'setSettings') {
          if (params.language) langSetting = params.language;
          if (typeof params.notify === 'boolean') notifyOn = params.notify;
          if (typeof params.bootStart === 'boolean') bootOn = params.bootStart;
          resolve({ returnValue: true, notify: notifyOn, bootStart: bootOn, language: langSetting });
        }
        else if (method === 'getName') resolve({ returnValue: true, name: '', current: selfName, suggested: 'lg-oled55c15la' });
        // Like the TV: the new name shows up a few seconds later.
        else if (method === 'setName') { setTimeout(function () { selfName = params.name; }, 3000); resolve({ returnValue: true, name: params.name }); }
        else if (method === 'profiles') resolve({
          returnValue: true, currentId: loggedOut ? '' : currentProfile,
          profiles: profiles.map(function (p) { return Object.assign({ current: !loggedOut && p.id === currentProfile }, p); })
        });
        else if (method === 'switchProfile') { currentProfile = params.id; loggedOut = false; running = true; resolve({ returnValue: true }); }
        else if (method === 'addProfile') { loggedOut = true; loginStarted = true; resolve({ returnValue: true }); }
        else if (method === 'ping') {
          setTimeout(function () {
            resolve(params.ip === '100.64.0.8'
              ? { returnValue: true, latencyMs: 38.4, endpoint: '', derp: 'fra' }
              : { returnValue: true, latencyMs: 4.2, endpoint: '192.168.1.20:41641', derp: '' });
          }, 600);
          return;
        }
        else if (method === 'checkAppUpdate') resolve({ returnValue: true, installed: APP_VERSION, latest: appLatest, updateAvailable: appLatest !== APP_VERSION });
        else if (method === 'checkUpdate') resolve({
          returnValue: true, root: rooted, installed: rooted ? installed : null, latest: '1.108.0', arch: 'arm64',
          updateAvailable: !!installed && installed !== '1.108.0'
        });
        else if (method === 'startUpdate') { jobTarget = params.version || '1.108.0'; jobStart = Date.now(); resolve({ returnValue: true, job: mockJob() }); }
        else if (method === 'listVersions') resolve({
          returnValue: true, installed: installed, latest: '1.108.0',
          versions: [
            { version: '1.108.0', date: '2026-12-10T10:00:00Z', latest: true },
            { version: '1.106.6', date: '2026-11-20T10:00:00Z', latest: false },
            { version: '1.104.7', date: '2026-10-15T10:00:00Z', latest: false },
            { version: '1.102.3', date: '2026-09-02T10:00:00Z', latest: false },
            { version: '1.100.4', date: '2026-07-28T10:00:00Z', latest: false }
          ]
        });
        else if (method === 'updateStatus') resolve({ returnValue: true, job: mockJob() });
        else if (method === 'status' && (!installed || jobRunning())) resolve({ returnValue: false, errorText: 'tailscaled is not running' });
        else if (method === 'status') resolve({
          returnValue: true,
          backendState: loggedOut ? 'NeedsLogin' : (running ? 'Running' : 'Stopped'),
          authURL: loggedOut && loginStarted ? 'https://login.tailscale.com/a/0123456789abcd' : '',
          version: '1.106.6-mock',
          tailnet: { name: (profiles.filter(function (p) { return p.id === currentProfile; })[0] || {}).tailnet || '', magicDNSSuffix: 'example.ts.net' },
          self: peer(selfName, 'linux', '100.101.102.103', true, 0,
            warn ? { keyExpiry: new Date(Date.now() + 5 * 86400000).toISOString() } : {}),
          peers: peers(),
          exitNodeId: exitNodeId,
          health: warn ? ['Tailscale could not connect to the Frankfurt relay server. Your connection might be slower.',
            'writing to "/etc/resolv.pre-tailscale-backup.conf": read-only file system'] : []

        });
        else resolve({ returnValue: true });
      }, 150);
    });
  };

  // Screenshots: ?shot=settings|peer|versions opens that panel after loading.
  var shot = (/[?&]shot=(\w+)/.exec(location.search) || [])[1];
  if (shot) {
    setTimeout(function () {
      if (shot === 'peer') {
        var peers = document.querySelectorAll('.peer');
        for (var i = 0; i < peers.length; i++) if (/vps/.test(peers[i].textContent)) peers[i].click();
        return;
      }
      document.getElementById('settings-btn').click();
      if (shot === 'versions') setTimeout(function () { document.querySelector('[data-action=versions]').click(); }, 300);
    }, 1200);
  }
})();
