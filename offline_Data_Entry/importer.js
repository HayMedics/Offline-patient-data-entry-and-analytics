/*
 * HayMedics Hospital - first-run import of the existing Excel data
 * -----------------------------------------------------------------
 * Reads seed/source.json (made from the teaching Excel file), then:
 *  1. saves every Raw_Data row untouched in `raw_import`;
 *  2. runs each row through the SAME rules the input form uses (rules.js);
 *  3. fixes only what is certain (formats, obvious unit slips), and FLAGS everything else;
 *  4. merges rows into patients (same Patient_ID = same person) and visits (one per patient per date);
 *  5. compares the result with Clean_Data (2) and lists every disagreement;
 *  6. writes reports/Import Report.xlsx.
 * It never overwrites: it refuses to run if patients already exist.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const R = require('./rules');
const store = require('./db');
const { writeXlsx } = require('./xlsx');
const { q } = store;

const REPORT_DIR = path.join(__dirname, 'reports');
const SHOW = v => v == null ? '(blank)' : (typeof v === 'object' && v.$date ? R.toDmy(v.$date) + ' (Excel date)' : JSON.stringify(v));


/** Load the lookup tables from Lookup_Tables (only when empty). */
function loadLookups(L) {
  if (q.get('SELECT COUNT(*) AS n FROM diagnoses').n) return;
  L.diagnoses.forEach(d => q.run('INSERT INTO diagnoses (code, name, category) VALUES (?,?,?)', R.normCode(d.code), R.squash(d.name), R.squash(d.category)));
  L.facilities.forEach(f => q.run('INSERT INTO facilities (code, name, type) VALUES (?,?,?)', R.normCode(f.code), R.squash(f.name), R.squash(f.type)));
  L.lgas.forEach(n => q.run('INSERT INTO lgas (name) VALUES (?)', R.squash(n)));
  L.bmi_bands.forEach(b => q.run('INSERT INTO bmi_bands (lower, class) VALUES (?,?)', Number(b.lower), R.squash(b.class)));
  L.blood_groups.forEach((b, i) => q.run('INSERT INTO blood_groups (code, sort) VALUES (?,?)', R.normBloodGroup(b), i));
}

/**
 * Clean ONE Raw_Data row. Returns the clean values plus a list of what happened:
 *   changes: [{ kind: 'standardised' | 'corrected' | 'removed', field, from, to, note }]
 *   flags:   [ 'plain-English problem that a person should look at' ]
 */
