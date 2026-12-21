/*
 * Minimal Luna bus client using the PalmServiceBridge built into the
 * webOS web engine (no webOSTV.js dependency). One-shot calls only.
 * Outside the TV (desktop browser) it falls back to window.MockLuna.
 */
(function () {
  'use strict';

  var SERVICE = 'luna://com.github.garmirfandel.tailscale.service/';
  // Bridges must stay referenced until they answer, or they get collected.
  var inFlight = [];

  function call(uri, params) {
    return new Promise(function (resolve, reject) {
      if (typeof PalmServiceBridge === 'undefined') {
        if (window.MockLuna) {
          window.MockLuna(uri, params || {}).then(function (res) {
            if (res.returnValue === false) reject(new Error(res.errorText || ('Call failed: ' + uri)));
            else resolve(res);
          }, reject);
          return;
        }
        reject(new Error('Luna bus not available'));
        return;
      }
      var bridge = new PalmServiceBridge();
      inFlight.push(bridge);
      bridge.onservicecallback = function (raw) {
        var i = inFlight.indexOf(bridge);
        if (i >= 0) inFlight.splice(i, 1);
        var res;
        try { res = JSON.parse(raw); } catch (e) { reject(new Error('Invalid response from ' + uri)); return; }
        if (res.returnValue === false) {
          reject(new Error(res.errorText || ('Call failed: ' + uri)));
        } else {
          resolve(res);
        }
      };
      bridge.call(uri, JSON.stringify(params || {}));
    });
  }

  window.Luna = {
    call: call,
    service: function (method, params) { return call(SERVICE + method, params); }
  };
})();
