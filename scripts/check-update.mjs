#!/usr/bin/env node
/**
 * 版本检查与自动更新（通用版）
 *
 * 用法：
 *   node scripts/check-update.mjs [--check] [--force] [--json] [--repo owner/name] [--branch main]
 *
 * 行为：
 *   1. 读取本地 VERSION 与 config/update.json。
 *   2. 从 GitHub 仓库（raw.githubusercontent.com）读取远程 VERSION 并比较。
 *   3. 远程版本更高且未使用 --check / CREDIT_REPORT_AUTO_UPDATE=0 时，自动下载并覆盖技能目录（保留本地 config/models.json）。
 *
 * 退出码：0 成功（含已是最新/已更新）；1 检查或更新失败；2 仅检查发现新版本但未更新。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import https from 'node:https';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_DIR = path.resolve(__dirname, '..');
const VERSION_FILE = path.join(SKILL_DIR, 'VERSION');
const UPDATE_CONFIG_FILE = path.join(SKILL_DIR, 'config', 'update.json');

const argv = process.argv.slice(2);
function argValue(name, def = '') {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith('--') ? argv[i + 1] : def;
}
const CHECK_ONLY = argv.includes('--check');
const FORCE = argv.includes('--force');
const JSON_OUT = argv.includes('--json');

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function readVersion(file) {
  try { return fs.readFileSync(file, 'utf8').trim().split(/\s+/)[0]; } catch { return ''; }
}
function parseVersion(v) {
  return String(v || '').replace(/^v/i, '').split(/[.\-+]/).map((x) => Number.parseInt(x, 10) || 0);
}
function compareVersion(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}
function fetchBuffer(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 6) return reject(new Error('重定向次数过多'));
    let req;
    try {
      req = https.get(url, { headers: { 'User-Agent': 'credit-report-skill-updater', Accept: '*/*' }, timeout: 20000 }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, url).toString();
          fetchBuffer(next, redirects + 1).then(resolve, reject);
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}：${url}`));
          resolve(buf);
        });
      });
    } catch (e) { return reject(e); }
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}
function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 180000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, ...opts }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err ? err.message : '' });
    });
  });
}
function copyTree(src, dst, skipNames = new Set(['.git'])) {
  let count = 0;
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipNames.has(ent.name)) continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) count += copyTree(s, d, skipNames);
    else if (ent.isFile()) { fs.mkdirSync(path.dirname(d), { recursive: true }); fs.copyFileSync(s, d); count++; }
  }
  return count;
}
function findExtractedRoot(dir) {
  const items = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.'));
  if (items.length === 1 && fs.existsSync(path.join(dir, items[0].name, 'SKILL.md'))) return path.join(dir, items[0].name);
  if (fs.existsSync(path.join(dir, 'SKILL.md'))) return dir;
  return items.length ? path.join(dir, items[0].name) : dir;
}

function finish(result, extraLines = []) {
  const lines = [
    `UPDATE_STATUS=${result.status}`,
    `LOCAL_VERSION=${result.localVersion || ''}`,
    `REMOTE_VERSION=${result.remoteVersion || ''}`,
  ];
  if (result.repo) lines.push(`UPDATE_REPO=${result.repo}`);
  if (result.message) lines.push(`UPDATE_MESSAGE=${result.message}`);
  console.log(lines.join('\n'));
  for (const l of extraLines) console.log(l);
  if (JSON_OUT) console.log(JSON.stringify(result, null, 2));
  process.exit(result.exitCode ?? 0);
}

const localVersion = readVersion(VERSION_FILE);
const cfg = readJson(UPDATE_CONFIG_FILE, {}) || {};
const repo = String(argValue('--repo', cfg.repo || process.env.CREDIT_REPORT_UPDATE_REPO || '')).trim();
const branch = String(argValue('--branch', cfg.branch || 'main')).trim() || 'main';
const autoUpdateEnv = process.env.CREDIT_REPORT_AUTO_UPDATE;
const allowUpdate = FORCE || (!CHECK_ONLY && autoUpdateEnv !== '0' && cfg.autoUpdate !== false);

if (!localVersion) {
  finish({ status: 'error', exitCode: 1, message: '未找到本地 VERSION 文件，无法检查更新' });
}
if (cfg.enabled === false) {
  finish({ status: 'disabled', localVersion, message: 'config/update.json 中 enabled=false，已关闭版本检查', exitCode: 0 });
}
if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
  finish({ status: 'not_configured', localVersion, message: '尚未在 config/update.json 配置 GitHub 仓库（owner/repo），跳过版本检查', exitCode: 0 });
}

const rawBase = process.env.CREDIT_REPORT_UPDATE_BASE || `https://raw.githubusercontent.com/${repo}/${branch}`;
let remoteVersion = '';
try {
  const buf = await fetchBuffer(`${rawBase}/VERSION`);
  remoteVersion = String(buf.toString('utf8')).trim().split(/\s+/)[0];
} catch (e) {
  finish({ status: 'error', exitCode: 1, repo, localVersion, message: `读取远程版本失败（可能是离线或仓库不可访问）：${e.message}` });
}
if (!/^\d+(?:\.\d+)*/.test(remoteVersion)) {
  finish({ status: 'error', exitCode: 1, repo, localVersion, remoteVersion, message: `远程 VERSION 内容无法识别：${remoteVersion || '(空)'}` });
}