function cleanRow(raw, L, today) {
  const ch = [], fl = [], out = { patient: {}, visit: {} };
  const std = (field, from, to, note) => { if (JSON.stringify(from) !== JSON.stringify(to) && !(from && from.$date)) ch.push({ kind: 'standardised', field, from: SHOW(from), to: to == null ? '(blank)' : String(to), note: note || '' }); };

  // Patient ID
  out.patient_id = R.normPatientId(raw.Patient_ID);
  std('Patient_ID', raw.Patient_ID, out.patient_id);
  if (!out.patient_id || !/^SY-\d{4,}$/.test(out.patient_id)) fl.push('Patient ID "' + raw.Patient_ID + '" is not in the SY-0000 format');

  // Name -> Proper Case, split
  const name = R.splitName(raw.Full_Name);
  Object.assign(out.patient, name, { full_name: R.properCase(raw.Full_Name) || null });
  std('Full_Name', raw.Full_Name, out.patient.full_name);
  if (!name.surname) fl.push('Full name has only one word');

  // Sex
  const sex = R.normSex(raw.Sex, L);
  out.patient.sex = sex || null;
  if (sex === null) fl.push('Sex missing'); else if (sex === undefined) fl.push('Sex "' + raw.Sex + '" not recognised; left blank'); else std('Sex', raw.Sex, sex);

  // Dates
  const date = (field, v, label) => {
    const d = R.parseDate(v);
    if (d === undefined) { fl.push(label + ' "' + v + '" is not a readable date; left blank'); return null; }
    if (d && typeof v === 'string') ch.push({ kind: 'standardised', field, from: JSON.stringify(v), to: R.toDmy(d), note: 'Text date read as day/month/year' });
    return d;
  };
  out.patient.date_of_birth = date('Date_of_Birth', raw.Date_of_Birth, 'Date of birth');
  out.visit.visit_date = date('Visit_Date', raw.Visit_Date, 'Visit date');
  if (!out.patient.date_of_birth && raw.Date_of_Birth == null) fl.push('Date of birth missing');

  // Recorded age ("78 yrs" -> 78)
  const age = R.parseNumber(raw.Age_Years);
  out.visit.recorded_age = age == null || age === undefined ? null : Math.round(age);
  if (age === undefined) fl.push('Recorded age "' + raw.Age_Years + '" not readable');
  else if (typeof raw.Age_Years === 'string') std('Age_Years', raw.Age_Years, out.visit.recorded_age);

  // Weight: the column is GRAMS. A value between 30 and 250 was clearly typed in kg.
  const w = R.parseNumber(raw.Weight_g);
  if (w == null) { out.visit.weight_kg = null; fl.push('Weight missing'); }
  else if (w === undefined) { out.visit.weight_kg = null; ch.push({ kind: 'removed', field: 'Weight_g', from: SHOW(raw.Weight_g), to: '(blank)', note: 'Not a number' }); fl.push('Weight "' + raw.Weight_g + '" not readable; left blank'); }
  else if (w >= 30000 && w <= 250000) { out.visit.weight_kg = R.round1(w / 1000); if (typeof raw.Weight_g === 'string') std('Weight_g', raw.Weight_g, w); }
  else if (w >= 30 && w <= 250) { out.visit.weight_kg = w; ch.push({ kind: 'corrected', field: 'Weight_g', from: SHOW(raw.Weight_g), to: w + ' kg', note: 'Typed in kg, not grams; kept as ' + w + ' kg' }); }
  else { out.visit.weight_kg = null; ch.push({ kind: 'removed', field: 'Weight_g', from: SHOW(raw.Weight_g), to: '(blank)', note: 'Impossible weight (valid 30,000–250,000 g)' }); fl.push('Weight ' + raw.Weight_g + ' g is impossible; left blank, not guessed'); }

  // Height: the column is CENTIMETRES. A value between 1.2 and 2.2 was clearly typed in metres.
  const h = R.parseNumber(raw.Height_cm);
  if (h == null) { out.visit.height_m = null; fl.push('Height missing'); }
  else if (h === undefined) { out.visit.height_m = null; ch.push({ kind: 'removed', field: 'Height_cm', from: SHOW(raw.Height_cm), to: '(blank)', note: 'Not a number' }); fl.push('Height "' + raw.Height_cm + '" not readable; left blank'); }
  else if (h >= 120 && h <= 220) { out.visit.height_m = R.round2(h / 100); if (typeof raw.Height_cm === 'string') std('Height_cm', raw.Height_cm, h); }
  else if (h >= 1.2 && h <= 2.2) { out.visit.height_m = h; ch.push({ kind: 'corrected', field: 'Height_cm', from: SHOW(raw.Height_cm), to: h + ' m', note: 'Typed in metres, not cm; kept as ' + h + ' m' }); }
  else { out.visit.height_m = null; ch.push({ kind: 'removed', field: 'Height_cm', from: SHOW(raw.Height_cm), to: '(blank)', note: 'Impossible height (valid 120–220 cm)' }); fl.push('Height ' + raw.Height_cm + ' cm is impossible; left blank, not guessed'); }

  // Blood pressure and glucose: keep only values inside the Data_Dictionary ranges
  const ranged = (field, key, v, lim, label, unit, optional) => {
    const n = R.parseNumber(v);
    if (n == null) { out.visit[key] = null; if (!optional) fl.push(label + ' missing'); return; }
    if (n === undefined || n < lim[0] || n > lim[1]) { out.visit[key] = null; ch.push({ kind: 'removed', field, from: SHOW(v), to: '(blank)', note: 'Outside ' + lim[0] + '–' + lim[1] + ' ' + unit }); fl.push(label + ' ' + v + ' ' + unit + ' is impossible; left blank, not guessed'); return; }
    out.visit[key] = n;
  };
  ranged('Systolic_BP', 'systolic_bp', raw.Systolic_BP, R.LIMITS.systolic_bp, 'Systolic BP', 'mmHg');
  ranged('Diastolic_BP', 'diastolic_bp', raw.Diastolic_BP, R.LIMITS.diastolic_bp, 'Diastolic BP', 'mmHg');
  ranged('Fasting_Glucose_mmolL', 'fasting_glucose_mmolL', raw.Fasting_Glucose_mmolL, R.LIMITS.glucose, 'Fasting glucose', 'mmol/L', true);
  if (out.visit.systolic_bp != null && out.visit.diastolic_bp != null && out.visit.systolic_bp <= out.visit.diastolic_bp) fl.push('Systolic is not above diastolic');

  // Codes: trim + upper case; unknown codes are FLAGGED and kept as typed for review
  const code = (field, key, v, list, label) => {
    const c = R.normCode(v); out.visit[key] = c;
    if (!c) { fl.push(label + ' code missing'); return; }
    std(field, v, c);
    if (!R.findCode(list, c)) fl.push('Unknown ' + label.toLowerCase() + ' code "' + c + '" (not in Lookup_Tables); kept as typed for review');
  };
  code('Diagnosis_Code', 'diagnosis_code', raw.Diagnosis_Code, L.diagnoses, 'Diagnosis');
  code('Facility_Code', 'facility_code', raw.Facility_Code, L.facilities, 'Facility');

  // LGA
  const lga = R.normLga(raw.LGA, L); out.patient.lga = lga;
  if (!lga) fl.push('LGA missing');
  else { std('LGA', raw.LGA, lga); if (!L.lgas.some(x => x.name === lga)) fl.push('LGA "' + lga + '" is not in the LGA list'); }

  // Blood group, smoker, visit type
  const bg = R.normBloodGroup(raw.Blood_Group); out.patient.blood_group = bg || null;
  if (bg === null) fl.push('Blood group missing'); else if (bg === undefined) fl.push('Blood group "' + raw.Blood_Group + '" not recognised; left blank'); else std('Blood_Group', raw.Blood_Group, bg);
  const sm = R.normYesNo(raw.Smoker); out.visit.smoker = sm || null;
  if (sm === null) fl.push('Smoker missing'); else if (sm === undefined) fl.push('Smoker "' + raw.Smoker + '" not recognised; left blank'); else std('Smoker', raw.Smoker, sm);
  const vt = R.normVisitType(raw.Visit_Type); out.visit.visit_type = vt || null;
  if (vt === undefined) fl.push('Visit type "' + raw.Visit_Type + '" not recognised');
  else if (vt) std('Visit_Type', raw.Visit_Type, vt);

  // Date checks (flag, never fix)
  const vd = out.visit.visit_date, dob = out.patient.date_of_birth;
  if (!vd && raw.Visit_Date == null) fl.push('Visit date missing');
  if (vd) {
    if (vd > today) fl.push('Visit date ' + R.toDmy(vd) + ' is in the future');
    else if (vd < R.LIMITS.visit_from || vd > R.LIMITS.visit_to) fl.push('Visit date ' + R.toDmy(vd) + ' is outside ' + R.toDmy(R.LIMITS.visit_from) + '–' + R.toDmy(R.LIMITS.visit_to));
  }
  if (vd && dob) {
    if (dob >= vd) fl.push('Date of birth is not before the visit date');
    else {
      const calc = R.ageOn(dob, vd);
      if (calc < R.LIMITS.age[0] || calc > R.LIMITS.age[1]) fl.push('Calculated age ' + calc + ' is outside 18–90');
      if (out.visit.recorded_age != null && out.visit.recorded_age !== calc) fl.push('Recorded age ' + out.visit.recorded_age + ' differs from calculated age ' + calc);
    }
  }
  out.changes = ch; out.flags = fl;
  out.hasVisitData = ['weight_kg', 'height_m', 'systolic_bp', 'diastolic_bp', 'fasting_glucose_mmolL', 'diagnosis_code', 'facility_code'].some(k => out.visit[k] != null);
  return out;
}

