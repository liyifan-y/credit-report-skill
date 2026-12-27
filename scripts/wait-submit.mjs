import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const args = process.argv.slice(2);
function arg(name, def = '') { const i = args.indexOf(name); return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : def; }
const workspace = path.resolve(arg('--workspace', process.cwd()));
const timeoutSec = Math.max(1, Number(arg('--timeout', '300')) || 300);
const sessionFile = path.join(workspace, '工作底稿', '.session', 'current.json');
const start = Date.now();
let printedUrl = '';
let lastNotice = 0;

function readSession() {
  try { return JSON.parse(fs.readFileSync(sessionFile, 'utf8')); } catch { return null; }
}
function checkAlive(session) {
  return new Promise((resolve) => {
    if (!session?.formUrl) return resolve(false);
    let req;
    try {
      req = http.get(`${session.formUrl.replace(/\/$/, '')}/api/health`, { timeout: 1500 }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            resolve(res.statusCode === 200 && j.ok === true && j.sessionId === session.sessionId);
          } catch { resolve(false); }
        });
      });
    } catch { return resolve(false); }
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

console.log('[wait-submit] 等待客户经理在交互页面提交任务包…');
const initial = readSession();
if (initial && initial.status === 'waiting') {
  const alive = await checkAlive(initial);
  if (!alive) {
    console.log(`FORM_DEAD=1`);
    console.log(`FORM_URL=${initial.formUrl || ''}`);
    console.log('❌ 检测到表单会话为等待状态，但对应服务已不在运行（可能是之前的会话已失效）。');
    console.log('请重新启动表单服务后再等待提交。');
    process.exit(3);
  }
}

const code = await new Promise((resolve) => {
  const timer = setInterval(async () => {
    const s = readSession();
    if (s?.formUrl && s.formUrl !== printedUrl) {
      printedUrl = s.formUrl;
      console.log(`FORM_URL=${s.formUrl}`);
    }
    if (s?.status === 'submitted' && s.taskFile && fs.existsSync(s.taskFile)) {
      clearInterval(timer);
      const elapsed = ((Date.now() - start) / 1000).toFixed(1);
      console.log(`✅ 已收到交互页面提交（用时 ${elapsed}s）`);
      console.log(`TASK_FILE=${s.taskFile}`);
      console.log(`RUN_ID=${s.runId}`);
      console.log(`TASK_ID=${s.taskId}`);
      console.log(`REVISION=${s.revision}`);
      console.log(`CHANGED_SCOPE=${Array.isArray(s.changedScope) ? s.changedScope.join(',') : 'ALL'}`);
      console.log(`SUBMITTED_AT=${s.submittedAt}`);
      resolve(0);
      return;
    }
    const elapsed = Date.now() - start;
    if (elapsed > timeoutSec * 1000) {
      clearInterval(timer);
      console.log(`⏳ 等待超时（${timeoutSec}s）。交互页面仍在运行：${printedUrl || '(尚未就绪)'}`);
      console.log('请告知用户：在已打开的交互页面填写并提交后，回到对话回复“已提交”。');
      resolve(2);
    } else if (elapsed - lastNotice > 30000) {
      lastNotice = elapsed;
      console.log(`[wait-submit] 仍在等待提交…（已等待 ${Math.round(elapsed / 1000)}s）`);
    }
  }, 350);
});
process.exit(code);
