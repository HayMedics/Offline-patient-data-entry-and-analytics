/*
 * HayMedics Hospital - server actions (the "API")
 * ------------------------------------------------
 * Each action says which roles may use it. The server checks the role of the
 * signed-in account itself: the browser can never choose its own role.
 */
'use strict';
const R = require('./rules');
const store = require('./db');
const S = require('./search');
const { q } = store;

const ROLES = ['Admin', 'Data Manager', 'Data Entry Clerk', 'Clinician/Viewer'];
const ALL = ROLES, EDIT = ['Admin', 'Data Manager'], ENTRY = ['Admin', 'Data Manager', 'Data Entry Clerk'], VIEW = ['Admin', 'Data Manager', 'Clinician/Viewer'], ADMIN = ['Admin'];

const ok = (data, message) => ({ success: true, data, message });
const fail = (message, extra) => Object.assign({ success: false, message }, extra || {});
const J = s => { try { return JSON.parse(s || '[]'); } catch (_) { return []; } };
const pct = (a, b) => b ? Math.round(a / b * 1000) / 10 : 0;

/* ---------- filters shared by lists, dashboard and reports ---------- */
function filterSql(f, alias) {
  f = f || {}; const a = alias ? alias + '.' : '';
  const w = [], p = [];
  if (f.from) { w.push(a + 'visit_date >= ?'); p.push(f.from); }
  if (f.to) { w.push(a + 'visit_date <= ?'); p.push(f.to); }
  if (f.facility) { w.push(a + 'facility_code = ?'); p.push(f.facility); }
  if (f.lga) { w.push(a + 'lga = ?'); p.push(f.lga); }
  if (f.sex) { w.push(a + 'sex = ?'); p.push(f.sex); }
  if (f.diagnosis) { w.push(a + 'diagnosis_code = ?'); p.push(f.diagnosis); }
  return { where: w.length ? ' WHERE ' + w.join(' AND ') : '', and: w.length ? ' AND ' + w.join(' AND ') : '', params: p };
}
/* a chart segment that was clicked: { field: value, ... } -> extra SQL */
const SEGMENT_FIELDS = { disease_category: 'disease_category', facility_code: 'facility_code', bmi_category: 'bmi_category', diagnosis_code: 'diagnosis_code',
  sex: 'sex', age_group: 'age_group', lga: 'lga', smoker: 'smoker', bp_category: 'bp_category', bp_simple: 'bp_simple', visit_type: 'visit_type',
  glucose_category: 'glucose_category', complete: 'complete' };
function segmentSql(seg) {
  const w = [], p = [];
  Object.keys(seg || {}).forEach(k => {
    const v = seg[k];
    if (k === 'month') { w.push("substr(visit_date, 1, 7) = ?"); p.push(v); }
    else if (k === 'obese') { w.push('bmi >= 30'); }
    else if (k === 'high_bp') { w.push("bp_simple = 'High'"); }
    else if (k === 'flag') { w.push('clinical_flags LIKE ?'); p.push('%"' + String(v).replace(/[^a-z0-9_]/gi, '') + '"%'); }
    else if (k === 'dq') { w.push("dq_flags <> '[]'"); }
    else if (SEGMENT_FIELDS[k]) { if (v === null || v === '(none)') w.push(SEGMENT_FIELDS[k] + ' IS NULL'); else { w.push(SEGMENT_FIELDS[k] + ' = ?'); p.push(v); } }
  });
  return { sql: w.length ? ' AND ' + w.join(' AND ') : '', params: p };
}

/* ---------- writing visits ---------- */
function lookups() { return store.lookups(); }
function prevVisits(pid, date, exceptId) { return q.get('SELECT COUNT(*) AS n FROM visits WHERE patient_id = ? AND visit_date < ? AND visit_id <> ?', pid, date, exceptId || 0).n; }
function computedFor(p, v, L, visitType) {
  return R.compute(Object.assign({}, v, { first_name: p.first_name, surname: p.surname, sex: p.sex, date_of_birth: p.date_of_birth, lga: p.lga, blood_group: p.blood_group }), L,
    { previousVisits: prevVisits(p.patient_id, v.visit_date, v.visit_id), visitType });
}
const VISIT_COLS = ['weight_kg', 'height_m', 'systolic_bp', 'diastolic_bp', 'fasting_glucose_mmolL', 'diagnosis_code', 'facility_code', 'smoker'];
const COMPUTED_COLS = ['age_at_visit', 'age_group', 'bmi', 'bmi_category', 'bp_category', 'bp_simple', 'glucose_category', 'diagnosis_name', 'disease_category', 'facility_name', 'facility_type', 'visit_type'];
function writeComputed(visitId, c) {
  q.run('UPDATE visits SET ' + COMPUTED_COLS.map(k => k + ' = ?').join(', ') + ', clinical_flags = ?, complete = ? WHERE visit_id = ?',
    ...COMPUTED_COLS.map(k => c[k] == null ? null : c[k]), JSON.stringify(c.clinical_flags), c.complete, visitId);
}
/** recompute stored columns (after a lookup or patient change) */
function recompute(where, params) {
  const L = lookups(); let n = 0;
  q.all('SELECT v.*, p.first_name, p.surname, p.sex, p.date_of_birth, p.lga, p.blood_group FROM visits v JOIN patients p USING (patient_id) ' + (where || ''), ...(params || [])).forEach(v => {
    writeComputed(v.visit_id, computedFor(v, v, L, v.visit_type)); n++;
  });
  return n;
}

/* turn the form into what validateForm expects */
function formFrom(patient, visit) {
  return {
    first_name: patient.first_name, surname: patient.surname, sex: patient.sex, date_of_birth: patient.date_of_birth, lga: patient.lga, blood_group: patient.blood_group,
    visit_date: visit.visit_date, weight_kg: visit.weight_kg, height_cm: visit.height_cm, systolic_bp: visit.systolic_bp, diastolic_bp: visit.diastolic_bp,
    fasting_glucose_mmolL: visit.fasting_glucose_mmolL, diagnosis_code: visit.diagnosis_code, facility_code: visit.facility_code, smoker: visit.smoker
  };
}
function duplicatesOf(first, surname, dob, exceptId) {
  return q.all(`SELECT patient_id, full_name, date_of_birth, sex, lga FROM patients WHERE lower(first_name) = lower(?) AND lower(surname) = lower(?) AND date_of_birth = ? AND patient_id <> ?`,
    first, surname, dob, exceptId || '');
}

