/*
 * Patient search: by ID (full or partial) or by name, any case, extra spaces ignored,
 * and tolerant of small spelling mistakes ("Taliun Selvarn" finds "Taliun Selvarin").
 * The patient list is kept in memory and rebuilt only after a change, so a search over
 * 10,000 patients takes a few milliseconds.
 */
'use strict';
const R = require('./rules');
let index = null, version = 0, builtFor = -1;

function changed() { version++; }
function norm(s) { return R.squash(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, ''); }

function build(q) {
  const rows = q.all(`SELECT p.patient_id, p.full_name, p.first_name, p.surname, p.sex, p.date_of_birth, p.lga,
      (SELECT MAX(visit_date) FROM visits v WHERE v.patient_id = p.patient_id) AS last_visit,
      (SELECT COUNT(*) FROM visits v WHERE v.patient_id = p.patient_id) AS visits
    FROM patients p`);
  index = rows.map(r => {
    const name = norm(r.full_name);
    return Object.assign(r, { _name: name, _tokens: name.split(' ').filter(Boolean), _num: Number(String(r.patient_id).replace(/\D/g, '')) || 0, _id: r.patient_id.toLowerCase() });
  });
  builtFor = version;
}

/** Damerau-Levenshtein distance (a swap of two letters counts as one mistake) */
function distance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d = [];
  for (let i = 0; i <= a.length; i++) { d[i] = [i]; }
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      if (d[i][j] < rowMin) rowMin = d[i][j];
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length][b.length];
}
/** how well one typed word matches one name word: 1 = exact ... 0 = no match */
function wordScore(t, w) {
  if (w === t) return 1;
  if (w.startsWith(t)) return t.length >= 2 ? 0.9 : 0.5;
  if (t.length >= 3 && w.includes(t)) return 0.7;
  if (t.length >= 4) {
    const allowed = t.length >= 8 ? 2 : 1;
    const dist = Math.min(distance(t, w, allowed), w.length > t.length ? distance(t, w.slice(0, t.length), allowed) : allowed + 1);
    if (dist <= allowed) return 0.65 - dist * 0.1;
  }
  return 0;
}

/**
 * search(q, text) -> up to 10 patients, best first:
 *   { patient_id, full_name, sex, date_of_birth, age, lga, last_visit, visits, match }
 */
function search(q, text, limit) {
  limit = limit || 10;
  if (!index || builtFor !== version) build(q);
  const s = norm(text);
  if (s.length < 2) return { results: [], total: 0 };
  const out = [];
  // 1. looks like an ID: "SY-0078", "sy78", "0078", "78"
  const idm = s.replace(/\s/g, '').match(/^(?:sy)?-?(\d+)$/);
  if (idm) {
    const digits = idm[1], n = Number(digits);
    for (const p of index) {
      const pd = String(p._num);
      let score = 0;
      if (p._num === n) score = 3;                                   // exact ID
      else if (p._id.replace(/\D/g, '').includes(digits)) score = 2 - (p._id.replace(/\D/g, '').indexOf(digits) / 10) - pd.length / 100; // partial
      if (score) out.push({ p, score, match: p._num === n ? 'Exact ID' : 'Part of ID' });
    }
  } else {
    // 2. name: every typed word must match some word of the name
    const tokens = s.split(' ').filter(Boolean);
    for (const p of index) {
      let total = 0, ok = true, exactAll = true;
      for (const t of tokens) {
        let best = 0;
        for (const w of p._tokens) { const sc = wordScore(t, w); if (sc > best) best = sc; if (best === 1) break; }
        if (!best) { ok = false; break; }
        if (best < 0.9) exactAll = false;
        total += best;
      }
      if (!ok) { // also allow the two words typed joined or the ID typed with text
        if (p._name.replace(/ /g, '').includes(s.replace(/ /g, '')) && s.length >= 4) out.push({ p, score: 1.2, match: 'Name' });
        continue;
      }
      out.push({ p, score: total / tokens.length + (p._name === s ? 1 : 0) + (p._name.startsWith(s) ? 0.3 : 0), match: exactAll ? 'Name' : 'Similar spelling' });
    }
  }
  out.sort((a, b) => b.score - a.score || (b.p.last_visit || '').localeCompare(a.p.last_visit || '') || a.p.patient_id.localeCompare(b.p.patient_id));
  const today = R.todayIso();
  return {
    total: out.length,
    results: out.slice(0, limit).map(({ p, match }) => ({
      patient_id: p.patient_id, full_name: p.full_name, sex: p.sex, date_of_birth: p.date_of_birth, age: R.ageOn(p.date_of_birth, today),
      lga: p.lga, last_visit: p.last_visit, visits: p.visits, match
    }))
  };
}

module.exports = { search, changed, distance };
