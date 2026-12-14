/*
 * HayMedics Hospital - database (SQLite, built into Node.js)
 * -----------------------------------------------------------
 * One file: data/haymedics.db
 *   patients      one row per person            (patient_id SY-0000)
 *   visits        one row per clinic visit       (typed values + computed columns, stored)
 *   diagnoses, facilities, lgas, bmi_bands, blood_groups   lookup tables (Admin can edit)
 *   raw_import    the original Raw_Data rows, untouched, with what the import did to each
 *   audit_log     every create / edit / delete, with who and when
 *   users, sessions, settings
 * WAL mode + synchronous=FULL: a power cut cannot corrupt the file, and every save is one transaction.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const sqlite = require('node:sqlite');

const DATA_DIR = process.env.HMS_DATA || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'haymedics.db');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
fs.mkdirSync(DATA_DIR, { recursive: true });

let db = open();
function open() {
  const d = new sqlite.DatabaseSync(DB_FILE);
  d.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`);
  return d;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, full_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('Admin','Data Manager','Data Entry Clerk','Clinician/Viewer')),
  password_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, must_change INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, last_login TEXT);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT, last_seen TEXT);

CREATE TABLE IF NOT EXISTS diagnoses (code TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS facilities (code TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS lgas (name TEXT PRIMARY KEY, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS bmi_bands (lower REAL PRIMARY KEY, class TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS blood_groups (code TEXT PRIMARY KEY, sort INTEGER);

CREATE TABLE IF NOT EXISTS patients (
  patient_id TEXT PRIMARY KEY,                     -- SY-0000
  first_name TEXT NOT NULL, surname TEXT NOT NULL DEFAULT '', full_name TEXT NOT NULL,
  sex TEXT CHECK (sex IN ('Male','Female')), date_of_birth TEXT, blood_group TEXT, lga TEXT,
  source TEXT NOT NULL DEFAULT 'form',              -- form | import
  dq_notes TEXT NOT NULL DEFAULT '[]',              -- data-quality notes (JSON list)
  created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT);
CREATE INDEX IF NOT EXISTS idx_patients_name ON patients (full_name);

CREATE TABLE IF NOT EXISTS visits (
  visit_id INTEGER PRIMARY KEY,
  patient_id TEXT NOT NULL REFERENCES patients(patient_id),
  visit_date TEXT NOT NULL,
  -- typed by the clerk (stored in standard units)
  weight_kg REAL, height_m REAL, systolic_bp INTEGER, diastolic_bp INTEGER, fasting_glucose_mmolL REAL,
  diagnosis_code TEXT, facility_code TEXT, smoker TEXT, visit_type TEXT,
  recorded_age INTEGER,                              -- only from the old Excel data
  -- computed by rules.js and stored
  age_at_visit INTEGER, age_group TEXT, bmi REAL, bmi_category TEXT, bp_category TEXT, bp_simple TEXT,
  glucose_category TEXT, diagnosis_name TEXT, disease_category TEXT, facility_name TEXT, facility_type TEXT,
  clinical_flags TEXT NOT NULL DEFAULT '[]', dq_flags TEXT NOT NULL DEFAULT '[]', complete INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'form', raw_row INTEGER,
  entered_by INTEGER, entered_by_name TEXT, created_at TEXT NOT NULL, updated_at TEXT,
  UNIQUE (patient_id, visit_date));
CREATE INDEX IF NOT EXISTS idx_visits_date ON visits (visit_date);
CREATE INDEX IF NOT EXISTS idx_visits_patient ON visits (patient_id, visit_date);
CREATE INDEX IF NOT EXISTS idx_visits_entered ON visits (entered_by, created_at);

CREATE TABLE IF NOT EXISTS raw_import (
  row_no INTEGER PRIMARY KEY,                        -- Excel row number in Raw_Data
  source_file TEXT, raw_json TEXT NOT NULL,          -- the row exactly as typed
  outcome TEXT, patient_id TEXT, visit_id INTEGER, changes TEXT, flags TEXT, reason TEXT, imported_at TEXT);

CREATE TABLE IF NOT EXISTS import_compare (id INTEGER PRIMARY KEY, patient_id TEXT, column_name TEXT, clean_data_2 TEXT, this_system TEXT, explanation TEXT);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, user_id INTEGER, user_name TEXT, action TEXT NOT NULL,
  entity TEXT NOT NULL, entity_id TEXT, before_json TEXT, after_json TEXT, note TEXT);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log (entity, entity_id);
`;
db.exec(SCHEMA);
createViews();

/* Friendly views for DB Browser for SQLite (see "useful queries.sql") */
function createViews() {
  db.exec(`
  DROP VIEW IF EXISTS v_visits;
  CREATE VIEW v_visits AS
    SELECT v.visit_id, v.patient_id, p.full_name, p.sex, p.date_of_birth, v.visit_date, v.age_at_visit, v.age_group,
      v.weight_kg, v.height_m, v.bmi, v.bmi_category, v.systolic_bp, v.diastolic_bp, v.bp_category, v.bp_simple,
      v.fasting_glucose_mmolL, v.glucose_category, v.diagnosis_code, v.diagnosis_name, v.disease_category,
      v.facility_code, v.facility_name, v.facility_type, p.lga, p.blood_group, v.smoker, v.visit_type,
      v.complete, v.clinical_flags, v.dq_flags, v.source, v.entered_by, v.entered_by_name, v.created_at, v.raw_row
    FROM visits v JOIN patients p ON p.patient_id = v.patient_id;
  DROP VIEW IF EXISTS v_latest_visit;
  CREATE VIEW v_latest_visit AS
    SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY patient_id ORDER BY visit_date DESC, visit_id DESC) AS visit_rank FROM v_visits) WHERE visit_rank = 1;`);
}