const VISIT_COMPARE = ['visit_date', 'weight_kg', 'height_m', 'systolic_bp', 'diastolic_bp', 'fasting_glucose_mmolL', 'diagnosis_code', 'facility_code', 'smoker', 'visit_type'];
const PATIENT_FIELDS = ['first_name', 'surname', 'full_name', 'sex', 'date_of_birth', 'blood_group', 'lga'];

function runImport(seedFile, opts) {
  opts = opts || {};
  const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
  const today = opts.today || R.todayIso();
  if (q.get('SELECT COUNT(*) AS n FROM patients').n) throw new Error('Patients already exist. The import only runs on an empty database, so nothing is ever overwritten.');

  return store.transaction(() => {
    loadLookups(seed.lookups);
    if (!store.Settings.get('Hypertension code')) store.Settings.set('Hypertension code', 'HTN');
    if (!store.Settings.get('Diabetes code')) store.Settings.set('Diabetes code', 'T2DM');
    const L = store.lookups();
    const at = store.now();
    const rows = seed.raw_data.slice().sort((a, b) => a._row - b._row);
    const results = [];

    // 1. keep the originals untouched
    rows.forEach(r => { const copy = Object.assign({}, r); delete copy._row; q.run('INSERT INTO raw_import (row_no, source_file, raw_json) VALUES (?,?,?)', r._row, seed.source_file, JSON.stringify(copy)); });

    // 2. clean every row
    rows.forEach(r => results.push(Object.assign({ row: r._row }, cleanRow(r, L, today))));

    // 3. patients: same Patient_ID = same person. First row with a value wins; disagreements are noted.
    const patients = new Map();
    results.forEach(res => {
      if (!res.patient_id) return;
      let p = patients.get(res.patient_id);
      if (!p) { p = { patient_id: res.patient_id, notes: [], rows: [] }; PATIENT_FIELDS.forEach(k => { p[k] = null; }); patients.set(res.patient_id, p); }
      p.rows.push(res.row);
      PATIENT_FIELDS.forEach(k => {
        const v = res.patient[k]; if (v == null || v === '') return;
        if (p[k] == null) p[k] = v;
        else if (p[k] !== v) p.notes.push('Row ' + res.row + ' has ' + k.replace(/_/g, ' ') + ' "' + v + '" but an earlier row has "' + p[k] + '" (kept the first)');
      });
    });

    // 4. visits: one per patient per date. Repeats are rejected as duplicates (with the reason).
    const seen = new Map(); // key -> result
    results.forEach(res => {
      if (!res.patient_id) { res.outcome = 'Rejected'; res.reason = 'No usable Patient ID'; return; }
      if (!res.visit.visit_date) {
        if (!res.hasVisitData) { res.outcome = 'Imported (patient only)'; res.reason = 'Registration only: no visit date or measurements, so no visit was created'; }
        else { res.outcome = 'Rejected'; res.reason = 'No visit date, so the measurements cannot be filed as a visit'; }
        return;
      }
      const key = res.patient_id + '|' + res.visit.visit_date;
      const first = seen.get(key);
      if (first) {
        const diff = VISIT_COMPARE.filter(k => JSON.stringify(first.visit[k]) !== JSON.stringify(res.visit[k]))
          .concat(PATIENT_FIELDS.filter(k => JSON.stringify(first.patient[k]) !== JSON.stringify(res.patient[k])));
        res.outcome = 'Rejected';
        res.duplicateOf = first.row;
        res.reason = diff.length
          ? 'Same patient and visit date as row ' + first.row + ', but different values (' + diff.join(', ') + '). Kept row ' + first.row + '; check this row.'
          : 'Duplicate of row ' + first.row + ' (same patient, same date, same values after cleaning)';
        return;
      }
      seen.set(key, res);
      res.outcome = 'visit';
    });

    // 5. write patients
    const P = q;
    for (const p of patients.values()) {
      const rowsForP = results.filter(r => r.patient_id === p.patient_id);
      const notes = p.notes.slice();
      rowsForP.forEach(r => r.flags.filter(f => /Sex|Date of birth|LGA|Blood group|Full name|Patient ID/.test(f)).forEach(f => { if (!notes.includes(f)) notes.push(f); }));
      P.run(`INSERT INTO patients (patient_id, first_name, surname, full_name, sex, date_of_birth, blood_group, lga, source, dq_notes, created_at)
             VALUES (?,?,?,?,?,?,?,?, 'import', ?, ?)`,
        p.patient_id, p.first_name || '(unknown)', p.surname || '', p.full_name || '(unknown)', p.sex, p.date_of_birth, p.blood_group, p.lga, JSON.stringify(notes), at);
    }

    // 6. write visits in date order so New / Follow-up can be worked out from history when it was not recorded
    const toWrite = results.filter(r => r.outcome === 'visit').sort((a, b) => a.visit.visit_date.localeCompare(b.visit.visit_date) || a.row - b.row);
    const count = new Map();
    toWrite.forEach(res => {
      const p = patients.get(res.patient_id), v = res.visit;
      const prev = count.get(res.patient_id) || 0; count.set(res.patient_id, prev + 1);
      if (!v.visit_type) { res.flags.push('Visit type missing; set to ' + (prev ? 'Follow-up' : 'New') + ' from the patient\'s history'); }
      const c = R.compute(Object.assign({}, v, { first_name: p.first_name, surname: p.surname, sex: p.sex, date_of_birth: p.date_of_birth, lga: p.lga, blood_group: p.blood_group }),
        L, { previousVisits: prev, visitType: v.visit_type });
      const r = P.run(`INSERT INTO visits (patient_id, visit_date, weight_kg, height_m, systolic_bp, diastolic_bp, fasting_glucose_mmolL, diagnosis_code, facility_code,
          smoker, visit_type, recorded_age, age_at_visit, age_group, bmi, bmi_category, bp_category, bp_simple, glucose_category, diagnosis_name, disease_category,
          facility_name, facility_type, clinical_flags, dq_flags, complete, source, raw_row, entered_by_name, created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'import', ?, 'Excel import', ?)`,
        res.patient_id, v.visit_date, v.weight_kg, v.height_m, v.systolic_bp, v.diastolic_bp, v.fasting_glucose_mmolL, v.diagnosis_code, v.facility_code,
        v.smoker, c.visit_type, v.recorded_age, c.age_at_visit, c.age_group, c.bmi, c.bmi_category, c.bp_category, c.bp_simple, c.glucose_category,
        c.diagnosis_name, c.disease_category, c.facility_name, c.facility_type, JSON.stringify(c.clinical_flags), JSON.stringify(res.flags), c.complete, res.row, at);
      res.visit_id = Number(r.lastInsertRowid); res.computed = c;
      const corrected = res.changes.some(x => x.kind === 'corrected');
      res.outcome = res.flags.length ? 'Imported with flags' : corrected ? 'Imported with corrections' : 'Imported';
    });

    // 7. record what happened to each original row
    results.forEach(res => {
      q.run('UPDATE raw_import SET outcome = ?, patient_id = ?, visit_id = ?, changes = ?, flags = ?, reason = ?, imported_at = ? WHERE row_no = ?',
        res.outcome, res.patient_id, res.visit_id || null, JSON.stringify(res.changes), JSON.stringify(res.flags), res.reason || null, at, res.row);
    });
    store.audit(null, 'import', 'database', null, null, { rows: results.length, patients: patients.size, visits: toWrite.length }, 'First-run import of ' + seed.source_file);

    // 8. compare with Clean_Data (2)
    const compare = compareWithClean2(seed.clean_data_2);
    q.run('DELETE FROM import_compare WHERE id > 0');
    compare.rows.forEach(c => q.run('INSERT INTO import_compare (patient_id, column_name, clean_data_2, this_system, explanation) VALUES (?,?,?,?,?)', c.patient_id, c.column, c.theirs, c.ours, c.explanation));

    const summary = summarise(results, patients, compare);
    store.Settings.set('Import summary', JSON.stringify(summary));
    store.Settings.set('Import date', at);
    const file = writeImportReport(seed, results, compare, summary);
    return { summary, file, results, compare };
  });
}

