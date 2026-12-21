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
var http = require('http');
var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var childProcess = require('child_process');

var PKGS_URL = 'https://pkgs.tailscale.com/stable/';
var BIN_DIR = '/media/developer/bin';
var INIT_SCRIPT = '/var/lib/webosbrew/init.d/tailscaled';
// The boot script ships in the service; init.d gets a symlink to it (as
// Homebrew Channel's guidelines ask), so it is updated with the app.
var BOOT_SCRIPT = require('path').join(__dirname, 'tailscaled-boot.sh');
// "Start with the TV" turned off: kept so an install does not recreate the link.
var BOOT_OFF_FLAG = '/var/lib/tailscale-manager/boot-disabled';
var DAEMON_LOG = '/tmp/tailscaled.log';
var WORK_DIR = '/tmp/tailscale-manager-update';
var SOCKET_PATH = '/var/run/tailscale/tailscaled.sock';
var BINARIES = ['tailscaled', 'tailscale'];
// Testing aid: if this file exists, the next install/update replaces the new
// tailscaled with a program that exits at once, so the start really fails
// and the rollback runs. The file is removed when used. Root-only folder.
var SIMULATE_FAILURE_FLAG = '/var/lib/tailscale-manager/simulate-start-failure';
var INDEX_CACHE_MS = 30 * 60 * 1000;
// Older versions: Tailscale's releases on GitHub (pkgs.tailscale.com keeps
// the old tarballs but lists only the latest). Stable = even minor version.
var RELEASES_URL = 'https://api.github.com/repos/tailscale/tailscale/releases?per_page=100';
var VERSIONS_CACHE_MS = 6 * 60 * 60 * 1000;
var MAX_MINORS = 5;

// The boot script written by versions before 1.0 (and by the original
// install script): such a plain file is replaced by the link to ours.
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
    var opts = require('url').parse(url);
    // GitHub's API refuses requests without a User-Agent.
    opts.headers = { 'User-Agent': 'tailscale-manager' };
    var host = opts.hostname;
    var req = https.get(opts, function (res) {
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
      var cut = tError('The download of {file} was interrupted; try again', { file: url.split('/').pop() });
      res.on('aborted', function () { reject(cut); });
      out.on('finish', function () {
        // A dropped connection can end the body early: say so, rather than
        // let the checksum check call the file tampered with.
        if (total && received !== total) reject(cut);
        else resolve(hash.digest('hex'));
      });
      res.pipe(out);
    });
    req.setTimeout(60000, function () { req.abort(); reject(tError('Connection to {host} timed out', { host: host })); });
    req.on('error', function (err) { reject(tError('Cannot reach {host}: {e}', { host: host, e: err.message })); });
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

function releaseFor(version, arch) {
  return { version: version, arch: arch, tarball: 'tailscale_' + version + '_' + arch + '.tgz' };
}

var versionsCache = null;

