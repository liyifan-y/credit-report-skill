#!/usr/bin/env node
/**
 * 版本检查与自动更新（通用版）
 *
 * 用法：
 *   node scripts/check-update.mjs [--check] [--force] [--json] [--repo owner/name] [--branch main]
 *
 * 行为：
 *   1. 读取本地 VERSION 与 config/update.json。
 *   2. 依次尝试多个下载源读取远程 VERSION 并比较：
 *        raw.githubusercontent.com -> cdn.jsdelivr.net -> api.github.com
 *      每个源都会自动尝试「系统代理 / HTTPS_PROXY / 直连」，兼容国内网络环境。
 *   3. 远程版本更高且未使用 --check / CREDIT_REPORT_AUTO_UPDATE=0 时，自动下载并覆盖技能目录
 *      （保留本地 config/models.json）。
 *
 * 退出码：0 成功（含已是最新/已更新）；1 检查或更新失败；2 仅检查发现新版本但未更新。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import https from 'node:https';
import http from 'node:http';
import tls from 'node:tls';
import { execFile, execFileSync } from 'node:child_process';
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

// ---------- 代理探测 ----------
// Windows 系统代理（浏览器/系统正在使用的代理，通常是本机 VPN/代理客户端）
function readWindowsSystemProxy() {
  if (process.platform !== 'win32') return '';
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out)) return '';
    const m = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    if (!m) return '';
    const raw = m[1].trim();
    let hostport = raw;
    if (raw.includes('=')) {
      const parts = {};
      for (const kv of raw.split(';')) {
        const idx = kv.indexOf('=');
        if (idx > 0) parts[kv.slice(0, idx).trim().toLowerCase()] = kv.slice(idx + 1).trim();
      }
      hostport = parts.https || parts.http || '';
    } else if (/^socks/i.test(raw)) {
      hostport = raw.replace(/^socks5?h?:?\/?\/?/i, '');
    }
    if (!hostport) return '';
    if (!/^[a-z]+:\/\//i.test(hostport)) hostport = 'http://' + hostport;
    return hostport;
  } catch { return ''; }
}

function buildRoutes() {
  const proxies = [];
  const add = (p) => {
    const v = String(p || '').trim();
    if (!v) return;
    if (!proxies.includes(v)) proxies.push(v);
  };
  add(readWindowsSystemProxy());
  add(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '');
  const routes = proxies.map((p) => ({ proxy: p, label: p }));
  routes.push({ proxy: '', label: '直连' });
  return routes;
}

// 记录最近一次成功的通道，后续请求（尤其是下载）优先使用它
let activeRoute = null;
function orderedRoutes() {
  const routes = buildRoutes();
  if (activeRoute) {
    const rest = routes.filter((r) => r.proxy !== activeRoute.proxy);
    return [activeRoute, ...rest];
  }
  return routes;
}

const REQUEST_TIMEOUT = 12000;

// 通过 http 代理建立 HTTPS 隧道并完成一次 GET（自动跟随重定向）
function httpsGetOnce(urlStr, proxyUrl, headers = {}, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error(`无效地址：${urlStr}`)); }
    if (u.protocol !== 'https:') return reject(new Error(`仅支持 https 地址：${urlStr}`));
    const port = u.port || 443;
    const reqOpts = {
      host: u.hostname,
      port,
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'User-Agent': 'credit-report-skill-updater', Accept: '*/*', ...headers },
    };
    let settled = false;
    const fail = (e) => { if (!settled) { settled = true; reject(e); } };
    const done = (buf) => { if (!settled) { settled = true; resolve(buf); } };

    const onResponse = (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) return fail(new Error('重定向次数过多'));
        const next = new URL(res.headers.location, urlStr).toString();
        httpsGetOnce(next, proxyUrl, headers, redirectsLeft - 1).then(done, fail);
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (status !== 200) return fail(new Error(`HTTP ${status}`));
        done(buf);
      });
      res.on('error', fail);
    };

    if (!proxyUrl) {
      const req = https.request(reqOpts, onResponse);
      req.on('error', fail);
      req.setTimeout(REQUEST_TIMEOUT, () => req.destroy(new Error('请求超时')));
      req.end();
      return;
    }

    let p;
    try { p = new URL(proxyUrl); } catch { return fail(new Error(`代理地址无效：${proxyUrl}`)); }
    const proxyPort = p.port || (p.protocol === 'https:' ? 443 : 80);
    // 本机代理（127.0.0.1 / localhost）不走系统环境代理，避免二次代理失败
    const connectReq = http.request({
      host: p.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${u.hostname}:${port}`,
      headers: { Host: `${u.hostname}:${port}` },
      timeout: REQUEST_TIMEOUT,
    });
    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return fail(new Error(`代理 CONNECT 失败（HTTP ${res.statusCode}）`));
      }
      const tlsSock = tls.connect({ socket, servername: u.hostname });
      tlsSock.on('error', fail);
      const req = https.request({ ...reqOpts, createConnection: () => tlsSock, agent: false }, onResponse);
      req.on('error', fail);
      req.setTimeout(REQUEST_TIMEOUT, () => req.destroy(new Error('请求超时')));
      req.end();
    });
    connectReq.on('timeout', () => connectReq.destroy(new Error('代理连接超时')));
    connectReq.on('error', fail);
    connectReq.end();
  });
}

// 按「最近成功的通道 -> 其余通道」依次尝试单个地址
async function fetchUrl(urlStr, headers = {}) {
  let lastErr = null;
  for (const r of orderedRoutes()) {
    try {
      const buf = await httpsGetOnce(urlStr, r.proxy, headers);
      if (!activeRoute || activeRoute.proxy !== r.proxy) activeRoute = r;
      return { buf, route: r };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('全部网络通道不可用');
}

// 多个候选地址依次尝试（镜像回退）
async function fetchAny(urlSpecs) {
  let lastErr = null;
  for (const spec of urlSpecs) {
    try {
      return await fetchUrl(spec.url, spec.headers || {});
    } catch (e) {
      lastErr = e;
      if (e && /^HTTP 404/.test(e.message)) continue;
    }
  }
  throw lastErr || new Error('全部下载源不可用');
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

// ---------- 读取远程版本 ----------
const rawBase = process.env.CREDIT_REPORT_UPDATE_BASE || `https://raw.githubusercontent.com/${repo}/${branch}`;
const versionSources = [
  { url: `${rawBase}/VERSION` },
  { url: `https://cdn.jsdelivr.net/gh/${repo}@${branch}/VERSION` },
  { url: `https://api.github.com/repos/${repo}/contents/VERSION?ref=${encodeURIComponent(branch)}`, headers: { Accept: 'application/vnd.github.raw' } },
];
let remoteVersion = '';
let versionSource = '';
let versionRoute = '';
try {
  const got = await fetchAny(versionSources);
  remoteVersion = String(got.buf.toString('utf8')).trim().split(/\s+/)[0];
  versionSource = got.url || '';
  versionRoute = got.route ? got.route.label : '';
} catch (e) {
  finish({ status: 'error', exitCode: 1, repo, localVersion, message: `读取远程版本失败（可能是离线或仓库不可访问）：${e.message}` });
}
if (!/^\d+(?:\.\d+)*/.test(remoteVersion)) {
  finish({ status: 'error', exitCode: 1, repo, localVersion, remoteVersion, message: `远程 VERSION 内容无法识别：${remoteVersion || '(空)'}` });
}

const cmp = compareVersion(localVersion, remoteVersion);
const baseResult = { repo, branch, localVersion, remoteVersion, checkedAt: new Date().toISOString(), route: versionRoute || undefined };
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

// ---------- 执行更新 ----------
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-report-update-'));
let sourceDir = '';
let method = '';
let errMsg = '';

// 方式一：git clone（透传可用的代理）
try {
  const cloneDir = path.join(tmpBase, 'clone');
  const gitArgs = ['-c', `core.autocrlf=false`];
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (activeRoute && activeRoute.proxy) {
    gitArgs.push('-c', `http.proxy=${activeRoute.proxy}`, '-c', `https.proxy=${activeRoute.proxy}`);
    env.HTTPS_PROXY = activeRoute.proxy;
    env.HTTP_PROXY = activeRoute.proxy;
    env.https_proxy = activeRoute.proxy;
    env.http_proxy = activeRoute.proxy;
  }
  gitArgs.push('clone', '--depth', '1', '--branch', branch, '--single-branch', `https://github.com/${repo}.git`, cloneDir);
  const gitRes = await runCmd('git', gitArgs, { env });
  if (gitRes.ok && fs.existsSync(path.join(cloneDir, 'SKILL.md'))) {
    sourceDir = cloneDir;
    method = 'git-clone';
  } else {
    errMsg = gitRes.error || gitRes.stderr || 'git clone 失败';
  }
} catch (e) { errMsg = e.message; }

// 方式二：ZIP 包（codeload -> GitHub API tarball）
if (!sourceDir) {
  const zipCandidates = [
    `https://codeload.github.com/${repo}/zip/refs/heads/${branch}`,
    `https://api.github.com/repos/${repo}/tarball/${branch}`,
  ];
  for (const zipUrl of zipCandidates) {
    if (sourceDir) break;
    try {
      const got = await fetchUrl(zipUrl);
      const zipBuf = got.buf;
      const isZip = zipBuf.length > 4 && zipBuf[0] === 0x50 && zipBuf[1] === 0x4b; // "PK"
      const arcFile = path.join(tmpBase, isZip ? 'repo.zip' : 'repo.tar.gz');
      fs.writeFileSync(arcFile, zipBuf);
      const extractDir = path.join(tmpBase, 'extract');
      fs.rmSync(extractDir, { recursive: true, force: true });
      fs.mkdirSync(extractDir, { recursive: true });
      const tries = isZip
        ? [['tar', ['-xf', arcFile, '-C', extractDir]], ['unzip', ['-q', arcFile, '-d', extractDir]]]
        : [['tar', ['-xzf', arcFile, '-C', extractDir]]];
      if (!isZip && process.platform === 'win32') {
        tries.push(['powershell.exe', ['-NoProfile', '-Command', `tar -xzf '${arcFile.replace(/'/g, "''")}' -C '${extractDir.replace(/'/g, "''")}'`]]);
      }
      let extracted = false;
      for (const [cmd, args] of tries) {
        const r = await runCmd(cmd, args);
        if (r.ok) { extracted = true; break; }
      }
      if (!extracted && isZip && process.platform === 'win32') {
        const r = await runCmd('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${arcFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`]);
        extracted = r.ok;
      }
      if (extracted) {
        const root = findExtractedRoot(extractDir);
        if (fs.existsSync(path.join(root, 'SKILL.md'))) {
          sourceDir = root;
          method = isZip ? 'zip' : 'tarball';
        }
      }
      if (!sourceDir) errMsg += `；${zipUrl} 解压失败`;
    } catch (e) {
      errMsg += `；${zipUrl} 下载失败：${e.message}`;
    }
  }
}

if (!sourceDir) {
  try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch { /* ignore */ }
  finish({ ...baseResult, status: 'error', exitCode: 1, message: `下载新版本失败（不影响继续使用当前版本）：${errMsg.replace(/^；/, '')}` });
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