/* Compare this system's patients/visits with the spreadsheet's own cleaned version, column by column. */
function compareWithClean2(clean2) {
  const rows = []; let checked = 0, cells = 0;
  const nb = v => v == null ? '' : R.squash(typeof v === 'object' && v.$date ? v.$date : v);
  for (const c of clean2) {
    const pid = R.normPatientId(c.Patient_ID);
    const p = q.get('SELECT * FROM patients WHERE patient_id = ?', pid);
    const vd = R.parseDate(c.Visit_Date);
    const v = vd ? q.get('SELECT * FROM visits WHERE patient_id = ? AND visit_date = ?', pid, vd) : q.get('SELECT * FROM visits WHERE patient_id = ? ORDER BY visit_date LIMIT 1', pid);
    if (!p) { rows.push({ patient_id: pid, column: 'Patient', theirs: pid, ours: '(not imported)', explanation: 'Patient missing from this system' }); continue; }
    checked++;
    const add = (column, theirs, ours, explain) => {
      cells++; if (theirs === ours) return;
      if (!explain && theirs === '' && ours !== '' && ours != null) explain = 'Clean_Data (2) left this blank (its lookup failed, e.g. a code with a trailing space); Raw_Data has a usable value';
      rows.push({ patient_id: pid, column, theirs: theirs === '' ? '(blank)' : theirs, ours: ours === '' || ours == null ? '(blank)' : ours, explanation: explain || 'Different value: check' });
    };
    const num = (x, d) => x == null || x === '' ? '' : String(Math.round(Number(x) * Math.pow(10, d)) / Math.pow(10, d));
    add('Full_Name', nb(c.Full_Name), p.full_name, 'Clean_Data (2) contains a non-breaking space');
    add('Sex', nb(c.Sex), p.sex || '');
    add('Date_of_Birth', nb(c.Date_of_Birth), p.date_of_birth || '');
    add('Visit_Date', nb(c.Visit_Date), v ? v.visit_date : '', v ? '' : 'No visit stored (registration-only row)');
    if (!v) continue;
    add('Age_Calc', c.Age_Calc == null || c.Age_Calc === '' ? '' : String(c.Age_Calc), v.age_at_visit == null ? '' : String(v.age_at_visit),
      c.Age_Calc === '' || c.Age_Calc == null ? 'Clean_Data (2) left Age_Calc blank although both dates exist' : !p.date_of_birth ? 'Date of birth is missing: Excel treated the blank as the year 1900 and gave an age of ' + c.Age_Calc : 'Different age');
    const wk = c.Weight_kg, hm = c.Height_m;
    const wExplain = wk === 0 ? 'Clean_Data (2) turned a missing weight into 0' : wk < 1 ? 'Clean_Data (2) divided a value already in kg by 1000' : (wk > 250 || wk < 30) ? 'Clean_Data (2) kept an impossible weight; the import left it blank' : '';
    add('Weight_kg', num(wk, 1), num(v.weight_kg, 1), wExplain);
    const hExplain = hm === 0 ? 'Clean_Data (2) turned a missing height into 0' : hm < 1 ? 'Clean_Data (2) divided a value already in metres by 100' : hm > 2.2 ? 'Clean_Data (2) kept an impossible height; the import left it blank' : '';
    add('Height_m', num(hm, 2), num(v.height_m, 2), hExplain);
    add('BMI', num(c.BMI, 1), num(v.bmi, 1), wExplain || hExplain || 'BMI follows weight and height');
    add('BMI_cat', nb(c.BMI_cat), v.bmi_category || '', wExplain || hExplain || (v.bmi != null ? 'Edge of a band: Clean_Data (2) classifies the unrounded BMI (' + (Math.round(c.BMI * 1000) / 1000) + '); this system classifies the BMI shown to the user (' + v.bmi + ')' : ''));
    const bpEdge = (c.Systolic_BP === 140 || c.Diastolic_BP === 90);
    add('BP_Category', nb(c.BP_Category), v.bp_simple || '', bpEdge ? 'Clean_Data (2) counts High only ABOVE 140/90; this system uses ≥140 or ≥90 as specified' : (v.systolic_bp == null || v.diastolic_bp == null) ? 'An impossible BP value was left blank by the import' : '');
    add('Diagnosis_Name', nb(c.Diagnosis_Name) === 'Not Found' ? 'Unknown code' : nb(c.Diagnosis_Name), v.diagnosis_name || '', 'Unknown or missing code');
    add('Disease_Category', nb(c.Disease_Category) === 'Not Found' ? '' : nb(c.Disease_Category), v.disease_category || '');
    add('Facility_Name', nb(c.Facility_Name) === 'Not Found' ? 'Unknown code' : nb(c.Facility_Name), v.facility_name || '', 'Unknown or missing code');
    add('LGA', nb(c.LGA), p.lga || '', /-/.test(nb(c.LGA)) ? 'Clean_Data (2) kept the hyphen ("Alpha-West"); the lookup name is "Alpha West"' : '');
    add('Blood_Group', nb(c.Blood_Group), p.blood_group || '');
    add('Smoker', nb(c.Smoker), v.smoker || '');
    add('Visit_Type', nb(c.Visit_Type), v.visit_type || '', nb(c.Visit_Type) === '' ? 'Visit type was missing; this system worked it out from history' : '');
  }
  return { rows, checked, cells };
}

