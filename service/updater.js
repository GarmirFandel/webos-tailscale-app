/*
 * Installs and updates the Tailscale binaries on the TV.
 *
 * Source: the official static builds on pkgs.tailscale.com (stable track),
 * the same tarballs the original install script used. Every download is
 * checked against the SHA-256 that pkgs.tailscale.com publishes next to it,
 * and the new binaries must run before they replace the old ones. If the
 * new daemon does not come up, the previous binaries are restored.
 *
 * Node 8 on the TV: keep the syntax ES2017-safe.
 */
'use strict';

var https = require('https');
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var childProcess = require('child_process');

var PKGS_URL = 'https://pkgs.tailscale.com/stable/';
var BIN_DIR = '/media/developer/bin';
var INIT_SCRIPT = '/var/lib/webosbrew/init.d/tailscaled';
var DAEMON_LOG = '/tmp/tailscaled.log';
var WORK_DIR = '/tmp/tailscale-manager-update';
var SOCKET_PATH = '/var/run/tailscale/tailscaled.sock';
var BINARIES = ['tailscaled', 'tailscale'];
// Testing aid: if this file exists, the next install/update replaces the new
// tailscaled with a program that exits at once, so the start really fails
// and the rollback runs. The file is removed when used. Root-only folder.
var SIMULATE_FAILURE_FLAG = '/var/lib/tailscale-manager/simulate-start-failure';
var INDEX_CACHE_MS = 30 * 60 * 1000;

// Same content as the original install script, so boot behaves as before:
// tailscaled gets a writable copy of resolv.conf for MagicDNS.
var INIT_SCRIPT_BODY = [
  '#!/bin/sh',
  'export PATH=' + BIN_DIR + ':/usr/sbin:/usr/bin:/sbin:/bin',
  'cp /etc/resolv.conf /tmp/resolv.conf',
  'mount -o bind /tmp/resolv.conf /etc/resolv.conf',
  BIN_DIR + '/tailscaled &> ' + DAEMON_LOG + ' &',
  ''
].join('\n');

// --- Small helpers ---

function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function run(file, args, opts) {
  return new Promise(function (resolve, reject) {
    childProcess.execFile(file, args || [], Object.assign({ timeout: 30000 }, opts || {}), function (err, stdout, stderr) {
      if (err) {
        err.message = file + ': ' + ((stderr || '').trim() || err.message);
        reject(err);
      } else {
        resolve(String(stdout));
      }
    });
  });
}

// Like run(), but a failure just yields '' (for probes such as pidof).
function probe(file, args) {
  return run(file, args).catch(function () { return ''; });
}