const A = {};
function def(name, roles, fn) { A[name] = { roles, fn }; }

/* ---------- sign-in ---------- */
def('login', null, (args, _u, ctx) => {
  const [username, password] = args;
  const u = q.get('SELECT * FROM users WHERE username = ? COLLATE NOCASE', R.squash(username));
  if (!u || !store.checkPassword(password, u.password_hash)) return fail('Wrong username or password.');
  if (!u.active) return fail('This account is switched off. Ask the Admin.');
  q.run('UPDATE users SET last_login = ? WHERE id = ?', store.now(), u.id);
  return ok({ token: store.Sessions.create(u.id), user: { id: u.id, username: u.username, full_name: u.full_name, role: u.role, must_change: u.must_change } });
});
def('changePassword', ALL, ([oldPw, newPw], u) => {
  const row = q.get('SELECT password_hash FROM users WHERE id = ?', u.id);
  if (!store.checkPassword(oldPw, row.password_hash)) return fail('Your current password is wrong.');
  if (String(newPw || '').length < 8) return fail('Use at least 8 characters.');
  q.run('UPDATE users SET password_hash = ?, must_change = 0 WHERE id = ?', store.hashPassword(newPw), u.id);
  store.audit(u, 'password', 'user', u.id, null, null, 'Changed own password');
  return ok(null, 'Password changed');
});

def('bootstrap', ALL, (_a, u) => {
  const L = lookups(), st = L.settings;
  const range = q.get('SELECT MIN(visit_date) AS min, MAX(visit_date) AS max, MAX(CASE WHEN visit_date <= ? THEN visit_date END) AS last FROM visits', R.todayIso());
  return ok({
    user: u, lookups: L, roles: ROLES,
    settings: { hospital: st['Hospital name'] || 'HayMedics Hospital', followUpDays: Number(st['Follow-up days'] || 28), htnCode: st['Hypertension code'] || 'HTN', dmCode: st['Diabetes code'] || 'T2DM' },
    dataRange: range, today: R.todayIso(), limits: R.LIMITS, soft: R.SOFT
  });
});

/* ---------- search and patients ---------- */
def('searchPatients', ALL, ([text]) => ok(S.search(q, text)));

def('getPatient', ALL, ([id]) => {
  const p = q.get('SELECT * FROM patients WHERE patient_id = ?', R.normPatientId(id));
  if (!p) return fail('Patient not found');
  const visits = q.all('SELECT * FROM visits WHERE patient_id = ? ORDER BY visit_date DESC, visit_id DESC', p.patient_id).map(v => Object.assign(v, { clinical_flags: J(v.clinical_flags), dq_flags: J(v.dq_flags) }));
  const latest = visits[0] || null;
  const notes = J(p.dq_notes).map(t => ({ text: t, where: 'Patient record' }));
  visits.forEach(v => v.dq_flags.forEach(t => notes.push({ text: t, where: 'Visit ' + R.toDmy(v.visit_date) })));
  if (latest && latest.facility_name === 'Unknown code') notes.push({ text: 'Unknown facility code ' + latest.facility_code, where: 'Latest visit' });
  const smoker = latest ? latest.smoker : null;
  return ok({
    patient: Object.assign(p, { dq_notes: J(p.dq_notes), age_now: R.ageOn(p.date_of_birth, R.todayIso()) }),
    visits, latest, smoker, notes,
    first_visit: visits.length ? visits[visits.length - 1].visit_date : null, total_visits: visits.length,
    audit: q.all("SELECT at, user_name, action, entity, entity_id, note FROM audit_log WHERE (entity = 'patient' AND entity_id = ?) OR (entity = 'visit' AND entity_id IN (SELECT CAST(visit_id AS TEXT) FROM visits WHERE patient_id = ?)) ORDER BY id DESC LIMIT 50", p.patient_id, p.patient_id)
  });
});

def('checkDuplicatePatient', ENTRY, ([f]) => {
  f = f || {};
  const first = R.properCase(f.first_name), sur = R.properCase(f.surname), dob = R.parseDate(f.date_of_birth);
  if (!first || !sur || !dob) return ok([]);
  return ok(duplicatesOf(first, sur, dob, f.except));
});

def('listPatients', ALL, ([opt]) => {
  opt = opt || {};
  const w = [], p = [];
  if (opt.text) { const ids = S.search(q, opt.text, 500).results.map(r => r.patient_id); if (!ids.length) return ok({ rows: [], total: 0 }); w.push('p.patient_id IN (' + ids.map(() => '?').join(',') + ')'); p.push(...ids); }
  if (opt.lga) { w.push('p.lga = ?'); p.push(opt.lga); }
  if (opt.sex) { w.push('p.sex = ?'); p.push(opt.sex); }
  const where = w.length ? ' WHERE ' + w.join(' AND ') : '';
  const total = q.get('SELECT COUNT(*) AS n FROM patients p' + where, ...p).n;
  const size = Math.min(500, opt.pageSize || 50), page = Math.max(0, opt.page || 0);
  const sort = { name: 'p.full_name', id: 'p.patient_id', last: 'last_visit DESC' }[opt.sort] || 'p.patient_id';
  const rows = q.all(`SELECT p.patient_id, p.full_name, p.sex, p.date_of_birth, p.lga, p.blood_group, p.source,
      (SELECT COUNT(*) FROM visits v WHERE v.patient_id = p.patient_id) AS visits,
      (SELECT MAX(visit_date) FROM visits v WHERE v.patient_id = p.patient_id) AS last_visit
    FROM patients p` + where + ' ORDER BY ' + sort + ' LIMIT ? OFFSET ?', ...p, size, page * size);
  const today = R.todayIso(); rows.forEach(r => { r.age = R.ageOn(r.date_of_birth, today); });
  return ok({ rows, total, page, pageSize: size });
});

