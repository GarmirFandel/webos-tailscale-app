/*
 * Background check for new Tailscale versions, with a TV notification.
 *
 * A boot script in Homebrew Channel's init.d (installed by this service)
 * runs a small shell loop that calls backgroundCheck() every hour. The
 * service checks pkgs.tailscale.com at most once a day (wall-clock, so it
 * also works on TVs that mostly sleep instead of rebooting) and notifies
 * each new version only once. If the app is uninstalled, the loop stops
 * and the boot script deletes itself at the next boot.
 *
 * Node 8 on the TV: keep the syntax ES2017-safe.
 */
'use strict';

var fs = require('fs');
var path = require('path');
var childProcess = require('child_process');

var APP_ID = 'com.garmirfandel.tailscale';
var SERVICE_ID = APP_ID + '.service';
var SERVICE_DIR = '/media/developer/apps/usr/palm/services/' + SERVICE_ID;
var BOOT_SCRIPT = '/var/lib/webosbrew/init.d/tailscale-manager';
var PID_FILE = '/tmp/tailscale-manager-checker.pid';
var SETTINGS_DIR = '/var/lib/tailscale-manager';
var SETTINGS_FILE = SETTINGS_DIR + '/settings.json';
var CHECK_EVERY_MS = 20 * 60 * 60 * 1000; // "daily", with some slack
// Only the system's own callers may create alerts with buttons; Homebrew
// Channel uses the same identity for its own alerts.
var ALERT_CALLER = 'com.webos.service.secondscreen.gateway';

var BOOT_SCRIPT_BODY = [
  '#!/bin/sh',
  '# Tailscale Manager: hourly trigger for the daily Tailscale update check.',
  '# Installed by the app; removes itself once the app is uninstalled.',
  'SERVICE_DIR=' + SERVICE_DIR,
  'PIDFILE=' + PID_FILE,
  'if [ ! -d "$SERVICE_DIR" ]; then rm -f "$0"; exit 0; fi',
  'if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then exit 0; fi',
  '(',
  '  sleep 120',
  '  while [ -d "$SERVICE_DIR" ]; do',
  "    luna-send -n 1 -w 120000 luna://" + SERVICE_ID + "/backgroundCheck '{}'",
  '    sleep 3600',
  '  done',
  ') </dev/null >/dev/null 2>&1 &',
  'echo $! > "$PIDFILE"',
  ''
].join('\n');

// --- Settings (kept outside the app folder, which reinstalls replace) ---

var DEFAULTS = { notify: true, lastCheck: null, notifiedVersion: null };

function loadSettings() {
  var s = {};
  try { s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch (e) { /* defaults */ }
  return Object.assign({}, DEFAULTS, s);
}

function saveSettings(s) {
  if (!fs.existsSync(SETTINGS_DIR)) fs.mkdirSync(SETTINGS_DIR);
  fs.writeFileSync(SETTINGS_FILE + '.tmp', JSON.stringify(s, null, 2));
  fs.renameSync(SETTINGS_FILE + '.tmp', SETTINGS_FILE);
}

// --- Boot script and loop ---

function loopRunning() {
  try {
    process.kill(Number(fs.readFileSync(PID_FILE, 'utf8').trim()), 0);
    return true;
  } catch (e) { return false; }
}

// Called at service start when running as root: (re)writes the boot
// script if it differs and starts the loop now, so no reboot is needed.
function ensureInstalled() {
  if (process.getuid() !== 0) return;
  try {
    var current = null;
    try { current = fs.readFileSync(BOOT_SCRIPT, 'utf8'); } catch (e) { /* missing */ }
    if (current !== BOOT_SCRIPT_BODY) {
      fs.writeFileSync(BOOT_SCRIPT, BOOT_SCRIPT_BODY);
    }
    fs.chmodSync(BOOT_SCRIPT, 493); // 0755
    if (!loopRunning()) {
      var child = childProcess.spawn('/bin/sh', [BOOT_SCRIPT], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch (e) {
    console.error('Cannot install the update check: ' + e.message);
  }
}

// --- Notification ---

function notify(update) {
  var params = {
    sourceId: APP_ID,
    message: '<b>Tailscale update available</b><br/>Tailscale ' + update.latest +
      ' is available (this TV has ' + update.installed + ').',
    buttons: [
      {
        label: 'Open Tailscale Manager',
        onclick: 'luna://com.webos.applicationManager/launch',
        params: { id: APP_ID, params: { action: 'update' } }
      },
      { label: 'Later' }
    ]
  };
  return new Promise(function (resolve, reject) {
    childProcess.execFile('luna-send', ['-a', ALERT_CALLER, '-f', '-n', '1',
      'luna://com.webos.notification/createAlert', JSON.stringify(params)], { timeout: 15000 },
    function (err, stdout) {
      if (err) { reject(new Error('Cannot show the notification: ' + err.message)); return; }
      if (/"returnValue"\s*:\s*false/.test(stdout)) { reject(new Error('Notification refused: ' + stdout.trim())); return; }
      resolve();
    });
  });
}

// --- Check ---

// `checkUpdate` comes from updater.js. With force the daily limit and the
// "already notified" memory are ignored; with test the notification is
// shown even when Tailscale is up to date (to try it out).
function backgroundCheck(checkUpdate, force, test) {
  if (test) {
    return checkUpdate(false).then(function (update) {
      return notify(update).then(function () { return { notified: true, test: true, update: update }; });
    });
  }
  var s = loadSettings();
  if (!s.notify && !force) return Promise.resolve({ skipped: 'notifications are off' });
  var last = s.lastCheck ? Date.parse(s.lastCheck) : 0;
  if (!force && last && Date.now() - last < CHECK_EVERY_MS && Date.now() >= last) {
    return Promise.resolve({ skipped: 'checked recently', lastCheck: s.lastCheck });
  }
  return checkUpdate(true).then(function (update) {
    s.lastCheck = new Date().toISOString();
    var fresh = update.updateAvailable && (force || update.latest !== s.notifiedVersion);
    var step = fresh ? notify(update).then(function () { s.notifiedVersion = update.latest; }) : Promise.resolve();
    return step.then(function () {
      saveSettings(s);
      return { checked: true, update: update, notified: !!fresh };
    });
  });
}

function getSettings() {
  var s = loadSettings();
  return { notify: s.notify, lastCheck: s.lastCheck, scheduled: loopRunning() };
}

function setSettings(params) {
  var s = loadSettings();
  if (typeof params.notify === 'boolean') s.notify = params.notify;
  saveSettings(s);
  return getSettings();
}

module.exports = {
  ensureInstalled: ensureInstalled,
  backgroundCheck: backgroundCheck,
  getSettings: getSettings,
  setSettings: setSettings
};