function summarise(results, patients, compare) {
  const by = k => results.filter(r => r.outcome === k).length;
  const visits = results.filter(r => r.visit_id).length;
  const flagCount = {};
  results.forEach(r => r.flags.forEach(f => { const k = f.replace(/"[^"]*"/g, '"…"').replace(/\d[\d.,\/]*/g, '#'); flagCount[k] = (flagCount[k] || 0) + 1; }));
  return {
    rawRows: results.length, patients: patients.size, visits,
    imported: by('Imported'), corrected: by('Imported with corrections'), flagged: by('Imported with flags'),
    patientOnly: by('Imported (patient only)'), rejected: by('Rejected'),
    duplicates: results.filter(r => r.duplicateOf).length,
    standardisedValues: results.reduce((t, r) => t + r.changes.filter(c => c.kind === 'standardised').length, 0),
    correctedValues: results.reduce((t, r) => t + r.changes.filter(c => c.kind === 'corrected').length, 0),
    removedValues: results.reduce((t, r) => t + r.changes.filter(c => c.kind === 'removed').length, 0),
    compareChecked: compare.checked, compareCells: compare.cells, compareDisagreements: compare.rows.length,
    flagTypes: Object.entries(flagCount).sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ problem: k, rows: n }))
  };
}

function writeImportReport(seed, results, compare, s) {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const rowCols = [
    { header: 'Excel row', key: 'row', type: 'number', width: 10 }, { header: 'Patient ID', key: 'patient_id', width: 12 },
    { header: 'Outcome', key: 'outcome', width: 26 }, { header: 'Visit ID', key: 'visit_id', type: 'number', width: 9 },
    { header: 'Reason (rejected / patient only)', key: 'reason', width: 60, wrap: true },
    { header: 'Corrections', width: 55, wrap: true, value: r => r.changes.filter(c => c.kind === 'corrected').map(c => c.field + ': ' + c.from + ' → ' + c.to + ' (' + c.note + ')').join('\n') },
    { header: 'Values left blank', width: 55, wrap: true, value: r => r.changes.filter(c => c.kind === 'removed').map(c => c.field + ': ' + c.from + ' (' + c.note + ')').join('\n') },
    { header: 'Flags for review', width: 70, wrap: true, value: r => r.flags.join('\n') },
    { header: 'Standardised (format only)', width: 70, wrap: true, value: r => r.changes.filter(c => c.kind === 'standardised').map(c => c.field + ': ' + c.from + ' → ' + c.to).join('; ') }
  ];
  const summary = [
    ['Source file', seed.source_file], ['Imported on', new Date().toLocaleString('en-GB')], ['', ''],
    ['Rows in Raw_Data', s.rawRows], ['Patients created', s.patients], ['Visits created', s.visits], ['', ''],
    ['Rows imported as they were (format fixes only)', s.imported], ['Rows imported with corrections', s.corrected], ['Rows imported with flags for review', s.flagged],
    ['Rows imported as patient only (no visit data)', s.patientOnly], ['Rows rejected', s.rejected], ['   of which duplicates', s.duplicates], ['', ''],
    ['Values standardised (case, spaces, spellings, date text, units text)', s.standardisedValues], ['Values corrected (unit slips: kg typed as grams, m typed as cm)', s.correctedValues],
    ['Impossible values left blank (not guessed)', s.removedValues], ['', ''],
    ['Clean_Data (2) patients compared', s.compareChecked], ['Cells compared', s.compareCells], ['Disagreements with Clean_Data (2)', s.compareDisagreements], ['', ''],
    ['How to read this report', 'Every Raw_Data row appears once in "All rows". Nothing in the original file was changed; the original rows are also kept in the database table raw_import.'],
    ['Rule', 'Certain fixes are made (formats, obvious unit slips). Anything uncertain is FLAGGED and left for a person: unknown codes, impossible values, dates outside the study window, age mismatches, missing values.'],
    ['Synthetic data', '100% synthetic teaching data: every name, ID, district and facility is invented.']
  ].concat([['', ''], ['Problems found (by type)', 'Rows']]).concat(s.flagTypes.map(f => [f.problem, f.rows]));
  const sheets = [
    { name: 'Summary', title: 'HayMedics Hospital - Import Report', columns: [{ header: 'Item', width: 70 }, { header: 'Value', width: 90, wrap: true }], rows: summary },
    { name: 'All rows', columns: rowCols, rows: results },
    { name: 'Corrected', columns: rowCols.slice(0, 4).concat([rowCols[5]]), rows: results.filter(r => r.changes.some(c => c.kind === 'corrected')) },
    { name: 'Flagged', columns: rowCols.slice(0, 4).concat([rowCols[6], rowCols[7]]), rows: results.filter(r => r.flags.length && r.outcome !== 'Rejected') },
    { name: 'Rejected', columns: rowCols.slice(0, 3).concat([rowCols[4]]), rows: results.filter(r => r.outcome === 'Rejected') },
    { name: 'vs Clean_Data (2)', columns: [{ header: 'Patient ID', key: 'patient_id', width: 12 }, { header: 'Column', key: 'column', width: 18 }, { header: 'Clean_Data (2) says', key: 'theirs', width: 24 }, { header: 'This system says', key: 'ours', width: 24 }, { header: 'Why they differ', key: 'explanation', width: 80, wrap: true }], rows: compare.rows },
    { name: 'Cleaning rules', columns: [{ header: 'Column', width: 22 }, { header: 'Rule used (same code as the input form: rules.js)', width: 110, wrap: true }], rows: RULES_TEXT }
  ];
  const file = path.join(REPORT_DIR, 'Import Report.xlsx');
  fs.writeFileSync(file, writeXlsx(sheets));
  return file;
}