/* ---------- saving a visit (registers the patient when new) ---------- */
def('saveVisit', ENTRY, ([input], u) => {
  input = input || {};
  const L = lookups();
  const confirmed = input.confirmed || {};
  let existing = input.patient_id ? q.get('SELECT * FROM patients WHERE patient_id = ?', R.normPatientId(input.patient_id)) : null;
  if (input.patient_id && !existing) return fail('Patient ' + input.patient_id + ' not found.');
  // For an existing patient the stored details are used; a clerk may only fill details that are still blank.
  const pin = Object.assign({}, input.patient || {});
  if (existing) ['first_name', 'surname', 'sex', 'date_of_birth', 'blood_group', 'lga'].forEach(k => { if (existing[k]) pin[k] = existing[k]; });
  const chk = R.validateForm(formFrom(pin, input.visit || {}), L, { confirmed });
  if (Object.keys(chk.errors).length) return fail('Please fix the highlighted fields.', { errors: chk.errors, warnings: chk.warnings });
  if (chk.unconfirmed.length) return fail('Please confirm the unusual values.', { warnings: chk.warnings, needConfirm: chk.unconfirmed });
  const c = chk.clean;

  let pid;
  if (existing) {
    pid = existing.patient_id;
    if (q.get('SELECT 1 FROM visits WHERE patient_id = ? AND visit_date = ?', pid, c.visit_date)) return fail(existing.full_name + ' already has a visit on ' + R.toDmy(c.visit_date) + '. Open it from the patient profile instead.', { errors: { visit_date: 'This patient already has a visit on this date.' } });
    const fill = {};
    ['sex', 'date_of_birth', 'blood_group', 'lga'].forEach(k => { if (!existing[k] && c[k]) fill[k] = c[k]; });
    if (Object.keys(fill).length) {
      q.run('UPDATE patients SET ' + Object.keys(fill).map(k => k + ' = ?').join(', ') + ', updated_at = ? WHERE patient_id = ?', ...Object.values(fill), store.now(), pid);
      store.audit(u, 'complete', 'patient', pid, null, fill, 'Missing details filled in while adding a visit');
      existing = q.get('SELECT * FROM patients WHERE patient_id = ?', pid);
    }
  } else {
    const dups = duplicatesOf(c.first_name, c.surname, c.date_of_birth);
    if (dups.length && !input.confirmNewDespiteDuplicate) return fail('A patient with the same name and date of birth already exists.', { duplicates: dups });
    pid = R.formatPatientId(store.nextPatientNumber());
    const full = c.first_name + ' ' + c.surname;
    q.run(`INSERT INTO patients (patient_id, first_name, surname, full_name, sex, date_of_birth, blood_group, lga, source, created_by, created_at) VALUES (?,?,?,?,?,?,?,?, 'form', ?, ?)`,
      pid, c.first_name, c.surname, full, c.sex, c.date_of_birth, c.blood_group, c.lga, u.id, store.now());
    store.audit(u, 'create', 'patient', pid, null, { full_name: full, sex: c.sex, date_of_birth: c.date_of_birth, blood_group: c.blood_group, lga: c.lga });
    existing = q.get('SELECT * FROM patients WHERE patient_id = ?', pid);
  }
  const v = { visit_date: c.visit_date, weight_kg: c.weight_kg, height_m: c.height_m, systolic_bp: c.systolic_bp, diastolic_bp: c.diastolic_bp, fasting_glucose_mmolL: c.fasting_glucose_mmolL,
    diagnosis_code: c.diagnosis_code, facility_code: c.facility_code, smoker: c.smoker };
  const comp = computedFor(existing, v, L);
  const r = q.run(`INSERT INTO visits (patient_id, visit_date, ${VISIT_COLS.join(', ')}, entered_by, entered_by_name, created_at, source) VALUES (?, ?, ${VISIT_COLS.map(() => '?').join(', ')}, ?, ?, ?, 'form')`,
    pid, v.visit_date, ...VISIT_COLS.map(k => v[k]), u.id, u.full_name, store.now());
  const vid = Number(r.lastInsertRowid);
  writeComputed(vid, comp);
  store.audit(u, 'create', 'visit', vid, null, Object.assign({ patient_id: pid }, v, { warnings_confirmed: Object.keys(confirmed).filter(k => confirmed[k]) }));
  S.changed();
  return ok({ patient_id: pid, visit_id: vid, full_name: existing.full_name, computed: comp }, 'Saved: ' + existing.full_name + ' (' + pid + '), visit ' + R.toDmy(v.visit_date));
});

def('updateVisit', EDIT, ([visitId, input], u) => {
  const before = q.get('SELECT * FROM visits WHERE visit_id = ?', Number(visitId));
  if (!before) return fail('Visit not found');
  const p = q.get('SELECT * FROM patients WHERE patient_id = ?', before.patient_id);
  const L = lookups();
  const chk = R.validateForm(formFrom(p, input.visit || {}), L, { confirmed: input.confirmed || {} });
  // the clerk's patient details are not edited here
  ['first_name', 'surname', 'sex', 'date_of_birth', 'lga', 'blood_group'].forEach(k => { delete chk.errors[k]; });
  if (p.date_of_birth && chk.clean.visit_date && chk.clean.visit_date <= p.date_of_birth) chk.errors.visit_date = 'Visit date must be after the date of birth (' + R.toDmy(p.date_of_birth) + ').';
  if (Object.keys(chk.errors).length) return fail('Please fix the highlighted fields.', { errors: chk.errors, warnings: chk.warnings });
  if (chk.unconfirmed.length) return fail('Please confirm the unusual values.', { warnings: chk.warnings, needConfirm: chk.unconfirmed });
  const c = chk.clean;
  if (c.visit_date !== before.visit_date && q.get('SELECT 1 FROM visits WHERE patient_id = ? AND visit_date = ? AND visit_id <> ?', p.patient_id, c.visit_date, before.visit_id))
    return fail('This patient already has another visit on that date.', { errors: { visit_date: 'Another visit exists on this date.' } });
  const v = { visit_id: before.visit_id, visit_date: c.visit_date }; VISIT_COLS.forEach(k => { v[k] = c[k]; });
  q.run('UPDATE visits SET visit_date = ?, ' + VISIT_COLS.map(k => k + ' = ?').join(', ') + ', updated_at = ? WHERE visit_id = ?', v.visit_date, ...VISIT_COLS.map(k => v[k]), store.now(), before.visit_id);
  writeComputed(before.visit_id, computedFor(p, v, L, before.visit_type));
  const after = q.get('SELECT * FROM visits WHERE visit_id = ?', before.visit_id);
  const changedCols = ['visit_date'].concat(VISIT_COLS).filter(k => before[k] !== after[k]);
  store.audit(u, 'edit', 'visit', before.visit_id, pick(before, changedCols), pick(after, changedCols), input.reason || '');
  S.changed();
  return ok({ visit_id: before.visit_id, changed: changedCols }, changedCols.length ? 'Visit updated (' + changedCols.length + ' change' + (changedCols.length > 1 ? 's' : '') + ' logged)' : 'Nothing changed');
});
function pick(o, keys) { const r = {}; keys.forEach(k => { r[k] = o[k]; }); return r; }