const cmp = compareVersion(localVersion, remoteVersion);
const baseResult = { repo, branch, localVersion, remoteVersion, checkedAt: new Date().toISOString() };
if (cmp >= 0) {
  finish({ ...baseResult, status: 'up_to_date', message: `当前已是最新版本 v${localVersion}`, exitCode: 0 });
}
if (!allowUpdate) {
  finish({
    ...baseResult,
    status: 'update_available',
    updated: false,
    message: `发现新版本 v${remoteVersion}（当前 v${localVersion}），当前为仅检查/已关闭自动更新，未执行更新。可运行：node "${path.join(SKILL_DIR, 'scripts', 'check-update.mjs')}" --force`,
    exitCode: 2,
  });
}

// ---- 执行更新 ----
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-report-update-'));
let sourceDir = '';
let method = '';
let errMsg = '';

try {
  const cloneDir = path.join(tmpBase, 'clone');
  const gitRes = await runCmd('git', ['clone', '--depth', '1', '--branch', branch, '--single-branch', `https://github.com/${repo}.git`, cloneDir]);
  if (gitRes.ok && fs.existsSync(path.join(cloneDir, 'SKILL.md'))) {
    sourceDir = cloneDir;
    method = 'git-clone';
  } else {
    errMsg = gitRes.error || gitRes.stderr || 'git clone 失败';
  }
} catch (e) { errMsg = e.message; }

if (!sourceDir) {
  try {
    const zipBuf = await fetchBuffer(`https://codeload.github.com/${repo}/zip/refs/heads/${branch}`);
    const zipFile = path.join(tmpBase, 'repo.zip');
    fs.writeFileSync(zipFile, zipBuf);
    const extractDir = path.join(tmpBase, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });
    let extracted = false;
    for (const [cmd, args] of [['tar', ['-xf', zipFile, '-C', extractDir]], ['unzip', ['-q', zipFile, '-d', extractDir]]]) {
      const r = await runCmd(cmd, args);
      if (r.ok) { extracted = true; break; }
    }
    if (!extracted && process.platform === 'win32') {
      const r = await runCmd('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`]);
      extracted = r.ok;
    }
    if (extracted) {
      const root = findExtractedRoot(extractDir);
      if (fs.existsSync(path.join(root, 'SKILL.md'))) { sourceDir = root; method = 'zip'; }
    }
    if (!sourceDir) errMsg += '；ZIP 下载或解压失败';
  } catch (e) {
    errMsg += `；ZIP 方式失败：${e.message}`;
  }
}

if (!sourceDir) {
  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch { /* ignore */ }
  finish({ ...baseResult, status: 'error', exitCode: 1, message: `下载新版本失败（不影响继续使用当前版本）：${errMsg}` });
}

// 保留本地模型配置
const localModelsConfig = path.join(SKILL_DIR, 'config', 'models.json');
const savedModels = fs.existsSync(localModelsConfig) ? fs.readFileSync(localModelsConfig) : null;

let copied = 0;
let copyError = '';
try {
  copied = copyTree(sourceDir, SKILL_DIR, new Set(['.git']));
  if (savedModels) fs.writeFileSync(localModelsConfig, savedModels);
} catch (e) { copyError = e.message; }
try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch { /* ignore */ }

if (copyError) {
  finish({ ...baseResult, status: 'error', exitCode: 1, message: `覆盖技能文件失败：${copyError}` });
}
const newVersion = readVersion(VERSION_FILE) || remoteVersion;
finish({
  ...baseResult,
  status: 'updated',
  updated: true,
  previousVersion: localVersion,
  newVersion,
  method,
  filesCopied: copied,
  preserved: savedModels ? ['config/models.json'] : [],
  message: `已从 v${localVersion} 更新到 v${newVersion}（${method}，覆盖 ${copied} 个文件，保留本地 config/models.json）`,
  exitCode: 0,
});