/* ---------- helpers ---------- */
const now = () => new Date().toISOString();
function transaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch (_) {} throw e; }
}
const q = {
  all: (sql, ...a) => db.prepare(sql).all(...a),
  get: (sql, ...a) => db.prepare(sql).get(...a),
  run: (sql, ...a) => db.prepare(sql).run(...a)
};

const Settings = {
  all() { const kv = {}; q.all('SELECT key, value FROM settings').forEach(r => { kv[r.key] = r.value; }); return kv; },
  get(k, d) { const r = q.get('SELECT value FROM settings WHERE key = ?', k); return r ? r.value : d; },
  set(k, v) { q.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, v == null ? '' : String(v)); }
};

function audit(user, action, entity, id, before, after, note) {
  q.run('INSERT INTO audit_log (at, user_id, user_name, action, entity, entity_id, before_json, after_json, note) VALUES (?,?,?,?,?,?,?,?,?)',
    now(), user ? user.id : null, user ? user.full_name : 'System', action, entity, id == null ? null : String(id),
    before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, note || null);
}

/* ---------- lookups (passed to rules.js as `L`) ---------- */
function lookups() {
  return {
    diagnoses: q.all('SELECT code, name, category, active FROM diagnoses ORDER BY name'),
    facilities: q.all('SELECT code, name, type, active FROM facilities ORDER BY code'),
    lgas: q.all('SELECT name, active FROM lgas ORDER BY name'),
    bmi_bands: q.all('SELECT lower, class FROM bmi_bands ORDER BY lower'),
    blood_groups: q.all('SELECT code FROM blood_groups ORDER BY sort').map(r => r.code),
    settings: Settings.all()
  };
}

/* ---------- passwords and sessions ---------- */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return 'scrypt$' + salt + '$' + crypto.scryptSync(String(pw), salt, 64).toString('hex');
}
function checkPassword(pw, stored) {
  const [kind, salt, hash] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const test = crypto.scryptSync(String(pw), salt, 64), ref = Buffer.from(hash, 'hex');
  return ref.length === test.length && crypto.timingSafeEqual(ref, test);
}
const SESSION_DAYS = 14;
const Sessions = {
  create(userId) { const t = crypto.randomBytes(32).toString('hex'); q.run('INSERT INTO sessions VALUES (?,?,?,?)', t, userId, now(), now()); return t; },
  user(token) {
    if (!token) return null;
    const s = q.get('SELECT * FROM sessions WHERE token = ?', String(token)); if (!s) return null;
    if (Date.now() - Date.parse(s.last_seen) > SESSION_DAYS * 86400000) { this.end(token); return null; }
    const u = q.get('SELECT id, username, full_name, role, active, must_change FROM users WHERE id = ?', s.user_id);
    if (!u || !u.active) return null;
    if (Date.now() - Date.parse(s.last_seen) > 60000) q.run('UPDATE sessions SET last_seen = ? WHERE token = ?', now(), String(token));
    return u;
  },
  end(token) { q.run('DELETE FROM sessions WHERE token = ?', String(token)); },
  endAllFor(userId) { q.run('DELETE FROM sessions WHERE user_id = ?', userId); }
};

