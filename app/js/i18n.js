/*
 * Translations. The English text is the key: I18N.t('Connected') gives the
 * text in the current language, or the English one when a translation is
 * missing. {name} placeholders are filled from `vars`. A translation can be
 * { one, few, many, other }, picked by vars.n (plural rules of the language).
 * Each language adds its texts from js/lang/<code>.js.
 */
var I18N = (function () {
  'use strict';

  // In their own language, for the language list.
  var NAMES = {
    en: 'English', it: 'Italiano', es: 'Español', fr: 'Français',
    de: 'Deutsch', pt: 'Português', nl: 'Nederlands', pl: 'Polski'
  };
  var dicts = {
    // English needs only its plurals.
    en: {
      '{n} days ago': { one: '{n} day ago', other: '{n} days ago' },
      'The key of this TV expires in {n} days. Renew it, or turn off key expiry for this TV in the Tailscale admin console.': {
        one: 'The key of this TV expires in {n} day. Renew it, or turn off key expiry for this TV in the Tailscale admin console.',
        other: 'The key of this TV expires in {n} days. Renew it, or turn off key expiry for this TV in the Tailscale admin console.'
      }
    }
  };
  var lang = 'en';

  // 'it-IT' -> 'it'; English for anything else.
  function pick(code) {
    var c = String(code || '').toLowerCase().split(/[-_]/)[0];
    return NAMES[c] ? c : 'en';
  }

  function plural(n) {
    try { return new Intl.PluralRules(lang).select(n); } catch (e) { return n === 1 ? 'one' : 'other'; }
  }

  function fill(s, vars) {
    return s.replace(/\{(\w+)\}/g, function (m, k) { return vars && vars[k] != null ? vars[k] : m; });
  }

  function t(key, vars) {
    var s = (dicts[lang] && dicts[lang][key]) || dicts.en[key] || key;
    if (typeof s === 'object') {
      var forms = s;
      s = forms[plural(vars && vars.n)] || forms.other;
      if (!s) s = key;
    }
    return fill(s, vars);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // As t(), for HTML: the text is escaped, the vars (already HTML) are not.
  function html(key, vars) {
    var marks = {};
    Object.keys(vars || {}).forEach(function (k) { marks[k] = '\u0001' + k + '\u0002'; });
    return esc(t(key, marks)).replace(/\u0001(\w+)\u0002/g, function (m, k) { return vars[k]; });
  }

  // Static texts in index.html: data-i18n (text), data-i18n-aria (aria-label).
  function applyStatic(root) {
    Array.prototype.forEach.call((root || document).querySelectorAll('[data-i18n]'), function (el) {
      if (!el.__en) el.__en = el.getAttribute('data-i18n') || el.textContent.trim();
      el.textContent = t(el.__en);
    });
    Array.prototype.forEach.call((root || document).querySelectorAll('[data-i18n-aria]'), function (el) {
      el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria')));
    });
    document.documentElement.lang = lang;
  }

  return {
    NAMES: NAMES,
    codes: function () { return Object.keys(NAMES); },
    pick: pick,
    add: function (code, dict) {
      dicts[code] = dicts[code] || {};
      Object.keys(dict).forEach(function (k) { dicts[code][k] = dict[k]; });
    },
    get lang() { return lang; },
    // Returns true when the language changed.
    set: function (code) {
      var c = pick(code);
      if (c === lang) return false;
      lang = c;
      applyStatic();
      return true;
    },
    t: t,
    html: html,
    applyStatic: applyStatic
  };
})();
