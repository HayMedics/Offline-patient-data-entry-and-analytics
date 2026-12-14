/*
 * First run (runs by itself the first time the server starts):
 *   - creates the four starting accounts,
 *   - imports the Excel history (importer.js) and writes reports/Import Report.xlsx.
 * Run again by hand only on an empty database:  node setup.js
 */
'use strict';
const path = require('path');
const store = require('./db');
const { runImport } = require('./importer');

const STARTING_USERS = [
  ['admin', 'Hospital Admin', 'Admin', 'HayAdmin@2026'],
  ['manager', 'Data Manager', 'Data Manager', 'HayManager@2026'],
  ['clerk', 'Records Clerk', 'Data Entry Clerk', 'HayClerk@2026'],
  ['viewer', 'Dr Clinician', 'Clinician/Viewer', 'HayViewer@2026']
];

function firstRun() {
  console.log('\n  First run: creating the database and importing the Excel history...');
  store.transaction(() => {
    STARTING_USERS.forEach(([u, n, r, p]) => store.q.run('INSERT INTO users (username, full_name, role, password_hash, created_at) VALUES (?,?,?,?,?)', u, n, r, store.hashPassword(p), store.now()));
    store.Settings.set('Hospital name', 'HayMedics Hospital');
    store.Settings.set('Follow-up days', '28');
  });
  const r = runImport(path.join(__dirname, 'seed', 'source.json'));
  const s = r.summary;
  console.log('  Imported ' + s.rawRows + ' Excel rows -> ' + s.patients + ' patients, ' + s.visits + ' visits.');
  console.log('  Rejected ' + s.rejected + ' rows (' + s.duplicates + ' duplicates); ' + s.flagged + ' rows flagged for review.');
  console.log('  Import Report: ' + r.file);
  console.log('\n  Starting sign-ins (change them in Users):');
  STARTING_USERS.forEach(([u, , r2, p]) => console.log('    ' + (r2 + ':').padEnd(19) + u.padEnd(9) + ' / ' + p));
  console.log('');
}
if (require.main === module) {
  if (store.q.get('SELECT COUNT(*) AS n FROM users').n) { console.log('The database already has data. Nothing was changed.'); process.exit(0); }
  firstRun();
}
module.exports = { firstRun, STARTING_USERS };