/* ---------- backups: compressed copies, made while the app keeps running ---------- */
// Kept: everything from the last 24 hours, the newest of each day for 30 days, the newest of each month for ever.
const BACKUP_RE = /^haymedics_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})(_[a-z]+)?\.db\.gz$/;
let lastBackup = null, running = null;
function stamp(d) { const p = n => String(n).padStart(2, '0'); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds()); }
function listBackups() { return fs.existsSync(BACKUP_DIR) ? fs.readdirSync(BACKUP_DIR).filter(f => BACKUP_RE.test(f)).sort() : []; }
function backupTime(f) { const m = f.match(BACKUP_RE); return new Date(m[1] + 'T' + m[2] + ':' + m[3] + ':' + m[4]).getTime(); }
function pruneBackups() {
  const t = Date.now(), days = {}, months = {};
  listBackups().reverse().forEach(f => {
    const day = f.slice(10, 20), month = f.slice(10, 17), age = (t - backupTime(f)) / 86400000;
    if (age <= 1) return;
    if (age <= 30 && !days[day]) { days[day] = months[month] = true; return; }
    if (!months[month]) { months[month] = true; return; }
    try { fs.unlinkSync(path.join(BACKUP_DIR, f)); } catch (_) {}
  });
}
async function makeBackup(label) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const base = path.join(BACKUP_DIR, 'haymedics_' + stamp(new Date()) + (label ? '_' + label : '') + '.db');
  await sqlite.backup(db, base + '.tmp');
  await pipeline(fs.createReadStream(base + '.tmp'), zlib.createGzip({ level: 6 }), fs.createWriteStream(base + '.gz'));
  fs.unlinkSync(base + '.tmp');
  lastBackup = now(); pruneBackups();
  return base + '.gz';
}
function backupNow(label) { const run = (running || Promise.resolve()).catch(() => {}).then(() => makeBackup(label)); running = run.finally(() => { if (running === run) running = null; }); return run; }
function getLastBackup() { if (lastBackup) return lastBackup; const all = listBackups(); return all.length ? new Date(backupTime(all[all.length - 1])).toISOString() : null; }

/**
 * Restore: check the uploaded file is a HayMedics database, keep a safety copy of the current one, swap the files.
 * `gzBuffer` is a .db.gz backup (or a plain .db).
 */
async function restoreFrom(buffer) {
  let raw = buffer;
  if (buffer[0] === 0x1f && buffer[1] === 0x8b) raw = zlib.gunzipSync(buffer);
  if (raw.slice(0, 15).toString('latin1') !== 'SQLite format 3') throw new Error('This is not a HayMedics backup file.');
  const tmp = DB_FILE + '.restore';
  fs.writeFileSync(tmp, raw);
  const test = new sqlite.DatabaseSync(tmp);
  try {
    const t = test.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
    ['patients', 'visits', 'users', 'diagnoses'].forEach(n => { if (!t.includes(n)) throw new Error('This file is not a HayMedics database (table ' + n + ' missing).'); });
    const ok = test.prepare('PRAGMA integrity_check').get(); if (Object.values(ok)[0] !== 'ok') throw new Error('The backup file is damaged.');
  } finally { test.close(); }
  const safety = await backupNow('beforerestore');
  db.close();
  ['-wal', '-shm'].forEach(s => { try { fs.unlinkSync(DB_FILE + s); } catch (_) {} });
  fs.renameSync(tmp, DB_FILE);
  db = open(); db.exec(SCHEMA); createViews();
  return safety;
}

function nextPatientNumber() {
  const r = q.get("SELECT MAX(CAST(SUBSTR(patient_id, 4) AS INTEGER)) AS n FROM patients WHERE patient_id GLOB 'SY-[0-9]*'");
  return (r && r.n ? r.n : 0) + 1;
}

module.exports = {
  get db() { return db; }, DB_FILE, DATA_DIR, BACKUP_DIR, q, transaction, Settings, audit, lookups, hashPassword, checkPassword,
  Sessions, backupNow, listBackups, getLastBackup, restoreFrom, nextPatientNumber, now
};