const RULES_TEXT = [
  ['Patient_ID', 'Trim, upper case, put back the hyphen: "sy-0146 " and "SY0090" become SY-0146 and SY-0090. Same ID = same person.'],
  ['Full_Name', 'Remove extra and non-breaking spaces, Proper Case, split at the first space into First name and Surname.'],
  ['Sex', 'M, m, male, MALE → Male; F, f, female → Female (from the sex mapping in Lookup_Tables). Blank stays blank and is flagged.'],
  ['Dates', 'Real Excel dates are used as they are. Text dates are read as day/month/year: 13/09/1990, 02.07.1985 and 1976-05-07 all work. Impossible dates are flagged.'],
  ['Age_Years', '"78 yrs", "79 years", " 47" → 78, 79, 47. Kept as "recorded age"; the system calculates the real age from the dates and flags any difference.'],
  ['Weight_g', 'Strip "g" and commas; grams ÷ 1000 = kg. A value between 30 and 250 was typed in kg: kept as kg (corrected). Anything else outside 30,000–250,000 g is left blank and flagged.'],
  ['Height_cm', 'Strip "cm"; cm ÷ 100 = m. A value between 1.2 and 2.2 was typed in metres: kept (corrected). Anything else outside 120–220 cm is left blank and flagged.'],
  ['Systolic / Diastolic', 'Kept when inside 70–250 / 40–150 mmHg; otherwise left blank and flagged. Systolic not above diastolic is flagged.'],
  ['Fasting glucose', 'Optional. Kept when inside 2.5–30 mmol/L.'],
  ['Diagnosis / Facility codes', 'Trim and upper case ("htn", "MAL " → HTN, MAL). Codes not in Lookup_Tables (e.g. HTM, DM, F07) are kept as typed and flagged.'],
  ['LGA', 'Fix spaces, hyphens and case, then match the LGA list ("alpha west", "Alpha-West" → Alpha West). Missing LGA is flagged.'],
  ['Blood_Group', '"O Positive", "o positive", "O+ve", "Opos", "O POS" → O+; "ab positive" → AB+.'],
  ['Smoker', 'no, N, NO, n → No; YES, Y, y → Yes.'],
  ['Visit_Type', 'new, NEW, "New " → New; F/U, FU, follow up, Followup, Follow-Up → Follow-up. Missing → worked out from the patient\'s visit history.'],
  ['Duplicates', 'One visit per patient per date. Later rows for the same patient and date are rejected with the row they duplicate; if their values differ, the difference is listed.'],
  ['Computed columns', 'Age at visit and age group; BMI (1 decimal) and WHO BMI category from Lookup_Tables; BP category (Normal <130/<85, High-normal 130–139/85–89, Hypertension ≥140 or ≥90, Crisis ≥180 or ≥120) and simple Normal/High (≥140 or ≥90); WHO glucose category; diagnosis name and category; facility name and type; clinical flags; complete-data mark.']
];

module.exports = { runImport, cleanRow, compareWithClean2, loadLookups };
