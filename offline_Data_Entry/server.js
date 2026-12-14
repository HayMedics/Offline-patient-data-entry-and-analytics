/*
 * HayMedics Hospital - offline server
 * Start: double-click START.bat (Windows) or run:  node server.js
 * Other devices on the same Wi-Fi/router open the address printed in the window.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const store = require('./db');
const { A } = require('./api');
const { writeXlsx } = require('./xlsx');
const S = require('./search');

const CONFIG_FILE = path.join(__dirname, 'config.json');
const config = Object.assign({ port: 8090, backupEveryMinutes: 30 }, fs.existsSync(CONFIG_FILE) ? JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) : {});
if (process.env.HMS_PORT) config.port = Number(process.env.HMS_PORT);
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.webmanifest': 'application/manifest+json' };

/* ---------- first run: build the database and import the Excel history ---------- */
if (!store.q.get('SELECT COUNT(*) AS n FROM users').n) require('./setup').firstRun();

function send(res, status, body, type, extra) {
  res.writeHead(status, Object.assign({ 'Content-Type': type || 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }, extra || {}));
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > limit) { reject(new Error('Request too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function lan() { const out = []; Object.values(os.networkInterfaces()).forEach(l => (l || []).forEach(a => { if (a.family === 'IPv4' && !a.internal) out.push(a.address); })); return out; }

/* slow down password guessing */
const failures = new Map();
const blocked = ip => { const f = failures.get(ip); return f && f.count >= 8 && Date.now() < f.until; };
const noteFailure = ip => { const f = failures.get(ip) || { count: 0, until: 0 }; f.count++; f.until = Date.now() + 10 * 60000; failures.set(ip, f); };

let changedSinceBackup = false;

async function handleApi(req, res, name) {
  if (req.method !== 'POST') return send(res, 405, { success: false, message: 'Use POST' });
  const action = A[name];
  if (!action) return send(res, 404, { success: false, message: 'Unknown action' });
  let args;
  try { const b = JSON.parse((await readBody(req, 4 * 1024 * 1024)).toString('utf8') || '{}'); args = Array.isArray(b.args) ? b.args : []; }
  catch (e) { return send(res, 400, { success: false, message: 'Bad request' }); }
  const ip = req.socket.remoteAddress || '';
  let user = null;
  if (action.roles) {
    user = store.Sessions.user(req.headers['x-session']);
    if (!user) return send(res, 401, { success: false, message: 'Please sign in again', signedOut: true });
    if (!action.roles.includes(user.role)) return send(res, 403, { success: false, message: 'Your role (' + user.role + ') cannot do this.' });
  } else if (name === 'login' && blocked(ip)) return send(res, 429, { success: false, message: 'Too many failed sign-ins. Wait 10 minutes.' });
  try {
    // every action runs in ONE transaction: all of it is saved, or none of it
    const result = store.transaction(() => action.fn(args, user, { ip }));
    if (name === 'login') { if (result.success) failures.delete(ip); else noteFailure(ip); }
    if (result && result.success && !/^(get|list|search|dashboard|drill|report|bootstrap|recent|check|audit|backupInfo|login)/.test(name)) changedSinceBackup = true;
    send(res, 200, result);
  } catch (e) {
    console.error(new Date().toISOString(), name, e);
    send(res, 500, { success: false, message: 'Server error: ' + e.message });
  }
}

async function runBackup(label) {
  try { const f = await store.backupNow(label); changedSinceBackup = false; console.log(new Date().toLocaleTimeString('en-GB') + '  Backup saved: ' + path.basename(f)); return f; }
  catch (e) { console.error('Backup failed:', e.message); return null; }
}

async function handleFiles(req, res, what) {
  const user = store.Sessions.user(req.headers['x-session']);
  if (!user) return send(res, 401, { success: false, message: 'Please sign in again', signedOut: true });
  if (what === 'export' && req.method === 'POST') {             // any signed-in user: exports what their screen already shows
    let b; try { b = JSON.parse((await readBody(req, 30 * 1024 * 1024)).toString('utf8')); } catch (e) { return send(res, 400, { success: false, message: 'Bad request' }); }
    const buf = writeXlsx((b.sheets || []).slice(0, 10));
    return send(res, 200, buf, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', { 'Content-Disposition': 'attachment; filename="' + String(b.filename || 'export').replace(/[^\w .-]/g, '') + '.xlsx"' });
  }
  if (what === 'import-report' && req.method === 'POST') {
    if (user.role === 'Data Entry Clerk') return send(res, 403, { success: false, message: 'Not for your role' });
    const f = path.join(__dirname, 'reports', 'Import Report.xlsx');
    if (!fs.existsSync(f)) return send(res, 404, { success: false, message: 'No import report yet' });
    return send(res, 200, fs.readFileSync(f), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', { 'Content-Disposition': 'attachment; filename="Import Report.xlsx"' });
  }
  if (user.role !== 'Admin') return send(res, 403, { success: false, message: 'Admin only' });
  if (what === 'backup' && req.method === 'POST') {
    const f = await runBackup('manual'); if (!f) return send(res, 500, { success: false, message: 'Backup failed' });
    store.audit(user, 'backup', 'database', null, null, null, path.basename(f));
    return send(res, 200, fs.readFileSync(f), 'application/gzip', { 'Content-Disposition': 'attachment; filename="' + path.basename(f) + '"' });
  }
  if (what === 'restore' && req.method === 'POST') {
    try {
      const buf = await readBody(req, 500 * 1024 * 1024);
      const safety = await store.restoreFrom(buf);
      S.changed();
      store.audit(user, 'restore', 'database', null, null, null, 'Restored from an uploaded backup; safety copy ' + path.basename(safety));
      return send(res, 200, { success: true, message: 'Restored. A copy of the data before the restore was saved as ' + path.basename(safety) + '. Everyone must sign in again.' });
    } catch (e) { return send(res, 400, { success: false, message: e.message }); }
  }
  send(res, 404, { success: false, message: 'Unknown' });
}

function handleStatic(req, res, urlPath) {
  if (urlPath === '/rules.js') return fs.createReadStream(path.join(__dirname, 'rules.js')).pipe((res.writeHead(200, { 'Content-Type': TYPES['.js'], 'Cache-Control': 'no-cache' }), res));
  const file = path.normalize(path.join(PUBLIC, decodeURIComponent(urlPath === '/' ? '/index.html' : urlPath)));
  if (!file.startsWith(PUBLIC)) return send(res, 403, 'Forbidden', 'text/plain');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found', 'text/plain');
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': ext === '.html' || ext === '.js' && !file.includes('vendor') ? 'no-cache' : 'public, max-age=604800', 'X-Content-Type-Options': 'nosniff' });
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath.startsWith('/api/')) return handleApi(req, res, urlPath.slice(5));
  if (urlPath.startsWith('/files/')) return handleFiles(req, res, urlPath.slice(7));
  if (urlPath === '/logout' && req.method === 'POST') { store.Sessions.end(req.headers['x-session'] || ''); return send(res, 200, { success: true }); }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain');
  handleStatic(req, res, urlPath);
});
server.on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? '\n  Port ' + config.port + ' is already in use. Is HayMedics already open in another window?\n' : e);
  process.exit(1);
});
server.listen(config.port, '0.0.0.0', () => {
  console.log('\n  HayMedics Hospital is running. Keep this window open.');
  console.log('  (Synthetic teaching data: no real patients.)\n');
  console.log('  On this computer:   http://localhost:' + config.port);
  lan().forEach(a => console.log('  On other devices:   http://' + a + ':' + config.port + '   (same Wi-Fi / router)'));
  console.log('\n  Database: ' + store.DB_FILE);
  console.log('  Automatic backup every ' + config.backupEveryMinutes + ' minutes when something changed. Folder: ' + store.BACKUP_DIR + '\n');
  if (!process.env.HMS_NO_BACKUP) runBackup('startup');
  setInterval(() => { if (changedSinceBackup) runBackup('auto'); }, Math.max(5, Number(config.backupEveryMinutes) || 30) * 60000);
});
function shutdown() { try { store.db.close(); } catch (_) {} process.exit(0); }
['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'].forEach(s => process.on(s, shutdown));
module.exports = server;
