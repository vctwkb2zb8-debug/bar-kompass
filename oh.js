// Schlanker Parser für OSM-Öffnungszeiten (opening_hours).
// Deckt die üblichen Formate ab ("Mo-Fr 18:00-01:00; Sa 18:00-03:00; Su off", "24/7").
// Alles, was er nicht sicher versteht (Monate, Feiertagsdaten, Sonnenuntergang ...),
// wird als "unbekannt" gemeldet statt geraten.
'use strict';

const OH = (() => {
  const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
  const DAY_RE = /^(Mo|Tu|We|Th|Fr|Sa|Su)(?:\[[^\]]*\])?(?:-(Mo|Tu|We|Th|Fr|Sa|Su)(?:\[[^\]]*\])?)?$/;
  const UNSUPPORTED = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|week|easter|sunrise|sunset|dusk|dawn)\b|\d{4}/i;
  const DAY_START = new RegExp('^(?:(?:Mo|Tu|We|Th|Fr|Sa|Su|PH|SH)\\b)');

  // "18:00+" heißt "offenes Ende". Bei Bars nehmen wir dafür bis 2 Uhr nachts an.
  const OPEN_END = 1440 + 120;

  function toMin(t) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(t);
    if (!m) return null;
    const h = +m[1], mi = +m[2];
    if (h > 48 || mi > 59) return null;
    return h * 60 + mi;
  }

  function parseDays(sel) {
    // "Mo-Fr,Su" -> Set von Indizes; PH/SH werden ignoriert (keine Feiertagsdaten)
    const set = new Set();
    let onlyHolidays = true;
    for (const part of sel.split(',')) {
      const p = part.trim();
      if (p === 'PH' || p === 'SH') continue;
      const m = DAY_RE.exec(p);
      if (!m) return null;
      onlyHolidays = false;
      const a = DAYS.indexOf(m[1]);
      const b = m[2] ? DAYS.indexOf(m[2]) : a;
      for (let i = a; ; i = (i + 1) % 7) { set.add(i); if (i === b) break; }
    }
    return { set, onlyHolidays };
  }

  function parseTimes(str) {
    const out = [];
    for (const part of str.split(',')) {
      const p = part.trim();
      let m = /^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})(\+)?$/.exec(p);
      if (m) {
        const s = toMin(m[1]); let e = toMin(m[2]);
        if (s === null || e === null) return null;
        if (e <= s) e += 1440;
        out.push(m[3] ? [s, Math.max(e + 120, OPEN_END), true] : [s, e]);
        continue;
      }
      m = /^(\d{1,2}:\d{2})\+$/.exec(p);
      if (m) {
        const s = toMin(m[1]);
        if (s === null) return null;
        out.push([s, Math.max(s + 360, OPEN_END), true]);
        continue;
      }
      return null;
    }
    return out;
  }

  // Liefert Array[7] mit Zeitfenstern [startMin, endMin] oder null, wenn nicht verstanden.
  function parse(raw) {
    if (typeof raw !== 'string') return null;
    let s = raw.split('||')[0].replace(/"[^"]*"/g, '').trim();
    if (!s || s.length > 300) return null;
    if (/^24\/7$/.test(s)) return DAYS.map(() => [[0, 1440]]);
    if (UNSUPPORTED.test(s)) return null;
    // "Sa, Su 15:00-24:00" -> "Sa,Su 15:00-24:00"
    s = s.replace(/\b(Mo|Tu|We|Th|Fr|Sa|Su|PH|SH)((?:\[[^\]]*\])?)\s*,\s+(?=(?:Mo|Tu|We|Th|Fr|Sa|Su|PH|SH)\b)/g, '$1$2,');

    const week = DAYS.map(() => []);
    for (const ruleRaw of s.split(';')) {
      // ", Sa 10:00-14:00" ist eine Zusatzregel, die nichts überschreibt
      const sub = ruleRaw.split(/(?<=\d|\+|off|closed)\s*,\s*(?=(?:Mo|Tu|We|Th|Fr|Sa|Su|PH|SH)\b)/);
      for (let i = 0; i < sub.length; i++) {
        const rule = sub[i].trim();
        if (!rule) continue;
        const additional = i > 0;
        let days = new Set([0, 1, 2, 3, 4, 5, 6]);
        let rest = rule;
        if (DAY_START.test(rule)) {
          const sp = rule.indexOf(' ');
          const sel = sp === -1 ? rule : rule.slice(0, sp);
          rest = sp === -1 ? '' : rule.slice(sp + 1).trim();
          const d = parseDays(sel);
          if (!d) return null;
          if (d.onlyHolidays) continue;
          days = d.set;
        }
        let ranges;
        if (/^(off|closed)$/i.test(rest)) ranges = [];
        else if (rest === '' || /^open$/i.test(rest)) ranges = [[0, 1440]];
        else ranges = parseTimes(rest);
        if (!ranges) return null;
        for (const d of days) week[d] = additional ? week[d].concat(ranges) : ranges.slice();
      }
    }
    return week;
  }

  const fmt = (min) => {
    if (min > 0 && min % 1440 === 0) return '24:00';
    const m = ((min % 1440) + 1440) % 1440;
    return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
  };

  // Status zu einem Zeitpunkt: {state:'open'|'closed'|'unknown', text}
  function status(raw, date = new Date()) {
    if (!raw) return { state: 'unknown', text: 'Öffnungszeiten unbekannt' };
    const week = parse(raw);
    if (!week) return { state: 'unknown', text: 'Öffnungszeiten unklar' };
    const wd = (date.getDay() + 6) % 7;
    const prev = (wd + 6) % 7;
    const now = date.getHours() * 60 + date.getMinutes();

    for (const [s, e, openEnd] of week[wd]) {
      if (now >= s && now < e) {
        if (e - s >= 1440) return { state: 'open', text: 'rund um die Uhr geöffnet' };
        return { state: 'open', text: openEnd ? 'geöffnet, Ende offen' : 'geöffnet bis ' + fmt(e) };
      }
    }
    for (const [s, e, openEnd] of week[prev]) {
      if (e > 1440 && now < e - 1440) {
        return { state: 'open', text: openEnd ? 'geöffnet, Ende offen' : 'geöffnet bis ' + fmt(e) };
      }
    }
    // nächste Öffnung suchen
    for (let k = 0; k < 7; k++) {
      const d = (wd + k) % 7;
      const starts = week[d].map((r) => r[0]).filter((s) => k > 0 || s > now).sort((a, b) => a - b);
      if (starts.length) {
        const label = k === 0 ? 'heute' : k === 1 ? 'morgen' : ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'][d];
        return { state: 'closed', text: 'geschlossen, öffnet ' + label + ' ' + fmt(starts[0]) };
      }
    }
    return { state: 'closed', text: 'geschlossen' };
  }

  return { parse, status };
})();

if (typeof module !== 'undefined') module.exports = OH;