def('updatePatient', EDIT, ([id, f, reason], u) => {
  const before = q.get('SELECT * FROM patients WHERE patient_id = ?', R.normPatientId(id));
  if (!before) return fail('Patient not found');
  f = f || {}; const L = lookups(), errors = {}, c = {};
  ['first_name', 'surname'].forEach(k => { c[k] = R.properCase(f[k]); if (!c[k]) errors[k] = 'Required'; else if (!R.NAME_RE.test(c[k])) errors[k] = 'Letters, hyphen or apostrophe only'; });
  c.sex = R.normSex(f.sex, L) || null; if (!c.sex) errors.sex = 'Choose Male or Female';
  c.date_of_birth = R.parseDate(f.date_of_birth) || null; if (!c.date_of_birth) errors.date_of_birth = 'Enter a real date';
  else {
    if (c.date_of_birth > R.todayIso()) errors.date_of_birth = 'Cannot be in the future';
    const firstVisit = q.get('SELECT MIN(visit_date) AS d FROM visits WHERE patient_id = ?', before.patient_id).d;
    if (firstVisit && c.date_of_birth >= firstVisit) errors.date_of_birth = 'Must be before the first visit (' + R.toDmy(firstVisit) + ')';
  }
  c.blood_group = R.normBloodGroup(f.blood_group) || null;
  c.lga = f.lga ? R.normLga(f.lga, L) : null; if (c.lga && !L.lgas.some(x => x.name === c.lga)) errors.lga = 'Choose from the list';
  if (Object.keys(errors).length) return fail('Please fix the highlighted fields.', { errors });
  c.full_name = c.first_name + ' ' + c.surname;
  const keys = Object.keys(c).filter(k => before[k] !== c[k]);
  if (!keys.length) return ok(null, 'Nothing changed');
  q.run('UPDATE patients SET ' + keys.map(k => k + ' = ?').join(', ') + ', updated_at = ? WHERE patient_id = ?', ...keys.map(k => c[k]), store.now(), before.patient_id);
  recompute('WHERE v.patient_id = ?', [before.patient_id]);
  store.audit(u, 'edit', 'patient', before.patient_id, pick(before, keys), pick(c, keys), reason || '');
  S.changed();
  return ok(null, 'Patient details updated (' + keys.length + ' change' + (keys.length > 1 ? 's' : '') + ' logged)');
});

def('recentEntries', ENTRY, (_a, u) => {
  const own = u.role === 'Data Entry Clerk';
  const rows = q.all(`SELECT v.visit_id, v.patient_id, p.full_name, v.visit_date, v.diagnosis_name, v.bp_category, v.bmi, v.created_at, v.entered_by_name, v.visit_type
    FROM visits v JOIN patients p USING (patient_id) WHERE v.source = 'form' ${own ? 'AND v.entered_by = ?' : ''} ORDER BY v.visit_id DESC LIMIT 25`, ...(own ? [u.id] : []));
  return ok({ rows, own, canEdit: EDIT.includes(u.role) });
});

def('getVisit', ALL, ([id]) => {
  const v = q.get('SELECT v.*, p.full_name, p.first_name, p.surname, p.sex, p.date_of_birth, p.lga, p.blood_group FROM visits v JOIN patients p USING (patient_id) WHERE visit_id = ?', Number(id));
  return v ? ok(Object.assign(v, { clinical_flags: J(v.clinical_flags), dq_flags: J(v.dq_flags) })) : fail('Visit not found');
});

/* ---------- lists ---------- */
def('listVisits', ALL, ([opt], u) => {
  opt = opt || {};
  const f = filterSql(opt.filters), seg = segmentSql(opt.segment);
  let where = f.where || ' WHERE 1=1';
  const params = f.params.slice();
  if (u.role === 'Data Entry Clerk') { where += ' AND entered_by = ?'; params.push(u.id); }
  if (opt.text) { const ids = S.search(q, opt.text, 500).results.map(r => r.patient_id); where += ids.length ? ' AND patient_id IN (' + ids.map(() => '?').join(',') + ')' : ' AND 0'; params.push(...ids); }
  if (opt.flagged) where += " AND (dq_flags <> '[]' OR clinical_flags <> '[]')";
  where += seg.sql; params.push(...seg.params);
  const total = q.get('SELECT COUNT(*) AS n FROM v_visits' + where, ...params).n;
  const size = Math.min(opt.all ? 100000 : 500, opt.pageSize || 50), page = Math.max(0, opt.page || 0);
  const sortable = ['visit_date', 'patient_id', 'full_name', 'bmi', 'systolic_bp', 'fasting_glucose_mmolL', 'diagnosis_name', 'facility_name', 'lga', 'created_at'];
  const sort = sortable.includes(opt.sort) ? opt.sort : 'visit_date';
  const rows = q.all('SELECT * FROM v_visits' + where + ' ORDER BY ' + sort + (opt.asc ? ' ASC' : ' DESC') + ', visit_id DESC LIMIT ? OFFSET ?', ...params, size, page * size)
    .map(r => Object.assign(r, { clinical_flags: J(r.clinical_flags), dq_flags: J(r.dq_flags) }));
  return ok({ rows, total, page, pageSize: size });
});

