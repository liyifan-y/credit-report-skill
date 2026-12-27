import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const args = process.argv.slice(2);
function arg(name, def = '') {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def;
}
const workspace = path.resolve(arg('--workspace', process.cwd()));
const sessionFile = path.join(workspace, '工作底稿', '.session', 'current.json');

function output(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

if (!fs.existsSync(sessionFile)) {
  output({ exists: false, status: 'none', alive: false });
  process.exit(0);
}
let session;
try { session = JSON.parse(fs.readFileSync(sessionFile, 'utf8')); }
catch { output({ exists: true, status: 'unreadable', alive: false }); process.exit(0); }

const ageMin = Math.round((Date.now() - new Date(session.createdAt || 0).getTime()) / 60000);
const base = { exists: true, status: session.status, sessionId: session.sessionId, mode: session.mode, formUrl: session.formUrl || '', createdAt: session.createdAt || '', ageMin, taskFile: session.taskFile || '', version: session.version || '' };

function checkAlive(baseInfo) {
  return new Promise((resolve) => {
    if (!baseInfo.formUrl) return resolve(false);
    let req;
    try {
      req = http.get(`${baseInfo.formUrl.replace(/\/$/, '')}/api/health`, { timeout: 1500 }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            resolve(res.statusCode === 200 && j.ok === true && (!j.sessionId || j.sessionId === baseInfo.sessionId));
          } catch { resolve(false); }
        });
      });
    } catch { return resolve(false); }
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

const alive = await checkAlive(base);
const out = { ...base, alive };
if (base.status === 'submitted' && base.taskFile) out.taskFileExists = fs.existsSync(base.taskFile);
output(out);
