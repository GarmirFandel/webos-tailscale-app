/*
 * Languages of the texts the service shows itself: the TV notifications.
 * The app translates everything else (app/js/i18n.js); the service sends it
 * English texts with their key (stepT/errorT in the install job).
 */
'use strict';

var childProcess = require('child_process');

var LANGS = ['en', 'it', 'es', 'fr', 'de', 'pt', 'nl', 'pl'];

var NOTIFY = {
  en: {
    tsTitle: 'Tailscale update available',
    tsText: 'Tailscale {latest} is available (this TV has {installed}). Open Tailscale Manager to install it.',
    appTitle: 'Tailscale Manager update available',
    appText: 'Version {latest} is available (this TV has {installed}). Open Homebrew Channel to install it.',
    open: 'Open', later: 'Later'
  },
  it: {
    tsTitle: 'Aggiornamento di Tailscale disponibile',
    tsText: 'È disponibile Tailscale {latest} (su questa TV c\'è la {installed}). Apri Tailscale Manager per installarlo.',
    appTitle: 'Aggiornamento di Tailscale Manager disponibile',
    appText: 'È disponibile la versione {latest} (su questa TV c\'è la {installed}). Apri Homebrew Channel per installarla.',
    open: 'Apri', later: 'Più tardi'
  },
  es: {
    tsTitle: 'Actualización de Tailscale disponible',
    tsText: 'Tailscale {latest} está disponible (este televisor tiene la {installed}). Abre Tailscale Manager para instalarla.',
    appTitle: 'Actualización de Tailscale Manager disponible',
    appText: 'La versión {latest} está disponible (este televisor tiene la {installed}). Abre Homebrew Channel para instalarla.',
    open: 'Abrir', later: 'Más tarde'
  },
  fr: {
    tsTitle: 'Mise à jour de Tailscale disponible',
    tsText: 'Tailscale {latest} est disponible (ce téléviseur a la {installed}). Ouvrez Tailscale Manager pour l\'installer.',
    appTitle: 'Mise à jour de Tailscale Manager disponible',
    appText: 'La version {latest} est disponible (ce téléviseur a la {installed}). Ouvrez Homebrew Channel pour l\'installer.',
    open: 'Ouvrir', later: 'Plus tard'
  },
  de: {
    tsTitle: 'Tailscale-Update verfügbar',
    tsText: 'Tailscale {latest} ist verfügbar (auf diesem Fernseher: {installed}). Öffne Tailscale Manager, um es zu installieren.',
    appTitle: 'Tailscale Manager-Update verfügbar',
    appText: 'Version {latest} ist verfügbar (auf diesem Fernseher: {installed}). Öffne Homebrew Channel, um sie zu installieren.',
    open: 'Öffnen', later: 'Später'
  },
  pt: {
    tsTitle: 'Atualização do Tailscale disponível',
    tsText: 'O Tailscale {latest} está disponível (esta TV tem a {installed}). Abra o Tailscale Manager para instalá-lo.',
    appTitle: 'Atualização do Tailscale Manager disponível',
    appText: 'A versão {latest} está disponível (esta TV tem a {installed}). Abra o Homebrew Channel para instalá-la.',
    open: 'Abrir', later: 'Mais tarde'
  },
  nl: {
    tsTitle: 'Tailscale-update beschikbaar',
    tsText: 'Tailscale {latest} is beschikbaar (deze tv heeft {installed}). Open Tailscale Manager om het te installeren.',
    appTitle: 'Tailscale Manager-update beschikbaar',
    appText: 'Versie {latest} is beschikbaar (deze tv heeft {installed}). Open Homebrew Channel om die te installeren.',
    open: 'Openen', later: 'Later'
  },
  pl: {
    tsTitle: 'Dostępna aktualizacja Tailscale',
    tsText: 'Dostępny jest Tailscale {latest} (ten telewizor ma {installed}). Otwórz Tailscale Manager, aby go zainstalować.',
    appTitle: 'Dostępna aktualizacja Tailscale Manager',
    appText: 'Dostępna jest wersja {latest} (ten telewizor ma {installed}). Otwórz Homebrew Channel, aby ją zainstalować.',
    open: 'Otwórz', later: 'Później'
  }
};

// 'it-IT' -> 'it'; English for anything else.
function pick(code) {
  var c = String(code || '').toLowerCase().split(/[-_]/)[0];
  return LANGS.indexOf(c) >= 0 ? c : 'en';
}

// The TV's menu language (e.g. 'it-IT'), cached for a minute.
var tvCache = null;
function tvLocale() {
  if (tvCache && Date.now() - tvCache.at < 60000) return Promise.resolve(tvCache.value);
  return new Promise(function (resolve) {
    childProcess.execFile('luna-send', ['-n', '1', '-f', 'luna://com.webos.settingsservice/getSystemSettings',
      '{"keys":["localeInfo"]}'], { timeout: 10000 }, function (err, out) {
      var value = '';
      try {
        var info = JSON.parse(out).settings.localeInfo;
        value = (info.locales && info.locales.UI) || '';
      } catch (e) { /* unknown: English */ }
      if (!err || value) tvCache = { at: Date.now(), value: value };
      resolve(value);
    });
  });
}

// The language chosen in the app ('auto': the TV's).
function resolve(setting) {
  if (setting && setting !== 'auto') return Promise.resolve(pick(setting));
  return tvLocale().then(pick);
}

function notifyTexts(lang) {
  var d = NOTIFY[lang] || NOTIFY.en;
  return function (key, vars) {
    return String(d[key] || NOTIFY.en[key]).replace(/\{(\w+)\}/g, function (m, k) {
      return vars && vars[k] != null ? vars[k] : m;
    });
  };
}

module.exports = { LANGS: LANGS, pick: pick, tvLocale: tvLocale, resolve: resolve, notifyTexts: notifyTexts };