/* ---------- dashboard ---------- */
function periodOf(f) {
  // no dates chosen: the 12 months up to the latest visit on record (not counting future-dated visits)
  const today = R.todayIso();
  const lastVisit = q.get('SELECT MAX(visit_date) AS d FROM visits WHERE visit_date <= ?', today).d;
  const to = f.to || (f.from ? today : (lastVisit || today)), from = f.from || addDays(to, -364);
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
  return { from, to, prevTo: addDays(from, -1), prevFrom: addDays(from, -days), days };
}
function addDays(iso, n) { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function addMonths(ym, n) { let [y, m] = ym.split('-').map(Number); m += n; while (m > 12) { m -= 12; y++; } while (m < 1) { m += 12; y--; } return y + '-' + String(m).padStart(2, '0'); }

def('dashboard', VIEW, ([filters]) => {
  filters = filters || {};
  const P = periodOf(filters), st = store.Settings.all();
  const htn = (st['Hypertension code'] || 'HTN').toUpperCase(), followDays = Number(st['Follow-up days'] || 28);
  const cur = filterSql(Object.assign({}, filters, { from: P.from, to: P.to }));
  const prev = filterSql(Object.assign({}, filters, { from: P.prevFrom, to: P.prevTo }));
  const V = 'FROM v_visits' + cur.where;
  const one = (sql, ...extra) => q.get(sql, ...cur.params, ...extra);
  const many = (sql, ...extra) => q.all(sql, ...cur.params, ...extra);

  const visits = one('SELECT COUNT(*) AS n ' + V).n;
  const prevVisits = q.get('SELECT COUNT(*) AS n FROM v_visits' + prev.where, ...prev.params).n;
  const patients = one('SELECT COUNT(DISTINCT patient_id) AS n ' + V).n;
  const registered = q.get('SELECT COUNT(*) AS n FROM patients').n;
  // latest visit in the period for each patient (patient-level measures)
  const latest = q.all('SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY patient_id ORDER BY visit_date DESC, visit_id DESC) AS rn ' + V + ') WHERE rn = 1', ...cur.params);
  const hyper = latest.filter(r => r.bp_simple === 'High' || r.diagnosis_code === htn).length;
  const htnPts = latest.filter(r => r.diagnosis_code === htn && r.bp_simple);
  const controlled = htnPts.filter(r => r.bp_simple === 'Normal').length;
  const avgBmi = one('SELECT AVG(bmi) AS a ' + V + (cur.where ? ' AND' : ' WHERE') + ' bmi IS NOT NULL').a;
  const complete = one('SELECT SUM(complete) AS n ' + V).n || 0;

  const byCat = many('SELECT COALESCE(disease_category, \'(unknown code)\') AS k, COUNT(*) AS n ' + V + ' GROUP BY 1 ORDER BY n DESC');
  const topInCat = many('SELECT COALESCE(disease_category, \'(unknown code)\') AS cat, diagnosis_code, diagnosis_name, COUNT(*) AS n ' + V + ' GROUP BY 1, 2 ORDER BY n DESC');
  const byFacility = many(`SELECT facility_code AS code, CASE WHEN facility_name = 'Unknown code' THEN facility_code || ' (unknown code)' ELSE COALESCE(facility_name, '(blank)') END AS name, COUNT(*) AS visits, COUNT(DISTINCT patient_id) AS patients,
      SUM(bp_simple = 'High') AS high_bp, SUM(bp_simple IS NOT NULL) AS bp_n, SUM(bmi >= 30) AS obese, SUM(bmi IS NOT NULL) AS bmi_n,
      SUM(glucose_category = 'Diabetes range') AS dm, SUM(fasting_glucose_mmolL IS NOT NULL) AS g_n ${V} GROUP BY 1 ORDER BY visits DESC`)
    .map(r => Object.assign(r, { pct_high_bp: pct(r.high_bp, r.bp_n), pct_obese: pct(r.obese, r.bmi_n), pct_dm: pct(r.dm, r.g_n) }));
  const bmiCats = many('SELECT COALESCE(bmi_category, \'(not recorded)\') AS k, COUNT(*) AS n ' + V + ' GROUP BY 1');
  const topDx = many('SELECT diagnosis_code AS code, COALESCE(diagnosis_name, \'(blank)\') AS name, COUNT(*) AS n ' + V + ' GROUP BY 1 ORDER BY n DESC LIMIT 10');
  const dxSex = many('SELECT diagnosis_code AS code, COALESCE(sex, \'(blank)\') AS sex, COUNT(*) AS n ' + V + ' GROUP BY 1, 2');
  const dxAge = many('SELECT diagnosis_code AS code, COALESCE(age_group, \'(unknown)\') AS age_group, COUNT(*) AS n ' + V + ' GROUP BY 1, 2');
  const byLga = many('SELECT COALESCE(lga, \'(blank)\') AS lga, COUNT(*) AS visits, COUNT(DISTINCT patient_id) AS patients, SUM(bp_simple = \'High\') AS high_bp ' + V + ' GROUP BY 1 ORDER BY visits DESC');
  const smokeBp = many('SELECT COALESCE(smoker, \'(blank)\') AS smoker, COALESCE(bp_category, \'(not recorded)\') AS bp, COUNT(*) AS n ' + V + ' GROUP BY 1, 2');
  const monthly = many('SELECT substr(visit_date, 1, 7) AS month, COUNT(*) AS n, SUM(visit_type = \'New\') AS new, SUM(visit_type = \'Follow-up\') AS fu ' + V + ' GROUP BY 1 ORDER BY 1');

  // forecast: straight line through the last 6 months (filled with zeros), projected 3 months ahead
  const months = []; let m = P.from.slice(0, 7); const last = P.to.slice(0, 7);
  while (m <= last && months.length < 60) { months.push(m); m = addMonths(m, 1); }
  const mm = {}; monthly.forEach(r => { mm[r.month] = r; });
  const series = months.map(k => ({ month: k, n: mm[k] ? mm[k].n : 0, new: mm[k] ? mm[k].new : 0, fu: mm[k] ? mm[k].fu : 0 }));
  const lastMonthPartial = P.to < addDays(addMonths(last, 1) + '-01', -1);
  const base = series.slice(lastMonthPartial ? -7 : -6, lastMonthPartial ? -1 : undefined);
  let forecast = [];
  if (base.length >= 3) {
    const n = base.length, xs = base.map((_, i) => i), ys = base.map(b => b.n);
    const mx = xs.reduce((a, b) => a + b) / n, my = ys.reduce((a, b) => a + b) / n;
    const slope = xs.reduce((t, x, i) => t + (x - mx) * (ys[i] - my), 0) / (xs.reduce((t, x) => t + (x - mx) * (x - mx), 0) || 1);
    const startM = lastMonthPartial ? last : addMonths(last, 1);
    forecast = [0, 1, 2].map(i => ({ month: addMonths(startM, i), n: Math.max(0, Math.round(my + slope * (n + i - mx))) }));
  }

  // follow-up reminders (all time, same filters except dates): latest visit has crisis / high BP / diabetes-range glucose
  const fAll = filterSql(Object.assign({}, filters, { from: null, to: null }));
  const today = R.todayIso();
  const reminders = q.all(`SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY patient_id ORDER BY visit_date DESC, visit_id DESC) AS rn FROM v_visits WHERE visit_date <= ?)
      WHERE rn = 1 ${fAll.and} AND (bp_category IN ('Hypertension', 'Hypertensive crisis') OR glucose_category = 'Diabetes range')`, today, ...fAll.params)
    .map(r => {
      const crisis = r.bp_category === 'Hypertensive crisis';
      const due = crisis ? r.visit_date : addDays(r.visit_date, followDays);
      const reasons = [];
      if (crisis) reasons.push('Hypertensive crisis ' + r.systolic_bp + '/' + r.diastolic_bp);
      else if (r.bp_category === 'Hypertension') reasons.push('High BP ' + r.systolic_bp + '/' + r.diastolic_bp);
      if (r.glucose_category === 'Diabetes range') reasons.push('Glucose ' + r.fasting_glucose_mmolL + ' mmol/L');
      return { patient_id: r.patient_id, full_name: r.full_name, last_visit: r.visit_date, due, overdue_days: Math.round((Date.parse(today) - Date.parse(due)) / 86400000), priority: crisis ? 'crit' : 'bad', reasons: reasons.join(' · '), facility_name: r.facility_name };
    }).filter(r => r.due <= today).sort((a, b) => (a.priority === 'crit' ? 0 : 1) - (b.priority === 'crit' ? 0 : 1) || b.overdue_days - a.overdue_days);

  const activity = q.all(`SELECT v.visit_id, v.patient_id, v.full_name, v.visit_date, v.visit_type, v.diagnosis_name, v.facility_name, v.entered_by_name, v.created_at, v.source, v.bp_category
      FROM v_visits v ${cur.where} ORDER BY v.created_at DESC, v.visit_date DESC, v.visit_id DESC LIMIT 8`, ...cur.params);

  const dq = one(`SELECT COUNT(*) AS n, SUM(complete) AS complete, SUM(dq_flags <> '[]') AS flagged ${V}`);
  return ok({
    period: P,
    kpi: {
      patients, registered, visits, prevVisits, visitChange: prevVisits ? Math.round((visits - prevVisits) / prevVisits * 1000) / 10 : null,
      hypertension: pct(hyper, latest.length), hypertensionN: hyper, latestN: latest.length,
      avgBmi: avgBmi == null ? null : R.round1(avgBmi), completePct: pct(complete, visits), completeN: complete
    },
    pipeline: { byCategory: byCat.map(c => ({ key: c.k, n: c.n, top: topInCat.filter(t => t.cat === c.k).slice(0, 5) })), byFacility },
    gauge: { controlRate: pct(controlled, htnPts.length), controlled, htnPatients: htnPts.length, dqScore: pct(dq.complete || 0, dq.n), flaggedVisits: dq.flagged || 0 },
    bmiCats, facilities: byFacility, topDx, dxSex, dxAge, byLga, smokeBp, series, forecast, reminders: reminders.slice(0, 12), reminderCount: reminders.length, activity,
    lastMonthPartial
  });
});

def('drill', VIEW, ([filters, segment, title]) => {
  const P = periodOf(filters || {});
  const r = A.listVisits.fn([{ filters: Object.assign({}, filters, { from: P.from, to: P.to }), segment, all: true, pageSize: 5000 }], { role: 'Admin' });
  return ok({ title: title || 'Records', rows: r.data.rows, total: r.data.total, period: P });
});

/* ---------- reports ---------- */
def('reportMonthly', VIEW, ([filters]) => {
  const P = periodOf(filters || {}); const f = filterSql(Object.assign({}, filters, { from: P.from, to: P.to }));
  const rows = q.all(`SELECT substr(visit_date, 1, 7) AS month, COUNT(*) AS visits, COUNT(DISTINCT patient_id) AS patients,
      SUM(visit_type = 'New') AS new_visits, SUM(visit_type = 'Follow-up') AS follow_up,
      ROUND(100.0 * SUM(bp_simple = 'High') / NULLIF(SUM(bp_simple IS NOT NULL), 0), 1) AS pct_high_bp,
      SUM(bp_category = 'Hypertensive crisis') AS crisis,
      ROUND(AVG(bmi), 1) AS avg_bmi, ROUND(100.0 * SUM(bmi >= 30) / NULLIF(SUM(bmi IS NOT NULL), 0), 1) AS pct_obese,
      ROUND(100.0 * SUM(glucose_category = 'Diabetes range') / NULLIF(SUM(fasting_glucose_mmolL IS NOT NULL), 0), 1) AS pct_dm_range,
      ROUND(100.0 * SUM(complete) / COUNT(*), 1) AS pct_complete
    FROM v_visits ${f.where} GROUP BY 1 ORDER BY 1`, ...f.params);
  return ok({ rows, period: P });
});
def('reportFacility', VIEW, ([filters]) => {
  const P = periodOf(filters || {}); const f = filterSql(Object.assign({}, filters, { from: P.from, to: P.to }));
  const rows = q.all(`SELECT facility_code, COALESCE(facility_name, '(blank)') AS facility_name, facility_type, COUNT(*) AS visits, COUNT(DISTINCT patient_id) AS patients,
      SUM(visit_type = 'New') AS new_visits,
      ROUND(100.0 * SUM(bp_simple = 'High') / NULLIF(SUM(bp_simple IS NOT NULL), 0), 1) AS pct_high_bp, SUM(bp_category = 'Hypertensive crisis') AS crisis,
      ROUND(AVG(bmi), 1) AS avg_bmi, ROUND(100.0 * SUM(bmi >= 30) / NULLIF(SUM(bmi IS NOT NULL), 0), 1) AS pct_obese,
      ROUND(100.0 * SUM(glucose_category = 'Diabetes range') / NULLIF(SUM(fasting_glucose_mmolL IS NOT NULL), 0), 1) AS pct_dm_range,
      ROUND(100.0 * SUM(complete) / COUNT(*), 1) AS pct_complete
    FROM v_visits x ${f.where} GROUP BY facility_code ORDER BY visits DESC`, ...f.params);
  const top = {};
  q.all('SELECT facility_code, diagnosis_name, COUNT(*) AS n FROM v_visits' + f.where + ' GROUP BY 1, 2 ORDER BY n DESC', ...f.params).forEach(r => { if (!(r.facility_code in top)) top[r.facility_code] = r.diagnosis_name + ' (' + r.n + ')'; });
  rows.forEach(r => { r.top_diagnosis = top[r.facility_code] || ''; });
  return ok({ rows, period: P });
});
def('reportDisease', VIEW, ([filters]) => {
  const P = periodOf(filters || {}); const f = filterSql(Object.assign({}, filters, { from: P.from, to: P.to }));
  const total = q.get('SELECT COUNT(*) AS n FROM v_visits' + f.where, ...f.params).n;
  const rows = q.all(`SELECT diagnosis_code, COALESCE(diagnosis_name, '(blank)') AS diagnosis_name, disease_category, COUNT(*) AS visits, COUNT(DISTINCT patient_id) AS patients,
      ROUND(100.0 * COUNT(*) / ?, 1) AS pct_of_visits, SUM(sex = 'Male') AS male, SUM(sex = 'Female') AS female,
      SUM(age_group = '18–29') AS age_18_29, SUM(age_group = '30–44') AS age_30_44, SUM(age_group = '45–59') AS age_45_59, SUM(age_group = '60+') AS age_60_plus,
      ROUND(AVG(bmi), 1) AS avg_bmi, ROUND(100.0 * SUM(bp_simple = 'High') / NULLIF(SUM(bp_simple IS NOT NULL), 0), 1) AS pct_high_bp,
      ROUND(100.0 * SUM(smoker = 'Yes') / NULLIF(SUM(smoker IS NOT NULL), 0), 1) AS pct_smokers
    FROM v_visits ${f.where} GROUP BY diagnosis_code ORDER BY visits DESC`, total || 1, ...f.params);
  const byCategory = q.all(`SELECT COALESCE(disease_category, '(unknown code)') AS category, COUNT(*) AS visits, ROUND(100.0 * COUNT(*) / ?, 1) AS pct FROM v_visits ${f.where} GROUP BY 1 ORDER BY 2 DESC`, total || 1, ...f.params);
  return ok({ rows, byCategory, total, period: P });
});
def('reportDataQuality', VIEW, () => {
  const total = q.get('SELECT COUNT(*) AS n FROM visits').n;
  const missing = q.get(`SELECT SUM(weight_kg IS NULL) AS weight, SUM(height_m IS NULL) AS height, SUM(systolic_bp IS NULL OR diastolic_bp IS NULL) AS bp,
      SUM(fasting_glucose_mmolL IS NULL) AS glucose, SUM(smoker IS NULL) AS smoker, SUM(diagnosis_name IS NULL OR diagnosis_name = 'Unknown code') AS diagnosis,
      SUM(facility_name IS NULL OR facility_name = 'Unknown code') AS facility FROM visits`);
  const pmissing = q.get('SELECT COUNT(*) AS n, SUM(sex IS NULL) AS sex, SUM(date_of_birth IS NULL) AS dob, SUM(lga IS NULL) AS lga, SUM(blood_group IS NULL) AS blood_group FROM patients');
  const unknownCodes = q.all(`SELECT 'Diagnosis' AS type, diagnosis_code AS code, COUNT(*) AS visits FROM visits WHERE diagnosis_name = 'Unknown code' GROUP BY 2
      UNION ALL SELECT 'Facility', facility_code, COUNT(*) FROM visits WHERE facility_name = 'Unknown code' GROUP BY 2`);
  const bySource = q.all("SELECT source, COUNT(*) AS visits, SUM(complete) AS complete, SUM(dq_flags <> '[]') AS flagged FROM visits GROUP BY 1");
  const outcomes = q.all('SELECT outcome, COUNT(*) AS rows FROM raw_import GROUP BY 1 ORDER BY 2 DESC');
  const compare = q.all('SELECT patient_id, column_name, clean_data_2, this_system, explanation FROM import_compare ORDER BY column_name, patient_id');
  const flagged = q.all("SELECT r.row_no, r.patient_id, r.outcome, r.flags, r.changes, r.reason, r.raw_json FROM raw_import r WHERE r.flags <> '[]' OR r.outcome = 'Rejected' OR r.changes LIKE '%\"corrected\"%' ORDER BY r.row_no")
    .map(r => Object.assign(r, { flags: J(r.flags), changes: J(r.changes).filter(c => c.kind !== 'standardised'), raw: JSON.parse(r.raw_json) }));
  let summary = null; try { summary = JSON.parse(store.Settings.get('Import summary', 'null')); } catch (_) {}
  return ok({ total, missing, pmissing, unknownCodes, bySource, outcomes, compare, flagged, summary, importDate: store.Settings.get('Import date', null) });
});

/* ---------- lookups ---------- */
def('saveLookup', ADMIN, ([type, row, isNew], u) => {
  row = row || {};
  if (type === 'diagnosis' || type === 'facility') {
    const table = type === 'diagnosis' ? 'diagnoses' : 'facilities', third = type === 'diagnosis' ? 'category' : 'type';
    const code = R.normCode(row.code), name = R.squash(row.name), extra = R.squash(row[third]);
    if (!code || !/^[A-Z0-9]{1,10}$/.test(code)) return fail('Code: letters and numbers only, up to 10.');
    if (!name || !extra) return fail('Fill in every box.');
    const before = q.get('SELECT * FROM ' + table + ' WHERE code = ?', code);
    if (isNew && before) return fail('That code already exists.');
    if (before) q.run('UPDATE ' + table + ' SET name = ?, ' + third + ' = ?, active = ? WHERE code = ?', name, extra, row.active === 0 ? 0 : 1, code);
    else q.run('INSERT INTO ' + table + ' (code, name, ' + third + ', active) VALUES (?,?,?,?)', code, name, extra, row.active === 0 ? 0 : 1);
    const n = recompute('WHERE v.' + (type === 'diagnosis' ? 'diagnosis_code' : 'facility_code') + ' = ?', [code]);
    store.audit(u, before ? 'edit' : 'create', type, code, before, { code, name, [third]: extra, active: row.active === 0 ? 0 : 1 }, n ? n + ' visits recalculated' : '');
    return ok({ recalculated: n }, (before ? 'Updated ' : 'Added ') + code + (n ? '. ' + n + ' visits recalculated.' : ''));
  }
  if (type === 'lga') {
    const name = R.properCase(row.name); if (!name) return fail('Type the LGA name.');
    const before = q.get('SELECT * FROM lgas WHERE name = ? COLLATE NOCASE', name);
    if (before) q.run('UPDATE lgas SET active = ? WHERE name = ?', row.active === 0 ? 0 : 1, before.name); else q.run('INSERT INTO lgas (name, active) VALUES (?, ?)', name, 1);
    store.audit(u, before ? 'edit' : 'create', 'lga', name, before, { name, active: row.active === 0 ? 0 : 1 });
    return ok(null, before ? 'LGA updated' : 'LGA added');
  }
  if (type === 'bmi') {
    const bands = (row.bands || []).map(b => ({ lower: Number(b.lower), class: R.squash(b.class) }));
    if (!bands.length || bands.some(b => !isFinite(b.lower) || !b.class)) return fail('Every band needs a number and a name.');
    const before = q.all('SELECT * FROM bmi_bands');
    q.run('DELETE FROM bmi_bands WHERE lower >= -1'); bands.forEach(b => q.run('INSERT INTO bmi_bands (lower, class) VALUES (?, ?)', b.lower, b.class));
    const n = recompute('', []);
    store.audit(u, 'edit', 'bmi_bands', null, before, bands, n + ' visits recalculated');
    return ok(null, 'BMI bands saved. ' + n + ' visits recalculated.');
  }
  return fail('Unknown list');
});

/* ---------- users ---------- */
def('listUsers', ADMIN, () => ok(q.all('SELECT id, username, full_name, role, active, must_change, created_at, last_login FROM users ORDER BY role, full_name')));
def('saveUser', ADMIN, ([f], u) => {
  f = f || {};
  const username = R.squash(f.username).toLowerCase(), full = R.squash(f.full_name);
  if (!/^[a-z0-9._-]{3,30}$/.test(username)) return fail('Username: 3–30 letters, numbers, dot, dash or underscore.');
  if (!full) return fail('Type the person\'s name.');
  if (!ROLES.includes(f.role)) return fail('Choose a role.');
  if (f.id) {
    const before = q.get('SELECT id, username, full_name, role, active FROM users WHERE id = ?', Number(f.id)); if (!before) return fail('User not found');
    if (before.id === u.id && (f.role !== 'Admin' || f.active === 0)) return fail('You cannot remove your own Admin access.');
    if (q.get('SELECT 1 FROM users WHERE username = ? AND id <> ?', username, before.id)) return fail('That username is taken.');
    q.run('UPDATE users SET username = ?, full_name = ?, role = ?, active = ? WHERE id = ?', username, full, f.role, f.active === 0 ? 0 : 1, before.id);
    if (f.active === 0) store.Sessions.endAllFor(before.id);
    store.audit(u, 'edit', 'user', before.id, before, { username, full_name: full, role: f.role, active: f.active === 0 ? 0 : 1 });
    return ok(null, 'User updated');
  }
  if (String(f.password || '').length < 8) return fail('Give a starting password of at least 8 characters.');
  if (q.get('SELECT 1 FROM users WHERE username = ?', username)) return fail('That username is taken.');
  const r = q.run('INSERT INTO users (username, full_name, role, password_hash, must_change, created_at) VALUES (?,?,?,?,1,?)', username, full, f.role, store.hashPassword(f.password), store.now());
  store.audit(u, 'create', 'user', Number(r.lastInsertRowid), null, { username, full_name: full, role: f.role });
  return ok(null, 'User added. They will be asked to change the password at first sign-in.');
});
def('resetPassword', ADMIN, ([id, pw], u) => {
  if (String(pw || '').length < 8) return fail('At least 8 characters.');
  q.run('UPDATE users SET password_hash = ?, must_change = 1 WHERE id = ?', store.hashPassword(pw), Number(id));
  store.Sessions.endAllFor(Number(id));
  store.audit(u, 'password', 'user', id, null, null, 'Password reset by Admin');
  return ok(null, 'Password reset');
});

/* ---------- settings and audit ---------- */
def('getSettings', ADMIN, () => ok(store.Settings.all()));
def('saveSettings', ADMIN, ([f], u) => {
  const before = store.Settings.all(), L = lookups();
  const days = Number(f['Follow-up days']); if (!(days >= 1 && days <= 365)) return fail('Follow-up days: 1 to 365.');
  ['Hypertension code', 'Diabetes code'].forEach(k => { f[k] = R.normCode(f[k]); });
  if (!R.findCode(L.diagnoses, f['Hypertension code']) || !R.findCode(L.diagnoses, f['Diabetes code'])) return fail('The hypertension and diabetes codes must exist in the diagnosis list.');
  ['Hospital name', 'Follow-up days', 'Hypertension code', 'Diabetes code'].forEach(k => store.Settings.set(k, f[k]));
  const n = before['Hypertension code'] !== f['Hypertension code'] || before['Diabetes code'] !== f['Diabetes code'] ? recompute('', []) : 0;
  store.audit(u, 'edit', 'settings', null, before, f, n ? n + ' visits recalculated' : '');
  return ok(null, 'Settings saved' + (n ? '. ' + n + ' visits recalculated.' : ''));
});
def('auditLog', EDIT, ([opt]) => {
  opt = opt || {};
  const rows = q.all('SELECT * FROM audit_log ' + (opt.entity ? 'WHERE entity = ?' : '') + ' ORDER BY id DESC LIMIT 500', ...(opt.entity ? [opt.entity] : []));
  return ok(rows);
});
def('backupInfo', ADMIN, () => {
  const files = store.listBackups().reverse().slice(0, 40).map(f => { const st = require('fs').statSync(require('path').join(store.BACKUP_DIR, f)); return { file: f, kb: Math.round(st.size / 1024), at: st.mtime.toISOString() }; });
  return ok({ files, folder: store.BACKUP_DIR, database: store.DB_FILE, last: store.getLastBackup(), count: store.listBackups().length });
});

module.exports = { A, ROLES, filterSql, recompute, periodOf };
