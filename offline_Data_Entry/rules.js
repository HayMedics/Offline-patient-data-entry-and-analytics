/*
 * HayMedics Hospital - shared data rules
 * ---------------------------------------
 * ONE file of rules used in TWO places:
 *   1. the browser form (live checks and the live summary card), and
 *   2. the server (final check on save, and the import of the old Excel data).
 * Because both use the same code, the form and the import can never disagree.
 *
 * Nothing here knows a diagnosis, facility or LGA by heart: those come from the
 * lookup tables (passed in as `L`). Only the clinical cut-offs (WHO bands, BP levels)
 * and the valid ranges from the Data_Dictionary live here.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HMSRules = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /* ---------- valid ranges (Data_Dictionary) ---------- */
  const LIMITS = {
    age: [18, 90], weight_kg: [30, 250], height_cm: [120, 220],
    systolic_bp: [70, 250], diastolic_bp: [40, 150], glucose: [2.5, 30],
    visit_from: '2025-01-06', visit_to: '2026-10-31'      // date window of the historical data
  };
  /* unusual but possible: the clerk must click "Confirm value" */
  const SOFT = { bmi_low: 16, bmi_high: 45, systolic_high: 180, diastolic_high: 120, glucose_high: 20, glucose_low: 3.0 };

  const AGE_GROUPS = [[60, '60+'], [45, '45–59'], [30, '30–44'], [18, '18–29']];

  /* ---------- small text helpers ---------- */
  // collapse all kinds of spaces (including the non-breaking space Excel likes) and trim
  function squash(v) { return v == null ? '' : String(v).replace(/[\s   ]+/g, ' ').trim(); }
  function blank(v) { return v == null || squash(v) === ''; }

  /** "  QUOLAN   NEXWOOD" -> "Quolan Nexwood"; "o'neil-smith" -> "O'Neil-Smith" */
  function properCase(v) {
    return squash(v).toLowerCase().replace(/(^|[\s'\-])([a-z])/g, (m, p, c) => p + c.toUpperCase());
  }
  /** first word = first name, the rest = surname */
  function splitName(full) {
    const s = properCase(full); const i = s.indexOf(' ');
    return i < 0 ? { first_name: s, surname: '' } : { first_name: s.slice(0, i), surname: s.slice(i + 1) };
  }
  const NAME_RE = /^[A-Za-z][A-Za-z'\-]*( [A-Za-z][A-Za-z'\-]*)*$/;

  /** "sy-0146 " / "SY0090" / "90" -> "SY-0090" */
  function normPatientId(v) {
    const s = squash(v).toUpperCase().replace(/\s/g, '');
    const m = s.match(/^(?:SY)?-?(\d{1,6})$/);
    return m ? 'SY-' + m[1].padStart(4, '0') : (s || null);
  }
  function formatPatientId(n) { return 'SY-' + String(n).padStart(4, '0'); }

  /** M, m, male, " MALE" -> Male */
  function normSex(v, L) {
    const s = squash(v).toLowerCase(); if (!s) return null;
    const map = (L && L.sex_map) || [];
    const hit = map.find(x => String(x.raw).toLowerCase() === s);
    if (hit) return hit.standard;
    if (s === 'male' || s === 'm') return 'Male';
    if (s === 'female' || s === 'f') return 'Female';
    return undefined; // unknown spelling
  }
  /** no, N, NO, n -> No ; YES, Y, y -> Yes */
  function normYesNo(v) {
    const s = squash(v).toLowerCase(); if (!s) return null;
    if (['yes', 'y', 'true', '1'].includes(s)) return 'Yes';
    if (['no', 'n', 'false', '0'].includes(s)) return 'No';
    return undefined;
  }
  /** new, NEW, "New " -> New ; F/U, FU, follow up, Followup -> Follow-up */
  function normVisitType(v) {
    const s = squash(v).toLowerCase().replace(/[\s\-\/]/g, ''); if (!s) return null;
    if (s === 'new' || s === 'n') return 'New';
    if (['fu', 'followup', 'review', 'repeat'].includes(s)) return 'Follow-up';
    return undefined;
  }
  /** "O Positive", "o positive", "O+ve", "Opos", "O POS", "ab positive" -> O+ / AB+ */
  function normBloodGroup(v) {
    let s = squash(v).toUpperCase().replace(/\s/g, ''); if (!s) return null;
    s = s.replace(/POSITIVE|POS|\+VE|PLUS/g, '+').replace(/NEGATIVE|NEG|-VE|MINUS/g, '-').replace(/\+\+/g, '+');
    return /^(A|B|AB|O)[+-]$/.test(s) ? s : undefined;
  }
  /** codes: trim + upper case ("htn" -> HTN, "MAL " -> MAL) */
  function normCode(v) { const s = squash(v).toUpperCase().replace(/\s/g, ''); return s || null; }
  /** LGA: fix spaces, hyphens and case, then match the lookup list ("Alpha-West", "alpha  west " -> "Alpha West") */
  function normLga(v, L) {
    const key = x => squash(String(x).replace(/[-_]/g, ' ')).toLowerCase();
    const s = squash(v); if (!s) return null;
    const hit = ((L && L.lgas) || []).find(x => key(x.name || x) === key(s));
    return hit ? (hit.name || hit) : properCase(s.replace(/[-_]/g, ' '));
  }

  /** numbers typed as text: "64700g", "57,200", "166 cm", "78 yrs" -> 64700, 57200, 166, 78 */
  function parseNumber(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'number') return isFinite(v) ? v : null;
    const s = squash(v).replace(/,/g, '').replace(/\s*(kg|g|cm|m|mmhg|mmol\/l|years?|yrs?|y)\.?$/i, '');
    if (!/^-?\d+(\.\d+)?$/.test(s)) return undefined;
    return Number(s);
  }

  /* ---------- dates (always day/month/year) ---------- */
  function pad(n) { return String(n).padStart(2, '0'); }
  function isoFromParts(y, m, d) {
    y = +y; m = +m; d = +d;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return undefined; // e.g. 31/02
    return y + '-' + pad(m) + '-' + pad(d);
  }
  /**
   * Accepts: a real Excel date ({$date}), a JS Date, an Excel serial number,
   * "13/09/1990", "02.07.1985", "13-09-1990" (day first) and "1976-05-07" (ISO).
   * Returns "yyyy-mm-dd", null when empty, or undefined when it cannot be read.
   */
  function parseDate(v) {
    if (v == null || v === '') return null;
    if (typeof v === 'object' && v.$date) return v.$date;
    if (v instanceof Date) return isNaN(v) ? undefined : v.toISOString().slice(0, 10);
    if (typeof v === 'number') { // Excel serial date
      if (v < 1 || v > 80000) return undefined;
      return new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000).toISOString().slice(0, 10);
    }
    const s = squash(v);
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/); if (m) return isoFromParts(m[1], m[2], m[3]);
    m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/); if (m) return isoFromParts(m[3], m[2], m[1]);
    return undefined;
  }
  function todayIso(now) { const d = now || new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function toDmy(iso) { return iso ? iso.slice(8, 10) + '/' + iso.slice(5, 7) + '/' + iso.slice(0, 4) : ''; }
  /** whole years between two ISO dates (birthday not yet reached = one year less) */
  function ageOn(dob, onDate) {
    if (!dob || !onDate) return null;
    const [y1, m1, d1] = dob.split('-').map(Number), [y2, m2, d2] = onDate.split('-').map(Number);
    return y2 - y1 - ((m2 < m1 || (m2 === m1 && d2 < d1)) ? 1 : 0);
  }
  function ageGroup(age) { if (age == null) return null; const g = AGE_GROUPS.find(a => age >= a[0]); return g ? g[1] : 'Under 18'; }

  /* ---------- clinical categories ---------- */
  function round1(x) { return Math.round(x * 10) / 10; }
  function bmiValue(weightKg, heightM) { return weightKg && heightM ? round1(weightKg / (heightM * heightM)) : null; }
  /** WHO bands from the lookup table (lower bound inclusive) */
  function bmiCategory(bmi, L) {
    if (bmi == null) return null;
    const bands = ((L && L.bmi_bands) || []).slice().sort((a, b) => b.lower - a.lower);
    const hit = bands.find(b => bmi >= Number(b.lower));
    return hit ? hit.class : null;
  }
  /** 4 levels: Normal <130/<85 ; High-normal 130–139/85–89 ; Hypertension ≥140 or ≥90 ; Hypertensive crisis ≥180 or ≥120 */
  function bpCategory(s, d) {
    if (s == null || d == null) return null;
    if (s >= 180 || d >= 120) return 'Hypertensive crisis';
    if (s >= 140 || d >= 90) return 'Hypertension';
    if (s >= 130 || d >= 85) return 'High-normal';
    return 'Normal';
  }
  /** the simple Normal/High column kept from Clean_Data (2), using ≥140 or ≥90 */
  function bpSimple(s, d) { return s == null || d == null ? null : (s >= 140 || d >= 90 ? 'High' : 'Normal'); }
  /** WHO fasting glucose: Normal <6.1 ; Impaired fasting glucose 6.1–6.9 ; Diabetes range ≥7.0 */
  function glucoseCategory(g) {
    if (g == null) return null;
    if (g >= 7.0) return 'Diabetes range';
    if (g >= 6.1) return 'Impaired fasting glucose';
    return 'Normal';
  }
  /** green / amber / red for the badges */
  const LEVEL = {
    'Normal': 'ok', 'Normal weight': 'ok', 'High-normal': 'warn', 'Hypertension': 'bad', 'Hypertensive crisis': 'crit', 'High': 'bad',
    'Impaired fasting glucose': 'warn', 'Diabetes range': 'bad', 'Underweight': 'warn', 'Overweight': 'warn',
    'Obesity class I': 'bad', 'Obesity class II': 'bad', 'Obesity class III': 'crit'
  };
  function level(cat) { return LEVEL[cat] || 'muted'; }

  function findCode(list, code) { return (list || []).find(x => String(x.code).toUpperCase() === String(code || '').toUpperCase()) || null; }
  function settingCode(L, key, dflt) { return String(((L && L.settings) || {})[key] || dflt).toUpperCase(); }

  /**
   * Everything the system works out by itself for one visit.
   * `v` holds clean values: first_name, surname, sex, date_of_birth, visit_date, weight_kg, height_m,
   * systolic_bp, diastolic_bp, fasting_glucose_mmolL, diagnosis_code, facility_code, lga, blood_group, smoker.
   * `ctx.previousVisits` = number of earlier visits for this patient (for New / Follow-up).
   */
  function compute(v, L, ctx) {
    ctx = ctx || {};
    const out = {};
    out.full_name = [v.first_name, v.surname].filter(Boolean).join(' ') || null;
    out.age_at_visit = ageOn(v.date_of_birth, v.visit_date);
    out.age_group = ageGroup(out.age_at_visit);
    out.bmi = bmiValue(v.weight_kg, v.height_m);
    out.bmi_category = bmiCategory(out.bmi, L);
    out.bp_category = bpCategory(v.systolic_bp, v.diastolic_bp);
    out.bp_simple = bpSimple(v.systolic_bp, v.diastolic_bp);
    out.glucose_category = glucoseCategory(v.fasting_glucose_mmolL);
    const dx = findCode(L && L.diagnoses, v.diagnosis_code), fac = findCode(L && L.facilities, v.facility_code);
    out.diagnosis_name = dx ? dx.name : (v.diagnosis_code ? 'Unknown code' : null);
    out.disease_category = dx ? dx.category : null;
    out.facility_name = fac ? fac.name : (v.facility_code ? 'Unknown code' : null);
    out.facility_type = fac ? fac.type : null;
    if (ctx.visitType) out.visit_type = ctx.visitType;
    else out.visit_type = ctx.previousVisits > 0 ? 'Follow-up' : 'New';

    // clinical flags (shown in red/amber; never block saving)
    const htn = settingCode(L, 'Hypertension code', 'HTN'), dm = settingCode(L, 'Diabetes code', 'T2DM');
    const code = String(v.diagnosis_code || '').toUpperCase(), flags = [];
    if (out.bp_category === 'Hypertensive crisis') flags.push({ code: 'crisis', level: 'crit', text: 'Hypertensive crisis (BP ≥180 or ≥120): needs urgent review' });
    if (out.glucose_category === 'Diabetes range' && code !== dm) flags.push({ code: 'dm_no_dx', level: 'bad', text: 'Glucose in the diabetes range but the diagnosis is not ' + dm });
    if (out.bmi != null && out.bmi >= 35) flags.push({ code: 'bmi35', level: 'bad', text: 'BMI ≥35 (severe obesity)' });
    if (out.bp_simple === 'High' && code && code !== htn && out.bp_category !== 'Hypertensive crisis') flags.push({ code: 'bp_no_dx', level: 'warn', text: 'BP is high (≥140/90) but the diagnosis is not ' + htn });
    if (code === htn && out.bp_category === 'Normal') flags.push({ code: 'htn_normal', level: 'info', text: 'Diagnosis ' + htn + ' but BP is normal today (controlled, or check the diagnosis)' });
    if (code === dm && out.glucose_category === 'Normal') flags.push({ code: 'dm_normal', level: 'info', text: 'Diagnosis ' + dm + ' but fasting glucose is normal today (controlled, or check the diagnosis)' });
    out.clinical_flags = flags;

    // complete record = every required field present and every code known (glucose is optional)
    const need = [v.sex, v.date_of_birth, v.visit_date, v.weight_kg, v.height_m, v.systolic_bp, v.diastolic_bp, v.lga, v.blood_group, v.smoker];
    out.complete = need.every(x => x != null && x !== '') && !!dx && !!fac ? 1 : 0;
    return out;
  }

  /**
   * Checks for the input form (and the server on save).
   * `f` = what the clerk typed: first_name, surname, sex, date_of_birth (yyyy-mm-dd), visit_date,
   * weight_kg, height_cm, systolic_bp, diastolic_bp, fasting_glucose_mmolL, diagnosis_code, facility_code,
   * lga, blood_group, smoker.
   * Returns { errors: {field: message}, warnings: {field: message}, clean: {...} }.
   * Errors block saving. Warnings need the "Confirm value" tick.
   */
  function validateForm(f, L, opts) {
    opts = opts || {};
    const lim = Object.assign({}, LIMITS, (L && L.limits) || {});
    const errors = {}, warnings = {}, c = {};
    const today = opts.today || todayIso();
    const num = (k, label, unit, range, optional) => {
      const raw = f[k];
      if (raw == null || String(raw).trim() === '') { if (!optional) errors[k] = label + ' is required.'; return null; }
      const n = parseNumber(raw);
      if (n == null || n === undefined || isNaN(n)) { errors[k] = label + ' must be a number.'; return null; }
      if (n < range[0] || n > range[1]) { errors[k] = label + ' must be between ' + range[0] + ' and ' + range[1] + ' ' + unit + '. You typed ' + n + '.'; return n; }
      return n;
    };

    // names
    ['first_name', 'surname'].forEach(k => {
      const label = k === 'first_name' ? 'First name' : 'Surname';
      const s = properCase(f[k]);
      if (!s) errors[k] = label + ' is required.';
      else if (!NAME_RE.test(s)) errors[k] = label + ' can only contain letters, a hyphen (-) or an apostrophe (\').';
      c[k] = s || null;
    });
    // sex
    c.sex = normSex(f.sex, L) || null;
    if (!c.sex) errors.sex = 'Choose Male or Female.';
    // dates
    c.date_of_birth = parseDate(f.date_of_birth) || null;
    c.visit_date = parseDate(f.visit_date) || null;
    if (!c.date_of_birth) errors.date_of_birth = f.date_of_birth ? 'Date of birth is not a real date (use dd/mm/yyyy).' : 'Date of birth is required.';
    if (!c.visit_date) errors.visit_date = f.visit_date ? 'Visit date is not a real date (use dd/mm/yyyy).' : 'Visit date is required.';
    else if (c.visit_date > today) errors.visit_date = 'Visit date cannot be in the future.';
    if (c.date_of_birth && c.date_of_birth > today) errors.date_of_birth = 'Date of birth cannot be in the future.';
    if (c.date_of_birth && c.visit_date && !errors.visit_date && !errors.date_of_birth) {
      if (c.date_of_birth >= c.visit_date) errors.date_of_birth = 'Date of birth must be before the visit date.';
      else {
        const age = ageOn(c.date_of_birth, c.visit_date);
        if (age < lim.age[0] || age > lim.age[1]) errors.date_of_birth = 'Age at visit would be ' + age + ' years. This register is for adults aged ' + lim.age[0] + '–' + lim.age[1] + '.';
      }
    }
    // measurements (kg and cm on the form; height is stored in metres)
    c.weight_kg = num('weight_kg', 'Weight', 'kg', lim.weight_kg);
    const hcm = num('height_cm', 'Height', 'cm', lim.height_cm);
    c.height_m = hcm == null ? null : round2(hcm / 100);
    c.systolic_bp = num('systolic_bp', 'Systolic BP', 'mmHg', lim.systolic_bp);
    c.diastolic_bp = num('diastolic_bp', 'Diastolic BP', 'mmHg', lim.diastolic_bp);
    c.fasting_glucose_mmolL = num('fasting_glucose_mmolL', 'Fasting glucose', 'mmol/L', lim.glucose, true);
    ['systolic_bp', 'diastolic_bp'].forEach(k => { if (c[k] != null && !Number.isInteger(c[k])) errors[k] = 'Blood pressure is a whole number (no decimals).'; });
    if (c.systolic_bp != null && c.diastolic_bp != null && !errors.systolic_bp && !errors.diastolic_bp && c.systolic_bp <= c.diastolic_bp)
      errors.diastolic_bp = 'Diastolic must be lower than systolic (' + c.systolic_bp + '). Check the order of the two numbers.';
    // lookups
    c.diagnosis_code = normCode(f.diagnosis_code);
    if (!c.diagnosis_code) errors.diagnosis_code = 'Choose a diagnosis.';
    else if (!findCode(activeOnly(L && L.diagnoses), c.diagnosis_code)) errors.diagnosis_code = 'Choose a diagnosis from the list.';
    c.facility_code = normCode(f.facility_code);
    if (!c.facility_code) errors.facility_code = 'Choose a facility.';
    else if (!findCode(activeOnly(L && L.facilities), c.facility_code)) errors.facility_code = 'Choose a facility from the list.';
    c.lga = blank(f.lga) ? null : normLga(f.lga, L);
    if (!c.lga) errors.lga = 'Choose the LGA.';
    else if (!activeOnly(L && L.lgas).some(x => (x.name || x) === c.lga)) errors.lga = 'Choose an LGA from the list.';
    c.blood_group = normBloodGroup(f.blood_group) || null;
    if (!c.blood_group) errors.blood_group = 'Choose the blood group.';
    c.smoker = normYesNo(f.smoker) || null;
    if (!c.smoker) errors.smoker = 'Choose Yes or No.';

    // soft warnings (only when the hard checks passed)
    const bmi = !errors.weight_kg && !errors.height_cm ? bmiValue(c.weight_kg, c.height_m) : null;
    if (bmi != null && bmi < SOFT.bmi_low) warnings.weight_kg = 'BMI would be ' + bmi + ' (below ' + SOFT.bmi_low + '). Check weight and height.';
    if (bmi != null && bmi > SOFT.bmi_high) warnings.weight_kg = 'BMI would be ' + bmi + ' (above ' + SOFT.bmi_high + '). Check weight and height.';
    if (!errors.systolic_bp && c.systolic_bp >= SOFT.systolic_high) warnings.systolic_bp = 'Systolic ' + c.systolic_bp + ' is very high. Re-check the reading.';
    if (!errors.diastolic_bp && c.diastolic_bp >= SOFT.diastolic_high) warnings.diastolic_bp = 'Diastolic ' + c.diastolic_bp + ' is very high. Re-check the reading.';
    if (!errors.fasting_glucose_mmolL && c.fasting_glucose_mmolL != null && (c.fasting_glucose_mmolL >= SOFT.glucose_high || c.fasting_glucose_mmolL < SOFT.glucose_low))
      warnings.fasting_glucose_mmolL = 'Glucose ' + c.fasting_glucose_mmolL + ' mmol/L is unusual. Make sure it is mmol/L, not mg/dL.';

    // confirmed warnings let the form save
    const confirmed = opts.confirmed || {};
    const unconfirmed = Object.keys(warnings).filter(k => !confirmed[k]);
    return { errors, warnings, unconfirmed, clean: c, ok: !Object.keys(errors).length && !unconfirmed.length };
  }
  function round2(x) { return Math.round(x * 100) / 100; }
  function activeOnly(list) { return (list || []).filter(x => x.active == null || x.active === 1 || x.active === true); }

  return {
    LIMITS, SOFT, squash, blank, properCase, splitName, normPatientId, formatPatientId, normSex, normYesNo, normVisitType,
    normBloodGroup, normCode, normLga, parseNumber, parseDate, todayIso, toDmy, ageOn, ageGroup, round1, round2, bmiValue,
    bmiCategory, bpCategory, bpSimple, glucoseCategory, level, findCode, compute, validateForm, NAME_RE
  };
}));