function compareVersions(a, b) {
  var pa = String(a).split('.').map(Number);
  var pb = String(b).split('.').map(Number);
  for (var i = 0; i < Math.max(pa.length, pb.length); i++) {
    var d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

function rmrf(dir) {
  return probe('rm', ['-rf', dir]);
}

// GET over HTTPS (follows redirects). With `file`, streams the body to it
// and resolves with its SHA-256; otherwise resolves with the body as text.
function httpsGet(url, file, onProgress, redirects) {
  return new Promise(function (resolve, reject) {
    var req = https.get(url, function (res) {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if ((redirects || 0) >= 5) { reject(new Error('Too many redirects for ' + url)); return; }
        var next = require('url').resolve(url, res.headers.location);
        resolve(httpsGet(next, file, onProgress, (redirects || 0) + 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('Download failed (HTTP ' + res.statusCode + '): ' + url));
        return;
      }
      var total = Number(res.headers['content-length']) || 0;
      var received = 0;
      if (!file) {
        var chunks = [];
        res.on('data', function (c) { chunks.push(c); });
        res.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')); });
        res.on('error', reject);
        return;
      }
      var hash = crypto.createHash('sha256');
      var out = fs.createWriteStream(file);
      res.on('data', function (c) {
        hash.update(c);
        received += c.length;
        if (onProgress && total) onProgress(received / total);
      });
      res.on('error', reject);
      out.on('error', reject);
      out.on('finish', function () { resolve(hash.digest('hex')); });
      res.pipe(out);
    });
    req.setTimeout(60000, function () { req.abort(); reject(new Error('Connection to pkgs.tailscale.com timed out')); });
    req.on('error', function (err) { reject(new Error('Cannot reach pkgs.tailscale.com: ' + err.message)); });
  });
}

// --- Facts about the TV ---

// Tailscale's arch names; the kernel's, not Node's (Node is 32-bit here).
function detectArch() {
  return run('uname', ['-m']).then(function (out) {
    var m = out.trim();
    if (m === 'aarch64' || m === 'arm64') return 'arm64';
    if (/^arm/.test(m)) return 'arm';
    if (m === 'x86_64' || m === 'amd64') return 'amd64';
    if (/^i.86$/.test(m)) return '386';
    throw new Error('Unsupported CPU architecture: ' + m);
  });
}

// Version of a tailscale CLI binary ("1.106.6"), or null if missing/broken.
function binaryVersion(bin) {
  if (!fs.existsSync(bin)) return Promise.resolve(null);
  return run(bin, ['version'], { timeout: 15000 })
    .then(function (out) { return out.split('\n')[0].trim().split('-')[0] || null; })
    .catch(function () { return null; });
}

function installedVersion() {
  return binaryVersion(path.join(BIN_DIR, 'tailscale'));
}

function daemonPids() {
  return probe('pidof', ['tailscaled']).then(function (out) {
    return out.trim().split(/\s+/).filter(Boolean);
  });
}

// --- Latest release ---

var indexCache = null; // { at, arch, version, tarball }

function latestRelease(force) {
  if (!force && indexCache && Date.now() - indexCache.at < INDEX_CACHE_MS) {
    return Promise.resolve(indexCache);
  }
  return Promise.all([detectArch(), httpsGet(PKGS_URL + '?mode=json')]).then(function (r) {
    var arch = r[0];
    var index;
    try { index = JSON.parse(r[1]); } catch (e) { throw new Error('Unexpected answer from pkgs.tailscale.com'); }
    var tarball = index.Tarballs && index.Tarballs[arch];
    if (!tarball) throw new Error('No Tailscale build for ' + arch);
    var m = /^tailscale_([0-9.]+)_/.exec(tarball);
    indexCache = { at: Date.now(), arch: arch, version: m ? m[1] : index.TarballsVersion, tarball: tarball };
    return indexCache;
  });
}

function checkUpdate(force) {
  return Promise.all([installedVersion(), latestRelease(force)]).then(function (r) {
    var installed = r[0];
    var latest = r[1];
    return {
      // Without root the service runs jailed and cannot see the binaries:
      // `installed` is then unknown, not "missing".
      root: process.getuid() === 0,
      installed: installed,
      latest: latest.version,
      arch: latest.arch,
      updateAvailable: !!installed && compareVersions(installed, latest.version) < 0,
      checkedAt: new Date(latest.at).toISOString()
    };
  });
}

// --- Daemon control ---

// /etc/resolv.conf is a symlink on webOS (to /var/lib/misc/resolv.conf), and
// /proc/mounts lists the resolved path.
function resolvConfMounted() {
  try {
    var target = fs.realpathSync('/etc/resolv.conf');
    return fs.readFileSync('/proc/mounts', 'utf8').split('\n').some(function (l) {
      var mountPoint = l.split(' ')[1];
      return mountPoint === target || mountPoint === '/etc/resolv.conf';
    });
  } catch (e) { return false; }
}

// Created executable (start with the TV: on by default). An existing script
// keeps its mode, which is the user's "Start with the TV" choice.
function ensureInitScript() {
  if (!fs.existsSync(INIT_SCRIPT)) {
    fs.writeFileSync(INIT_SCRIPT, INIT_SCRIPT_BODY);
    fs.chmodSync(INIT_SCRIPT, 493); // 0755
  }
}

// Homebrew Channel runs init.d with run-parts, which skips files that are not
// executable: the script's exec bit is the "start with the TV" switch.
// null when Tailscale's boot script does not exist (not installed).
function getBootStart() {
  try {
    return (fs.statSync(INIT_SCRIPT).mode & 73) !== 0; // any x bit (0111)
  } catch (e) { return null; }
}

function setBootStart(on) {
  if (process.getuid() !== 0) throw new Error('The service needs root access to change settings');
  if (!fs.existsSync(INIT_SCRIPT)) {
    if (!on) return false;
    ensureInitScript();
    return true;
  }
  fs.chmodSync(INIT_SCRIPT, on ? 493 : 420); // 0755 / 0644
  return getBootStart();
}

function waitFor(check, timeoutMs) {
  var until = Date.now() + timeoutMs;
  function loop() {
    return Promise.resolve(check()).then(function (ok) {
      if (ok) return true;
      if (Date.now() > until) return false;
      return delay(500).then(loop);
    });
  }
  return loop();
}

function stopDaemon() {
  return daemonPids().then(function (pids) {
    if (!pids.length) return;
    return probe('kill', pids).then(function () {
      return waitFor(function () { return daemonPids().then(function (p) { return !p.length; }); }, 15000);
    }).then(function (stopped) {
      if (stopped) return;
      return daemonPids().then(function (p) { return probe('kill', ['-9'].concat(p)); }).then(function () { return delay(1000); });
    });
  });
}

// Starts tailscaled detached from this service (which exits when idle),
// the same way the boot script does.
function startDaemon() {
  return Promise.resolve().then(function () {
    if (!resolvConfMounted()) {
      fs.writeFileSync('/tmp/resolv.conf', fs.readFileSync('/etc/resolv.conf'));
      return run('mount', ['-o', 'bind', '/tmp/resolv.conf', '/etc/resolv.conf']);
    }
  }).then(function () {
    var log = fs.openSync(DAEMON_LOG, 'a');
    var child = childProcess.spawn(path.join(BIN_DIR, 'tailscaled'), [], {
      detached: true,
      stdio: ['ignore', log, log],
      env: Object.assign({}, process.env, { PATH: BIN_DIR + ':/usr/sbin:/usr/bin:/sbin:/bin' })
    });
    child.unref();
    fs.closeSync(log);
    return waitFor(function () { return fs.existsSync(SOCKET_PATH); }, 20000);
  });
}

// --- Install / update job ---

var job = { state: 'idle' }; // idle | running | done | error

function setJob(fields) {
  Object.keys(fields).forEach(function (k) { job[k] = fields[k]; });
}

function performUpdate(release) {
  var dist = release.tarball.replace(/\.tgz$/, '');
  var archive = path.join(WORK_DIR, release.tarball);
  var extracted = path.join(WORK_DIR, 'bin');
  var hadBinaries = BINARIES.every(function (b) { return fs.existsSync(path.join(BIN_DIR, b)); });

  return rmrf(WORK_DIR).then(function () {
    fs.mkdirSync(WORK_DIR);
    fs.mkdirSync(extracted);
    setJob({ step: 'Downloading Tailscale ' + release.version + '…', progress: 0 });
    return Promise.all([
      httpsGet(PKGS_URL + release.tarball, archive, function (p) { job.progress = p; }),
      httpsGet(PKGS_URL + release.tarball + '.sha256')
    ]);
  }).then(function (r) {
    setJob({ step: 'Verifying the download…', progress: null });
    var expected = (r[1].trim().split(/\s+/)[0] || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected) || expected !== r[0]) {
      throw new Error('Checksum mismatch: the download is corrupted or was tampered with');
    }
    return run('tar', ['-xzf', archive, '-C', extracted, '--strip-components=1',
      dist + '/tailscaled', dist + '/tailscale'], { timeout: 120000 });
  }).then(function () {
    return binaryVersion(path.join(extracted, 'tailscale'));
  }).then(function (v) {
    if (v !== release.version) throw new Error('The downloaded binaries do not run on this TV');
    // Copy next to the targets first (/tmp is another filesystem), so the
    // swap itself is just renames.
    setJob({ step: 'Preparing the new version…' });
    if (!fs.existsSync(BIN_DIR)) fs.mkdirSync(BIN_DIR); // no { recursive } on Node 8
    BINARIES.forEach(function (b) {
      fs.copyFileSync(path.join(extracted, b), path.join(BIN_DIR, b + '.new'));
      fs.chmodSync(path.join(BIN_DIR, b + '.new'), 493);
    });
    setJob({ step: 'Stopping Tailscale…' });
    return stopDaemon();
  }).then(function () {
    setJob({ step: 'Installing…' });
    BINARIES.forEach(function (b) {
      var target = path.join(BIN_DIR, b);
      if (fs.existsSync(target)) fs.renameSync(target, target + '.old');
      fs.renameSync(target + '.new', target);
    });
    ensureInitScript();
    if (fs.existsSync(SIMULATE_FAILURE_FLAG)) {
      fs.unlinkSync(SIMULATE_FAILURE_FLAG);
      fs.writeFileSync(path.join(BIN_DIR, 'tailscaled'), '#!/bin/sh\necho "simulated start failure" >&2\nexit 1\n');
    }
    setJob({ step: 'Starting Tailscale…' });
    return startDaemon();
  }).then(function (started) {
    if (started) {
      BINARIES.forEach(function (b) { try { fs.unlinkSync(path.join(BIN_DIR, b + '.old')); } catch (e) { /* none */ } });
      return;
    }
    if (!hadBinaries) throw new Error('Tailscale was installed but did not start; see ' + DAEMON_LOG);
    // Roll back to the previous binaries.
    setJob({ step: 'The new version did not start, restoring the previous one…' });
    return stopDaemon().then(function () {
      BINARIES.forEach(function (b) {
        var target = path.join(BIN_DIR, b);
        if (fs.existsSync(target + '.old')) fs.renameSync(target + '.old', target);
      });
      return startDaemon();
    }).then(function (restarted) {
      throw new Error('Tailscale ' + release.version + ' did not start, so the previous version was restored' +
        (restarted ? '' : ', but it did not start either; see ' + DAEMON_LOG));
    });
  }).then(function (result) {
    return rmrf(WORK_DIR).then(function () { return result; });
  }, function (err) {
    BINARIES.forEach(function (b) { try { fs.unlinkSync(path.join(BIN_DIR, b + '.new')); } catch (e) { /* none */ } });
    return rmrf(WORK_DIR).then(function () { throw err; });
  });
}

// Starts the install/update in the background; the UI polls getJob().
// `hold` keeps the service process alive while the job runs.
function startUpdate(hold) {
  if (job.state === 'running') return Promise.resolve(job);
  if (process.getuid() !== 0) return Promise.reject(new Error('The service needs root access to install Tailscale'));
  job = { state: 'running', step: 'Checking the latest version…', progress: null, startedAt: new Date().toISOString() };
  var release = hold ? hold() : function () {};
  latestRelease(true).then(function (rel) {
    setJob({ version: rel.version });
    return performUpdate(rel);
  }).then(function () {
    setJob({ state: 'done', step: 'Tailscale ' + job.version + ' is installed', progress: null });
  }, function (err) {
    setJob({ state: 'error', error: err && err.message ? err.message : String(err), progress: null });
  }).then(release);
  return Promise.resolve(job);
}

function getJob() {
  return job;
}

module.exports = {
  getBootStart: getBootStart,
  setBootStart: setBootStart,
  checkUpdate: checkUpdate,
  startUpdate: startUpdate,
  getJob: getJob,
  installedVersion: installedVersion,
  startDaemon: function () {
    return daemonPids().then(function (pids) {
      if (pids.length) return true;
      if (process.getuid() !== 0) throw new Error('The service needs root access to start Tailscale');
      if (!fs.existsSync(path.join(BIN_DIR, 'tailscaled'))) throw new Error('Tailscale is not installed');
      return startDaemon();
    }).then(function (ok) {
      if (!ok) throw new Error('tailscaled did not start; see ' + DAEMON_LOG);
      return { started: true };
    });
  }
};
