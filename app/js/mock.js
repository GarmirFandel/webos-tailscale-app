/*
 * Fake service responses, used ONLY when the page runs outside webOS
 * (desktop browser, for layout work). On the TV PalmServiceBridge exists
 * and this file does nothing.
 */
(function () {
  'use strict';
  if (typeof PalmServiceBridge !== 'undefined') return;

  var running = true;
  var ago = function (min) { return new Date(Date.now() - min * 60000).toISOString(); };
  var peer = function (name, os, ip, online, lastSeenMin, extra) {
    var p = { id: name, hostName: name, dnsName: name + '.example.ts.net', os: os, ips: [ip, 'fd7a:115c:a1e0::' + ip.split('.')[3]],
      online: online, active: online, lastSeen: online ? null : ago(lastSeenMin), exitNode: false, exitNodeOption: false, relay: 'mil', curAddr: '' };
    for (var k in extra) p[k] = extra[k];
    return p;
  };

  window.MockLuna = function (uri, params) {
    var method = uri.split('/').pop();
    return new Promise(function (resolve) {
      setTimeout(function () {
        if (method === 'getInfo') resolve({ returnValue: true, serviceVersion: 'mock', uid: 0, elevated: true, daemonSocket: true });
        else if (method === 'setRunning') { running = params.running; resolve({ returnValue: true }); }
        else if (method === 'status') resolve({
          returnValue: true,
          backendState: running ? 'Running' : 'Stopped',
          authURL: '',
          version: '1.106.6-mock',
          tailnet: { name: 'example.github', magicDNSSuffix: 'example.ts.net' },
          self: peer('living-room-tv', 'linux', '100.101.102.103', true),
          peers: [
            peer('nas', 'linux', '100.64.0.2', true, 0, { exitNodeOption: true }),
            peer('desktop-pc', 'windows', '100.64.0.3', true),
            peer('phone', 'iOS', '100.64.0.4', true),
            peer('laptop', 'macOS', '100.64.0.5', false, 95),
            peer('raspberry', 'linux', '100.64.0.6', false, 60 * 30),
            peer('tablet', 'android', '100.64.0.7', false, 60 * 24 * 9)
          ],
          health: []
        });
        else resolve({ returnValue: true });
      }, 150);
    });
  };
})();