// The latest patch of each of the last MAX_MINORS stable versions, newest
// first, none newer than the stable track's latest.
function listVersions(force) {
  if (!force && versionsCache && Date.now() - versionsCache.at < VERSIONS_CACHE_MS) {
    return Promise.resolve(versionsCache.result);
  }
  return Promise.all([latestRelease(force), httpsGet(RELEASES_URL), installedVersion()]).then(function (r) {
    var latest = r[0];
    var releases;
    try { releases = JSON.parse(r[1]); } catch (e) { throw new Error('Unexpected answer from GitHub'); }
    var byMinor = {};
    releases.forEach(function (rel) {
      var m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(rel.tag_name || '');
      if (!m || rel.prerelease || rel.draft || Number(m[2]) % 2) return;
      var v = m[1] + '.' + m[2] + '.' + m[3];
      if (compareVersions(v, latest.version) > 0) return; // not on the stable track yet
      var key = m[1] + '.' + m[2];
      if (!byMinor[key] || compareVersions(v, byMinor[key].version) > 0) {
        byMinor[key] = { version: v, date: rel.published_at || null };
      }
    });
    var list = Object.keys(byMinor).map(function (k) { return byMinor[k]; })
      .sort(function (a, b) { return compareVersions(b.version, a.version); })
      .slice(0, MAX_MINORS);
    if (!list.length || list[0].version !== latest.version) list.unshift({ version: latest.version, date: null });
    var result = {
      installed: r[2],
      latest: latest.version,
      versions: list.map(function (v) {
        return { version: v.version, date: v.date, latest: v.version === latest.version };
      })
    };
    versionsCache = { at: Date.now(), result: result };
    return result;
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

function lstat(p) {
  try { return fs.lstatSync(p); } catch (e) { return null; }
}

function writeBootOff(off) {
  if (off) {
    try { fs.mkdirSync(path.dirname(BOOT_OFF_FLAG)); } catch (e) { /* exists */ }
    fs.writeFileSync(BOOT_OFF_FLAG, '');
  } else {
    try { fs.unlinkSync(BOOT_OFF_FLAG); } catch (e) { /* not there */ }
  }
}

// The packaged script must be executable for run-parts.
function fixBootScriptMode() {
  try { fs.chmodSync(BOOT_SCRIPT, 493); } catch (e) { /* not root */ }
}

function linkBootScript() {
  fixBootScriptMode();
  fs.symlinkSync(BOOT_SCRIPT, INIT_SCRIPT);
}

// Run at service start and after an install. A boot script written by an
// older version of this app (same content, a plain file) becomes the link,
// keeping its on/off state. Any other plain file (e.g. from the command-line
// installer) is left as it is.
function ensureInitScript() {
  if (process.getuid() !== 0) return;
  fixBootScriptMode();
  var st = lstat(INIT_SCRIPT);
  if (st && st.isFile()) {
    var body = '';
    try { body = fs.readFileSync(INIT_SCRIPT, 'utf8'); } catch (e) { return; }
    if (body !== INIT_SCRIPT_BODY) return;
    var on = (st.mode & 73) !== 0;
    fs.unlinkSync(INIT_SCRIPT);
    writeBootOff(!on);
    if (on) linkBootScript();
    return;
  }
  if (st && st.isSymbolicLink()) {
    // Points elsewhere (e.g. an older app id): point it here.
    var target = '';
    try { target = fs.readlinkSync(INIT_SCRIPT); } catch (e) { /* unreadable */ }
    if (target !== BOOT_SCRIPT) { fs.unlinkSync(INIT_SCRIPT); linkBootScript(); }
    return;
  }
  if (!st && !fs.existsSync(BOOT_OFF_FLAG) && fs.existsSync(path.join(BIN_DIR, 'tailscaled'))) linkBootScript();
}

// "Start with the TV". Our link present = on. A plain script (command-line
// installer) uses its exec bit, since run-parts skips non-executable files.
// null when Tailscale is not installed.
function getBootStart() {
  var st = lstat(INIT_SCRIPT);
  if (st && st.isSymbolicLink()) return fs.existsSync(INIT_SCRIPT);
  if (st) return (st.mode & 73) !== 0; // any x bit (0111)
  return fs.existsSync(path.join(BIN_DIR, 'tailscaled')) ? false : null;
}

function setBootStart(on) {
  if (process.getuid() !== 0) throw new Error('The service needs root access to change settings');
  var st = lstat(INIT_SCRIPT);
  if (st && st.isFile()) {
    fs.chmodSync(INIT_SCRIPT, on ? 493 : 420); // 0755 / 0644
    return getBootStart();
  }
  if (st) fs.unlinkSync(INIT_SCRIPT);
  writeBootOff(!on);
  if (on) linkBootScript();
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
// Without a TUN device tailscaled cannot create its network interface:
// userspace networking still joins the tailnet (the same choice the boot
// script makes).
function daemonArgs() {
  return fs.existsSync('/dev/net/tun') ? [] : ['--tun=userspace-networking'];
}

// The LocalAPI answers (any HTTP reply counts).
function localApiAnswers() {
  return new Promise(function (resolve) {
    var req = http.request({ socketPath: SOCKET_PATH, path: '/localapi/v0/status', method: 'GET',
      headers: { Host: 'local-tailscaled.sock', 'Sec-Tailscale': 'localapi' } }, function (res) {
      res.resume();
      resolve(true);
    });
    req.setTimeout(5000, function () { req.abort(); resolve(false); });
    req.on('error', function () { resolve(false); });
    req.end();
  });
}

// Only called with no tailscaled running. "Started" means: the socket is
// there, the process is still alive a few seconds later and the LocalAPI
// answers, so a version that crashes soon after starting is rolled back.
function startDaemon() {
  return Promise.resolve().then(function () {
    if (!resolvConfMounted()) {
      fs.writeFileSync('/tmp/resolv.conf', fs.readFileSync('/etc/resolv.conf'));
      return run('mount', ['-o', 'bind', '/tmp/resolv.conf', '/etc/resolv.conf']);
    }
  }).then(function () {
    // Left behind by a daemon that was killed: it would look like a running one.
    try { fs.unlinkSync(SOCKET_PATH); } catch (e) { /* none */ }
    // A fresh log for each start, so it does not grow without end in RAM.
    var log = fs.openSync(DAEMON_LOG, 'w');
    var child = childProcess.spawn(path.join(BIN_DIR, 'tailscaled'), daemonArgs(), {
      detached: true,
      stdio: ['ignore', log, log],
      env: Object.assign({}, process.env, { PATH: BIN_DIR + ':/usr/sbin:/usr/bin:/sbin:/bin' })
    });
    child.unref();
    fs.closeSync(log);
    return waitFor(function () { return fs.existsSync(SOCKET_PATH); }, 20000);
  }).then(function (socket) {
    if (!socket) return false;
    return daemonAnswers(30000);
  });
}

// Started = the LocalAPI answers while tailscaled still runs. Checked for up
// to `ms` (a busy TV can take a while); a daemon that exits fails at once.
function daemonAnswers(ms) {
  var until = Date.now() + ms;
  function loop() {
    return delay(1000).then(daemonPids).then(function (pids) {
      if (!pids.length) return false;
      return localApiAnswers().then(function (ok) {
        if (ok) return true;
        return Date.now() > until ? false : loop();
      });
    });
  }
  return loop();
}

// --- Install / update job ---

var job = { state: 'idle' }; // idle | running | done | error

// The job is also kept in this file: the service exits a few seconds after
// it goes idle, and the app must still read how the job ended.
var JOB_FILE = '/tmp/tailscale-manager-job.json';

function saveJob() {
  try { fs.writeFileSync(JOB_FILE, JSON.stringify(job)); } catch (e) { /* best effort */ }
}

// English text with {name} placeholders, and the key the app translates.
function fmt(key, vars) {
  return key.replace(/\{(\w+)\}/g, function (m, k) { return vars && vars[k] != null ? vars[k] : m; });
}
function step(key, vars) {
  return { step: fmt(key, vars), stepT: [key, vars || {}] };
}
function tError(key, vars) {
  var e = new Error(fmt(key, vars));
  e.t = [key, vars || {}];
  return e;
}

function setJob(fields) {
  Object.keys(fields).forEach(function (k) { job[k] = fields[k]; });
  saveJob();
}

function performUpdate(release) {
  var dist = release.tarball.replace(/\.tgz$/, '');
  var archive = path.join(WORK_DIR, release.tarball);
  var extracted = path.join(WORK_DIR, 'bin');
  var hadBinaries = BINARIES.every(function (b) { return fs.existsSync(path.join(BIN_DIR, b)); });

  return rmrf(WORK_DIR).then(function () {
    fs.mkdirSync(WORK_DIR);
    fs.mkdirSync(extracted);
    setJob(Object.assign(step('Downloading Tailscale {v}…', { v: release.version }), { progress: 0 }));
    return Promise.all([
      httpsGet(PKGS_URL + release.tarball, archive, function (p) { job.progress = p; }),
      httpsGet(PKGS_URL + release.tarball + '.sha256')
    ]);
  }).then(function (r) {
    setJob(Object.assign(step('Verifying the download…'), { progress: null }));
    var expected = (r[1].trim().split(/\s+/)[0] || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected) || expected !== r[0]) {
      throw tError('Checksum mismatch: the download is corrupted or was tampered with');
    }
    return run('tar', ['-xzf', archive, '-C', extracted, '--strip-components=1',
      dist + '/tailscaled', dist + '/tailscale'], { timeout: 120000 });
  }).then(function () {
    // /tmp is in RAM: free the archive (~30 MB) before copying the binaries.
    try { fs.unlinkSync(archive); } catch (e) { /* already gone */ }
    return binaryVersion(path.join(extracted, 'tailscale'));
  }).then(function (v) {
    if (v !== release.version) throw tError('The downloaded binaries do not run on this TV');
    // Copy next to the targets first (/tmp is another filesystem), so the
    // swap itself is just renames.
    setJob(step('Preparing the new version…'));
    if (!fs.existsSync(BIN_DIR)) fs.mkdirSync(BIN_DIR); // no { recursive } on Node 8
    BINARIES.forEach(function (b) {
      fs.copyFileSync(path.join(extracted, b), path.join(BIN_DIR, b + '.new'));
      fs.chmodSync(path.join(BIN_DIR, b + '.new'), 493);
    });
    setJob(step('Stopping Tailscale…'));
    return stopDaemon();
  }).then(function () {
    setJob(step('Installing…'));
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
    setJob(step('Starting Tailscale…'));
    return startDaemon();
  }).then(function (started) {
    if (started) {
      BINARIES.forEach(function (b) { try { fs.unlinkSync(path.join(BIN_DIR, b + '.old')); } catch (e) { /* none */ } });
      return;
    }
    if (!hadBinaries) throw tError('Tailscale was installed but did not start; see {log}', { log: DAEMON_LOG });
    // Roll back to the previous binaries.
    setJob(step('The new version did not start, restoring the previous one…'));
    return stopDaemon().then(function () {
      BINARIES.forEach(function (b) {
        var target = path.join(BIN_DIR, b);
        if (fs.existsSync(target + '.old')) fs.renameSync(target + '.old', target);
      });
      return startDaemon();
    }).then(function (restarted) {
      throw restarted
        ? tError('Tailscale {v} did not start, so the previous version was restored', { v: release.version })
        : tError('Tailscale {v} did not start; the previous version was restored but did not start either; see {log}',
          { v: release.version, log: DAEMON_LOG });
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
// Installs the latest version, or `version` when given: one of
// listVersions(). onInstalled(version, latest) runs after a success.
function startUpdate(hold, version, onInstalled) {
  if (job.state === 'running') return Promise.resolve(job);
  if (process.getuid() !== 0) return Promise.reject(new Error('The service needs root access to install Tailscale'));
  job = Object.assign(step('Checking the version…'), { state: 'running', progress: null, startedAt: new Date().toISOString() });
  saveJob();
  var release = hold ? hold() : function () {};
  var latest = null;
  latestRelease(true).then(function (rel) {
    latest = rel.version;
    if (!version || version === rel.version) return rel;
    return listVersions(false).then(function (list) {
      var ok = list.versions.some(function (v) { return v.version === version; });
      if (!ok) throw new Error('Tailscale ' + version + ' is not one of the versions offered');
      return releaseFor(version, rel.arch);
    });
  }).then(function (rel) {
    setJob({ version: rel.version });
    return performUpdate(rel);
  }).then(function () {
    setJob(Object.assign(step('Tailscale {v} is installed', { v: job.version }), { state: 'done', progress: null }));
    if (onInstalled) { try { onInstalled(job.version, latest); } catch (e) { /* best effort */ } }
  }, function (err) {
    setJob({ state: 'error', error: err && err.message ? err.message : String(err), errorT: (err && err.t) || null, progress: null });
  }).then(release);
  return Promise.resolve(job);
}

// A fresh process has an idle job: the last one is in JOB_FILE. A job
// still "running" there was cut short by the service's own end.
function getJob() {
  if (job.state !== 'idle') return job;
  try {
    var last = JSON.parse(fs.readFileSync(JOB_FILE, 'utf8'));
    if (last.state === 'running') {
      last.state = 'error';
      var e = tError('The installation was interrupted; try again');
      last.error = e.message;
      last.errorT = e.t;
    }
    return last;
  } catch (e) {
    return job;
  }
}

module.exports = {
  listVersions: listVersions,
  ensureInitScript: ensureInitScript,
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
