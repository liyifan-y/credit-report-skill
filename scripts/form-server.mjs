import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, scanForForm, cleanPathInput, toPosix } from './scan-materials.mjs';
import { readLocalModels } from './local-models.mjs';
import { writeZip } from './zip-util.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(SKILL_DIR, 'public');
const TEMPLATES_DIR = path.join(SKILL_DIR, 'templates');
const DEFAULT_TEMPLATE = path.join(TEMPLATES_DIR, '模版.docx');
const DEMO_CONFIG_FILE = path.join(SKILL_DIR, 'config', 'demo.json');
const VERSION_FILE = path.join(SKILL_DIR, 'VERSION');
const SKILL_VERSION = (() => { try { return fs.readFileSync(VERSION_FILE, 'utf8').trim(); } catch { return '0.0.0'; } })();

const args = process.argv.slice(2);
function argValue(name, def = '') {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const WORKSPACE = path.resolve(argValue('--workspace', process.cwd()));
const BASE_PORT = Number(argValue('--port', process.env.CREDIT_FORM_PORT || '4173'));
const AUTO_OPEN = args.includes('--open');
const NO_EXIT = args.includes('--no-exit');
const EDIT_ARG = argValue('--edit', '');
const SESSION_DIR = path.join(WORKSPACE, '工作底稿', '.session');
const CURRENT_FILE = path.join(SESSION_DIR, 'current.json');
const LATEST_FILE = path.join(SESSION_DIR, 'latest.json');
const REV_LOG = path.join(SESSION_DIR, 'revision-log.jsonl');
const config = loadConfig();
const CHECKLIST_DIRS_FILE = path.join(SKILL_DIR, 'config', 'checklist-dirs.json');
const MODELS_CONFIG_FILE = path.join(SKILL_DIR, 'config', 'models.json');
const checklistDirs = JSON.parse(fs.readFileSync(CHECKLIST_DIRS_FILE, 'utf8'));
const CHECKLIST_SET = new Set(checklistDirs);
const DEMO_CONFIG = readJson(DEMO_CONFIG_FILE) || {};
const DEMO_MATERIAL_REL = DEMO_CONFIG.demoMaterialFolder || '演示素材/演示客户材料';
const PACK_ROOT_NAME = '公司授信业务材料清单';
const PACK_ZIP_FILENAME = '公司授信业务材料清单模板.zip';
const SESSION_ID = crypto.randomBytes(8).toString('hex');

fs.mkdirSync(SESSION_DIR, { recursive: true });

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
function appendJsonl(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(data) + '\n', 'utf8');
}
function nowLocal(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}
function compactDate(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`;
}
function compactTime(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}
function sanitizeName(name, fallback = '客户') {
  let s = String(name || '').trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').replace(/[. ]+$/g, '').replace(/\s+/g, '');
  s = s.replace(/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i, '_' + s);
  return (s || fallback).slice(0, 36);
}

function findLatestTaskFile() {
  const latest = readJson(LATEST_FILE);
  if (latest?.taskFile && fs.existsSync(latest.taskFile)) return latest.taskFile;
  const workRoot = path.join(WORKSPACE, '工作底稿');
  if (!fs.existsSync(workRoot)) return '';
  const cands = [];
  for (const ent of fs.readdirSync(workRoot, { withFileTypes: true })) {
    if (!ent.isDirectory() || ent.name === '.session') continue;
    const f = path.join(workRoot, ent.name, '任务包.json');
    if (fs.existsSync(f)) cands.push({ f, mtime: fs.statSync(f).mtimeMs });
  }
  cands.sort((a, b) => b.mtime - a.mtime);
  return cands[0]?.f || '';
}

let editTaskFile = '';
let prevTask = null;
if (EDIT_ARG && EDIT_ARG !== 'new') {
  editTaskFile = EDIT_ARG === 'latest' ? findLatestTaskFile() : path.resolve(EDIT_ARG);
  if (!fs.existsSync(editTaskFile)) {
    console.error(`[credit-report-form] 找不到待修改任务包：${editTaskFile || '(无历史任务)'}`);
    process.exit(1);
  }
  prevTask = readJson(editTaskFile);
  if (!prevTask) {
    console.error('[credit-report-form] 历史任务包 JSON 无法解析');
    process.exit(1);
  }
}

function buildInventory(scan) {
  return scan.files.map((f) => ({
    relPath: f.relPath,
    baseRelPath: f.baseRelPath || '',
    inBase: !!f.inBase,
    ext: f.ext,
    size: f.size,
  }));
}

function compactScan(scan, moduleScans, template, checklistCoverage) {
  return {
    root: scan.root,
    effectiveBase: scan.effectiveBase,
    baseRel: scan.baseRel,
    baseMatched: scan.baseMatched,
    totalFiles: scan.totalFiles,
    totalDirs: scan.totalDirs,
    extCounts: scan.extCounts,
    topGroups: scan.topGroups,
    truncated: scan.truncated,
    scannedAt: scan.scannedAt,
    moduleScans,
    template,
    checklistCoverage,
    inventory: buildInventory(scan),
  };
}

function normalizeExistingTask(task) {
  if (!task) return null;
  return {
    taskId: task.taskId,
    revision: task.revision || 1,
    runId: task.runId,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    business: task.business || {},
    paths: task.paths || {},
    modules: Array.isArray(task.modules) ? task.modules : [],
    materialScan: task.materialScan || null,
    confirmations: task.confirmations || {},
    models: task.models || null,
    taskFile: task.taskFile || editTaskFile,
    outputDir: task.paths?.outputDir || '',
    workDir: task.paths?.workDir || '',
  };
}

const REQUIRED_BUSINESS = [
  ['businessNature', '业务性质（新发生/借新还旧/展期/重组等）'],
  ['firstCooperation', '是否首次与我行合作'],
  ['companyName', '企业名称（全称）'],
  ['companyShortName', '企业简称'],
  ['loanType', '申请贷款类型'],
  ['amount', '申请金额'],
  ['currency', '币种'],
  ['termValue', '期限'],
  ['termUnit', '期限单位'],
  ['purpose', '资金用途'],
  ['rateMode', '利率执行方式'],
  ['rateDetail', '利率水平'],
  ['repaymentMethod', '还款方式'],
  ['guaranteeDetail', '担保安排说明'],
  ['projectApproved', '是否通过立项'],
  ['midLongTermApproved', '是否通过对公贷款中长期名单管理核准'],
];

function validateBusiness(b) {
  const errors = [];
  for (const [key, label] of REQUIRED_BUSINESS) {
    const v = b[key];
    if (v === undefined || v === null || String(v).trim() === '') errors.push(`请填写：${label}`);
  }
  const amount = Number(b.amount);
  if (!Number.isFinite(amount) || amount <= 0) errors.push('申请金额须为大于 0 的数字（单位：万元）');
  const term = Number(b.termValue);
  if (!Number.isFinite(term) || term <= 0) errors.push('期限须为大于 0 的数字');
  if (!Array.isArray(b.guaranteeTypes) || b.guaranteeTypes.length === 0) errors.push('请至少选择一种担保方式');
  return errors;
}

function buildMaterialListMd(task) {
  const { business, paths, materialScan, modules, confirmations } = task;
  const L = [];
  L.push('# 材料清单与扫描结果');
  L.push('');
  L.push(`- 任务编号：${task.taskId}`);
  L.push(`- 生成时间：${task.updatedAt}`);
  L.push(`- 客户材料根目录：\`${paths.materialRoot}\``);
  L.push(`- 材料清单识别基准目录：\`${materialScan.effectiveBase}\`${materialScan.baseMatched ? '' : '（未找到“1.借款人基础材料/2.担保、抵押材料/3.内部材料”，按原始根目录匹配）'}`);
  L.push(`- 报告模板：\`${paths.templatePath}\`${paths.templateSource === 'builtin' ? '（使用技能内置默认模板）' : ''}`);
  L.push(`- 文件总数：${materialScan.totalFiles}；文件夹总数：${materialScan.totalDirs}`);
  L.push(`- 标准清单目录覆盖：存在 ${materialScan.checklistCoverage.existing}/${materialScan.checklistCoverage.total}，其中有文件 ${materialScan.checklistCoverage.withFiles}，空目录 ${materialScan.checklistCoverage.empty}，未见 ${materialScan.checklistCoverage.missing}`);
  L.push('');
  L.push('> 说明：主要参考文件夹只是各板块的主要参考方向，不是唯一取数范围。各子智能体必须通盘查看本清单中的全部材料，可按需引用其他文件夹中的相关证据；不得引用本清单外的未提供材料或编造数据。');
  L.push('');
  L.push('## 一、分板块主要参考文件夹状态与确认');
  for (const unit of modules) {
    L.push('');
    L.push(`### ${unit.cardTitle}（${unit.agent}）— ${unit.enabled ? '启用' : '不启用'}`);
    L.push(`- 适用性：${unit.applicable ? '适用' : '不适用'}；材料缺口确认：${confirmLabel(unit.confirm)}`);
    if (!unit.folders?.length) {
      L.push('- 主要参考：综合引用任务包及前序章节（无固定主要文件夹）');
    } else {
      for (const f of unit.folders) {
        L.push(`- ${statusLabel(f.status)} \`${f.path}\`${f.exists ? `（${f.fileCount} 个文件）` : ''}${f.inChecklist ? '' : '（不在标准清单目录中）'}`);
      }
    }
  }
  L.push('');
  L.push('## 二、全部材料盘点（按顶层文件夹）');
  if (!materialScan.topGroups.length) L.push('（未发现文件）');
  for (const g of materialScan.topGroups) {
    L.push('');
    L.push(`### ${g.name}（${g.fileCount} 个文件）`);
    for (const f of g.files) L.push(`- \`${f.relPath}\`（${formatSize(f.size)}）`);
  }
  const unmatched = materialScan.inventory.filter((f) => f.inBase === false);
  if (unmatched.length && materialScan.baseMatched) {
    L.push('');
    L.push('### 材料根目录下、基准目录之外的文件');
    for (const f of unmatched) L.push(`- \`${f.relPath}\`（${formatSize(f.size)}）`);
  }
  L.push('');
  return L.join('\n');
}

function formatSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}
function statusLabel(s) {
  return s === 'ok' ? '有材料' : s === 'empty' ? '文件夹为空' : '文件夹缺失';
}
function confirmLabel(c) {
  return ({
    missing_continue: '已确认材料缺失，按现有材料撰写并标注【待补充】',
    not_applicable: '已确认该参考方向不适用，不视为材料缺口',
    supplement_later: '材料待补充，本板块暂不撰写，成稿保留【待补充】',
  })[c] || '无缺口 / 未确认';
}

function buildRequirementsMd(task) {
  const L = [];
  L.push('# 分板块撰写要求（本次任务最终有效版本）');
  L.push('');
  L.push(`- 任务编号：${task.taskId}；修订版本：v${task.revision}；更新时间：${task.updatedAt}`);
  L.push('- 以下“本次撰写要求”由客户经理在交互页面确认。若与默认规则不同，以本文件为准；但任何修改都不得突破“只依据客户材料、不得编造、缺口留空并标注、格式与编号规范”的硬性规则。');
  L.push('- 各板块编号、标题和顺序须遵循本文件与模板；未启用的板块由成稿脚本保留章节标题并标注不适用/待补充。');
  L.push('');
  for (const u of task.modules) {
    L.push(`## ${u.cardTitle}`);
    L.push(`- 模块ID：${u.id}；负责智能体：${u.agent}；草稿输出：\`${u.draftRelPath}\``);
    L.push(`- 状态：${u.enabled ? '启用' : '不启用'}；适用性：${u.applicable ? '适用' : '不适用'}；材料确认：${confirmLabel(u.confirm)}`);
    L.push(`- 主要参考文件夹：${(u.folders || []).map((f) => `\`${f.path}\`（${statusLabel(f.status)}）`).join('；') || '无固定文件夹，综合引用'}`);
    L.push('');
    L.push('### 本次撰写要求');
    L.push(u.requirement || '（空）');
    L.push('');
  }
  return L.join('\n');
}

function inferApplicable(unit, business) {
  switch (unit.when) {
    case 'mortgage': return (business.guaranteeTypes || []).includes('抵押');
    case 'guarantee': return (business.guaranteeTypes || []).includes('保证');
    case 'project': return ['房地产开发贷款', '其他类项目贷款'].includes(business.loanType);
    default: return true;
  }
}

function moduleKeyChange(a, b) {
  return JSON.stringify(a) !== JSON.stringify(b);
}

/* ---------------- 演示材料 / 文件夹浏览 / 系统选择框 ---------------- */
function makeDemoMaterials() {
  const root = path.join(WORKSPACE, ...DEMO_MATERIAL_REL.split('/'));
  fs.mkdirSync(root, { recursive: true });
  let dirsCreated = 0;
  for (const rel of sortedChecklistDirs()) {
    const full = path.join(root, ...rel.split('/'));
    if (!fs.existsSync(full)) { fs.mkdirSync(full, { recursive: true }); dirsCreated++; }
  }
  let created = 0;
  let updated = 0;
  for (const f of (Array.isArray(DEMO_CONFIG.demoFiles) ? DEMO_CONFIG.demoFiles : [])) {
    const dest = path.join(root, ...String(f.path || '').split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const existed = fs.existsSync(dest);
    fs.writeFileSync(dest, String(f.content || ''), 'utf8');
    if (existed) updated++; else created++;
  }
  fs.writeFileSync(path.join(root, '_演示文件说明.txt'), '本目录由 credit-report 技能“一键准备演示材料”生成，全部内容为虚构演示数据，仅用于功能演示与教学，不得作为真实客户材料使用。\n', 'utf8');
  return { root, dirsCreated, filesCreated: created, filesUpdated: updated, totalFiles: created + updated };
}

const FS_SKIP_NAMES = new Set(['node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information', 'Config.Msi']);

function listFsRoots() {
  const quick = [];
  const seen = new Set();
  const add = (label, p) => {
    if (!p) return;
    try {
      if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) return;
      const resolved = path.resolve(p);
      if (seen.has(resolved)) return;
      seen.add(resolved);
      quick.push({ label, path: resolved });
    } catch { /* ignore */ }
  };
  const home = os.homedir();
  add('主目录', home);
  add('桌面', path.join(home, 'Desktop'));
  add('文档', path.join(home, 'Documents'));
  add('工作区', WORKSPACE);
  const roots = [];
  if (process.platform === 'win32') {
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZAB') {
      const d = `${letter}:\\`;
      try { if (fs.existsSync(d)) roots.push({ label: `${letter}: 盘`, path: d }); } catch { /* ignore */ }
    }
  } else {
    roots.push({ label: '根目录 /', path: '/' });
    add('主目录', home);
    add('桌面', path.join(home, 'Desktop'));
    add('工作区', WORKSPACE);
  }
  return { quick, roots };
}

function browseFs(dirInput, mode) {
  const { quick, roots } = listFsRoots();
  const home = os.homedir();
  let dir = cleanPathInput(dirInput);
  if (!dir) return { ok: true, dir: '', parent: '', entries: [], quick, roots, home, workspace: WORKSPACE };
  dir = path.resolve(dir);
  let st;
  try { st = fs.statSync(dir); } catch { return { ok: false, dir: '', errors: [`文件夹不存在：${dir}`], quick, roots, home, workspace: WORKSPACE }; }
  if (!st.isDirectory()) return { ok: false, dir: '', errors: [`路径不是文件夹：${dir}`], quick, roots, home, workspace: WORKSPACE };
  let raw = [];
  try { raw = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return { ok: false, dir: '', errors: [`无法读取文件夹：${e.message}`], quick, roots, home, workspace: WORKSPACE }; }
  const entries = [];
  for (const ent of raw) {
    if (ent.name.startsWith('.') || FS_SKIP_NAMES.has(ent.name)) continue;
    let isDir = ent.isDirectory();
    if (ent.isSymbolicLink()) { try { isDir = fs.statSync(path.join(dir, ent.name)).isDirectory(); } catch { continue; } }
    const abs = path.join(dir, ent.name);
    if (isDir) entries.push({ name: ent.name, path: abs, isDir: true });
    else if (mode === 'file' && /\.docx$/i.test(ent.name)) {
      let size = 0; try { size = fs.statSync(abs).size; } catch { /* ignore */ }
      entries.push({ name: ent.name, path: abs, isDir: false, size });
    }
  }
  entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, 'zh-Hans-CN') : (a.isDir ? -1 : 1)));
  const truncated = entries.length > 3000;
  const parent = path.dirname(dir);
  return { ok: true, dir, parent: parent === dir ? '' : parent, entries: truncated ? entries.slice(0, 3000) : entries, truncated, quick, roots, home, workspace: WORKSPACE };
}

function psFolderScript() {
  return [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$d.Description = "选择文件夹"',
    '$d.ShowNewFolderButton = $true',
    'if ($env:CR_INITIAL_DIR -and (Test-Path -LiteralPath $env:CR_INITIAL_DIR -PathType Container)) { $d.SelectedPath = $env:CR_INITIAL_DIR }',
    '$o = New-Object System.Windows.Forms.Form',
    '$o.TopMost = $true; $o.ShowInTaskbar = $false; $o.WindowState = "Minimized"; $o.StartPosition = "Manual"; $o.Location = New-Object System.Drawing.Point(-2000,-2000)',
    '$r = $d.ShowDialog($o)',
    'if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }',
    '$o.Dispose()',
  ].join('; ');
}
function psFileScript() {
  return [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$d = New-Object System.Windows.Forms.OpenFileDialog',
    '$d.Title = "选择调查报告模板（.docx）"',
    '$d.Filter = "Word 文档 (*.docx)|*.docx"',
    '$d.CheckFileExists = $true',
    '$d.Multiselect = $false',
    'if ($env:CR_INITIAL_DIR -and (Test-Path -LiteralPath $env:CR_INITIAL_DIR -PathType Container)) { $d.InitialDirectory = $env:CR_INITIAL_DIR }',
    '$o = New-Object System.Windows.Forms.Form',
    '$o.TopMost = $true; $o.ShowInTaskbar = $false; $o.WindowState = "Minimized"; $o.StartPosition = "Manual"; $o.Location = New-Object System.Drawing.Point(-2000,-2000)',
    '$r = $d.ShowDialog($o)',
    'if ($r -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.FileName) }',
    '$o.Dispose()',
  ].join('; ');
}

function pickNative(kind, initialDir) {
  return new Promise((resolve) => {
    const opts = { timeout: 180000, windowsHide: true, env: { ...process.env, CR_INITIAL_DIR: initialDir || '' }, maxBuffer: 1024 * 1024 };
    const done = (err, stdout, stderr) => {
      if (err) {
        if (err.killed) return resolve({ ok: false, fallback: true, error: '系统选择框超时或当前环境不支持弹窗' });
        if (process.platform === 'linux' && err.code === 1) return resolve({ ok: false, cancelled: true });
        if (process.platform === 'darwin' && /-128/.test(String(stderr || err.message))) return resolve({ ok: false, cancelled: true });
        return resolve({ ok: false, fallback: true, error: String(stderr || err.message || '系统选择框不可用').trim().slice(0, 300) });
      }
      const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
      const p = (lines[lines.length - 1] || '').trim().replace(/^"|"$/g, '');
      if (!p) return resolve({ ok: false, cancelled: true });
      resolve({ ok: true, path: p });
    };
    try {
      if (process.platform === 'win32') {
        execFile('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', kind === 'dir' ? psFolderScript() : psFileScript()], opts, done);
      } else if (process.platform === 'darwin') {
        const prompt = kind === 'dir' ? '选择文件夹' : '选择调查报告模板（.docx）';
        const script = kind === 'dir'
          ? `POSIX path of (choose folder with prompt "${prompt}")`
          : `POSIX path of (choose file with prompt "${prompt}")`;
        execFile('osascript', ['-e', script], opts, done);
      } else {
        const args = kind === 'dir'
          ? ['--file-selection', '--directory', '--title=选择文件夹']
          : ['--file-selection', '--title=选择调查报告模板', '--file-filter=Word 文档 (*.docx) | *.docx'];
        if (initialDir) args.push(`--filename=${initialDir.replace(/\/?$/, '/')}`);
        execFile('zenity', args, opts, done);
      }
    } catch (e) {
      resolve({ ok: false, fallback: true, error: e.message });
    }
  });
}

/* ---------------- 模型分配 ---------------- */
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/@+-]{0,79}$/;
function isValidModelId(v, ids) {
  const s = String(v ?? '').trim();
  if (!s) return false;
  if (ids && ids.has(s)) return true;
  // 允许手动输入的自定义模型 ID（不在 config/models.json 列表中也可写入任务包）
  return MODEL_ID_RE.test(s);
}
function normalizeModelOverride(v, ids) {
  const s = String(v ?? '').trim();
  if (!s || s === 'default' || s === 'inherit') return s === 'inherit' ? 'inherit' : '';
  return isValidModelId(s, ids) ? s : '';
}
function normalizeModelsInput(input, local) {
  const ids = new Set((local?.models || []).map((m) => m.id));
  const src = input && typeof input === 'object' ? input : {};
  const pickFollow = (v) => {
    const s = String(v ?? '').trim();
    if (!s || s === 'inherit' || s === 'default') return 'inherit';
    return isValidModelId(s, ids) ? s : 'inherit';
  };
  const srcAgents = src.agents && typeof src.agents === 'object' ? src.agents : {};
  const agents = {};
  for (const unit of config.units) agents[unit.id] = normalizeModelOverride(srcAgents[unit.id], ids);
  return {
    orchestrator: pickFollow(src.orchestrator),
    defaultSubagent: pickFollow(src.defaultSubagent),
    agents,
  };
}
function readModelDefaults(local) {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(MODELS_CONFIG_FILE, 'utf8')); } catch { raw = null; }
  return normalizeModelsInput(raw || {}, local);
}
function modelLabel(value, local) {
  const v = String(value ?? '').trim();
  if (v === '') return '跟随默认子智能体模型';
  if (v === 'inherit') return '跟随总控（当前对话模型）';
  const m = (local?.models || []).find((x) => x.id === v);
  return m && m.name && m.name !== v ? `${v}（${m.name}）` : v;
}
function resolveEffectiveModel(unitId, models) {
  const v = String(models?.agents?.[unitId] ?? '').trim();
  return v || models?.defaultSubagent || 'inherit';
}
function buildModelsMd(task, local) {
  const md = task.models || {};
  const L = [];
  L.push('# 模型分配（本次任务有效版本）');
  L.push('');
  L.push(`- 任务编号：${task.taskId}；修订版本：v${task.revision}；更新时间：${task.updatedAt}`);
  L.push(`- 本机可用模型：${(local?.models || []).map((m) => m.id).join('、') || '未读取到（仅支持 inherit）'}`);
  L.push(`- 提交时当前对话模型：${local?.currentModel || '未知'}`);
  L.push('');
  L.push('## 总控模型（记录值）');
  L.push(`- \`models.orchestrator\` = \`${md.orchestrator || 'inherit'}\`${!md.orchestrator || md.orchestrator === 'inherit' ? '（跟随当前对话模型）' : ''}`);
  L.push('- 说明：总控智能体运行在当前对话中，技能无法切换对话模型；实际模型以对话底部模型选择器为准，此处仅作记录与核对提示。');
  L.push('');
  L.push('## 子智能体模型');
  L.push(`- 默认子智能体模型 \`models.defaultSubagent\` = \`${md.defaultSubagent || 'inherit'}\`（${modelLabel(md.defaultSubagent || 'inherit', local)}）`);
  L.push('- 解析规则：`agents[模块ID]` 非空时优先（`inherit` = 跟随总控，或本机模型 ID）；为空字符串时使用 `defaultSubagent`；再缺省为 `inherit`。');
  L.push('');
  L.push('| 模块 | 负责智能体 | 配置值 | 实际传给 Agent 的 model |');
  L.push('|---|---|---|---|');
  for (const u of task.modules) {
    const v = String(md.agents?.[u.id] ?? '').trim();
    L.push(`| ${u.id} ${u.cardTitle} | ${u.agent} | ${v === '' ? '（空，使用默认）' : v} | ${resolveEffectiveModel(u.id, md)} |`);
  }
  L.push('');
  return L.join('\n');
}

/* ---------------- 空白材料文件夹包 ---------------- */
function sortedChecklistDirs() {
  return [...checklistDirs].sort((a, b) => {
    const da = a.split('/').length;
    const db = b.split('/').length;
    return da - db || a.localeCompare(b, 'zh-CN');
  });
}
function checklistRoots() {
  return [...new Set(checklistDirs.map((d) => d.split('/')[0]))];
}
function buildChecklistZip() {
  const entries = [{ name: `${PACK_ROOT_NAME}/`, data: Buffer.alloc(0), dir: true }];
  for (const rel of sortedChecklistDirs()) {
    entries.push({ name: `${PACK_ROOT_NAME}/${rel}/`, data: Buffer.alloc(0), dir: true });
  }
  return writeZip(entries, new Date());
}
function makeChecklistFolders(destDirInput) {
  const destDir = cleanPathInput(destDirInput);
  if (!destDir) {
    return { status: 400, data: { ok: false, errors: ['请填写要创建材料文件夹包的本机目标目录，例如：D:\\客户材料\\××公司授信材料'] } };
  }
  const resolved = path.resolve(destDir);
  if (resolved === path.parse(resolved).root) {
    return { status: 400, data: { ok: false, errors: ['不能在磁盘根目录直接创建，请指定一个具体的文件夹路径'] } };
  }
  try {
    if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory()) {
      return { status: 400, data: { ok: false, errors: [`目标路径已存在且不是文件夹：${resolved}`] } };
    }
    fs.mkdirSync(resolved, { recursive: true });
    let created = 0;
    let existing = 0;
    for (const rel of sortedChecklistDirs()) {
      const full = path.join(resolved, ...rel.split('/'));
      if (fs.existsSync(full)) { existing++; continue; }
      fs.mkdirSync(full, { recursive: true });
      created++;
    }
    return {
      status: 200,
      data: {
        ok: true,
        destDir: resolved,
        total: checklistDirs.length,
        created,
        existing,
        roots: checklistRoots(),
        message: `已在 ${resolved} 创建/核对 ${checklistDirs.length} 个标准文件夹（新建 ${created} 个，已存在 ${existing} 个）`,
      },
    };
  } catch (e) {
    return { status: 500, data: { ok: false, errors: [`创建文件夹失败：${e.message}`] } };
  }
}

function handleSubmit(body) {
  const errors = [];
  const localModels = readLocalModels({ workspace: WORKSPACE });
  const models = normalizeModelsInput(body.models, localModels);
  const business = body.business || {};
  errors.push(...validateBusiness(business));
  const materialRoot = cleanPathInput(body.paths?.materialRoot);
  const templatePath = cleanPathInput(body.paths?.templatePath);
  if (!materialRoot) errors.push('请填写或选择客户材料文件夹');
  if (templatePath && !/\.docx$/i.test(templatePath)) errors.push('调查报告模板须为 .docx 文件（不选择模板时自动使用技能内置模板）');
  if (errors.length) return { status: 400, data: { ok: false, errors } };

  let scanResult;
  try {
    scanResult = scanForForm({ materialRoot, templatePath, fallbackTemplatePath: DEFAULT_TEMPLATE, config });
  } catch (e) {
    return { status: 400, data: { ok: false, errors: [e.message] } };
  }
  if (!scanResult.template) {
    return { status: 400, data: { ok: false, errors: ['未选择调查报告模板，且技能内置模板 templates/模版.docx 不存在；请选择 .docx 模板或恢复内置模板文件'] } };
  }
  if (!scanResult.template?.ok) return { status: 400, data: { ok: false, errors: [scanResult.template?.error || '调查报告模板无效'] } };
  const scan = scanResult.scan;
  if (!scan.totalFiles) return { status: 400, data: { ok: false, errors: ['客户材料文件夹中没有可识别的文件，无法开展撰写。请放入材料后重新扫描。'] } };

  const inputModules = body.modules || {};
  const modules = [];
  const confirmations = {};
  for (const unit of config.units) {
    const inp = inputModules[unit.id] || {};
    const autoApplicable = inferApplicable(unit, business);
    const applicable = inp.applicable === undefined ? autoApplicable : !!inp.applicable;
    let enabled = inp.enabled === undefined ? applicable || ['always'].includes(unit.when) : !!inp.enabled;
    const ms = scanResult.moduleScans[unit.id];
    const requirement = String(inp.requirement ?? unit.defaultRequirement).trim();
    let confirm = inp.confirm || '';
    const allowed = ['missing_continue', 'not_applicable', 'supplement_later'];
    if (!allowed.includes(confirm)) confirm = '';
    if (enabled && ms.warnings.length) {
      if (!confirm) {
        errors.push(`「${unit.cardTitle}」存在缺失或为空的主要参考文件夹，请先在“材料与模板”步骤确认是材料缺失、不适用还是暂缓撰写。`);
      } else {
        confirmations[unit.id] = confirm;
        if (confirm === 'supplement_later') enabled = false;
      }
    }
    if (enabled && !requirement) errors.push(`「${unit.cardTitle}」的撰写要求不能为空`);
    modules.push({
      id: unit.id,
      sectionNo: unit.sectionNo,
      sectionTitle: unit.sectionTitle,
      unitTitle: unit.unitTitle,
      cardTitle: unit.cardTitle,
      agent: unit.agent,
      draftFile: unit.draftFile,
      draftRelPath: unit.draftFile,
      when: unit.when,
      whenText: unit.whenText,
      applicable,
      autoApplicable,
      enabled,
      confirm,
      requirement,
      requirementEdited: !!inp.requirementEdited,
      defaultRequirement: unit.defaultRequirement,
      primaryFolders: unit.primaryFolders || [],
      relatedFolders: unit.relatedFolders || [],
      folders: ms.folders,
      folderWarnings: ms.warnings,
    });
  }
  if (errors.length) return { status: 400, data: { ok: false, errors: [...new Set(errors)] } };

  const t = new Date();
  const shortName = sanitizeName(business.companyShortName, '客户');
  const isEdit = !!(body.mode === 'edit' && prevTask && editTaskFile);
  const prev = isEdit ? prevTask : null;
  let runId, taskId, createdAt, revision, outRoot, workRoot, outputDir, workDir, changedScope;
  if (isEdit) {
    runId = prev.runId;
    taskId = prev.taskId;
    createdAt = prev.createdAt;
    revision = (prev.revision || 1) + 1;
    outRoot = prev.paths.outRoot || path.join(WORKSPACE, '输出结果');
    workRoot = prev.paths.workRoot || path.join(WORKSPACE, '工作底稿');
    outputDir = prev.paths.outputDir || path.join(outRoot, runId);
    workDir = prev.paths.workDir || path.join(workRoot, runId);
  } else {
    const datePart = compactDate(t);
    let baseRun = `${shortName}-${datePart}`;
    outRoot = path.join(WORKSPACE, '输出结果');
    workRoot = path.join(WORKSPACE, '工作底稿');
    runId = baseRun;
    let n = 2;
    while (fs.existsSync(path.join(outRoot, runId)) || fs.existsSync(path.join(workRoot, runId))) runId = `${baseRun}-${n++}`;
    outputDir = path.join(outRoot, runId);
    workDir = path.join(workRoot, runId);
    taskId = `CR-${datePart}-${compactTime(t)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    createdAt = nowLocal(t);
    revision = 1;
    changedScope = ['ALL'];
  }
  const draftDir = path.join(workDir, '草稿');
  const qcDir = path.join(workDir, '质检');
  const calcDir = path.join(workDir, '测算');
  const templateDir = path.join(workDir, '模板');
  for (const d of [outRoot, workRoot, outputDir, workDir, draftDir, qcDir, calcDir, templateDir, path.join(workDir, '证据')]) fs.mkdirSync(d, { recursive: true });

  const templateCopy = path.join(templateDir, '模板.docx');
  try {
    if (!isEdit || !prev?.paths?.templateCopy || prev.paths.templatePath !== scanResult.template.path || !fs.existsSync(templateCopy)) {
      fs.copyFileSync(scanResult.template.path, templateCopy);
    }
  } catch (e) {
    return { status: 500, data: { ok: false, errors: [`复制模板失败：${e.message}`] } };
  }
  for (const fn of ['项目现金流覆盖测算.xlsx', '流动资金贷款额度测算表.xls', '流动资金贷款现金流覆盖测算.xlsx']) {
    const src = path.join(TEMPLATES_DIR, fn);
    const dst = path.join(calcDir, fn);
    if (fs.existsSync(src) && !fs.existsSync(dst)) {
      try { fs.copyFileSync(src, dst); } catch { /* 非阻断 */ }
    }
  }
  if (isEdit && prev) {
    try { fs.copyFileSync(editTaskFile, path.join(workDir, `任务包.rev${prev.revision || 1}.json`)); } catch { /* ignore */ }
    if (JSON.stringify(prev.business) !== JSON.stringify(business) || prev.paths?.materialRoot !== scan.root || prev.paths?.templatePath !== scanResult.template.path || body.forceAll) {
      changedScope = ['ALL'];
    } else {
      const changed = [];
      for (const m of modules) {
        const old = (prev.modules || []).find((x) => x.id === m.id);
        if (!old || ['enabled', 'applicable', 'confirm'].some((k) => old[k] !== m[k]) || old.requirement !== m.requirement) changed.push(m.id);
      }
      changedScope = changed.length ? changed : ['NONE'];
    }
  }

  const moduleScans = Object.fromEntries(modules.map((m) => [m.id, { folders: m.folders, warnings: m.folderWarnings, ok: m.folderWarnings.length === 0 }]));
  const materialScan = compactScan(scan, moduleScans, scanResult.template, scanResult.checklistCoverage);
  const taskFile = path.join(workDir, '任务包.json');
  const task = {
    schemaVersion: 1,
    taskId,
    runId,
    revision,
    mode: isEdit ? 'edit' : 'new',
    createdAt,
    updatedAt: nowLocal(t),
    submittedAt: t.toISOString(),
    changedScope,
    workspace: WORKSPACE,
    skillDir: SKILL_DIR,
    formUrl: '',
    business: {
      ...business,
      amount: Number(business.amount),
      termValue: Number(business.termValue),
      amountUnit: '万元',
      guaranteeTypes: [...business.guaranteeTypes],
    },
    paths: {
      materialRoot: scan.root,
      effectiveMaterialBase: scan.effectiveBase,
      materialBaseRel: scan.baseRel,
      templatePath: scanResult.template.path,
      templateSource: scanResult.template.builtin ? 'builtin' : 'custom',
      templateCopy,
      outRoot,
      workRoot,
      runId,
      outputDir,
      workDir,
      draftDir,
      qcDir,
      calcDir,
      evidenceDir: path.join(workDir, '证据'),
      taskFile,
      finalDocx: path.join(outputDir, `${shortName}-对公授信调查报告.docx`),
      finalMd: path.join(outputDir, `${shortName}-对公授信调查报告.md`),
    },
    modules,
    confirmations,
    models: { ...models, currentConversationModel: localModels.currentModel || '', availableModels: (localModels.models || []).map((m) => m.id), assignedAt: nowLocal(t) },
    www: { materialRoot: scan.root },
    materialScan,
  };
  task.formUrl = currentFormUrl;

  // write docs
  fs.writeFileSync(path.join(workDir, '材料清单.md'), buildMaterialListMd(task), 'utf8');
  fs.writeFileSync(path.join(workDir, '模块撰写要求.md'), buildRequirementsMd(task), 'utf8');
  fs.writeFileSync(path.join(workDir, '模型分配.md'), buildModelsMd(task, localModels), 'utf8');
  writeJson(taskFile, task);
  if (!fs.existsSync(path.join(workDir, '状态.json'))) {
    writeJson(path.join(workDir, '状态.json'), { taskId, runId, stage: 'task_submitted', revision, updatedAt: nowLocal(t), message: '交互页面已提交，等待总控智能体调度' });
  }
  writeJson(LATEST_FILE, { taskFile, runId, taskId, revision, updatedAt: task.updatedAt });
  appendJsonl(REV_LOG, { at: nowLocal(t), taskId, runId, revision, mode: task.mode, changedScope, businessNature: business.businessNature, loanType: business.loanType });
  return { status: 200, data: {
    ok: true,
    runId,
    taskId,
    revision,
    changedScope,
    taskFile,
    outputDir,
    workDir,
    draftDir,
    finalDocx: task.paths.finalDocx,
    finalMd: task.paths.finalMd,
    models: {
      orchestrator: task.models.orchestrator,
      defaultSubagent: task.models.defaultSubagent,
      currentConversationModel: task.models.currentConversationModel,
      customCount: Object.values(task.models.agents || {}).filter((v) => v && v !== 'inherit').length,
    },
    message: revision > 1 ? '修改已保存，总控智能体将按变更范围处理' : '任务已创建，总控智能体即将开始撰写',
  } };
}

let currentFormUrl = '';

function send(res, status, data, type = 'application/json; charset=utf-8') {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 4 * 1024 * 1024) { reject(new Error('请求体过大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new Error('请求 JSON 格式错误')); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, fs.readFileSync(path.join(PUBLIC_DIR, 'index.html')), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && (url.pathname === '/app.css' || url.pathname === '/app.js')) {
      const f = path.join(PUBLIC_DIR, url.pathname.slice(1));
      const type = url.pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8';
      return send(res, 200, fs.readFileSync(f), type);
    }
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return send(res, 200, { ok: true, sessionId: SESSION_ID, version: SKILL_VERSION, mode: prevTask ? 'edit' : 'new' });
    }
    if (req.method === 'GET' && url.pathname === '/api/config') {
      const localModels = readLocalModels();
      return send(res, 200, {
        ok: true,
        version: SKILL_VERSION,
        workspace: WORKSPACE,
        skillDir: SKILL_DIR,
        mode: prevTask ? 'edit' : 'new',
        editTask: normalizeExistingTask(prevTask),
        config: { version: config.version, name: config.name, sections: config.sections, units: config.units },
        checklist: { total: checklistDirs.length, roots: checklistRoots(), dirs: checklistDirs },
        modelDefaults: readModelDefaults(localModels),
        localModels: { ok: localModels.ok, currentModel: localModels.currentModel, count: localModels.models.length, note: localModels.note },
        defaults: {
          materialRoot: '',
          templatePath: '',
          templateLabel: '技能内置默认模板（templates/模版.docx）',
        },
        demo: {
          note: DEMO_CONFIG.note || '',
          business: DEMO_CONFIG.business || null,
          moduleExamples: DEMO_CONFIG.moduleExamples || {},
          materialFolder: DEMO_MATERIAL_REL,
        },
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/models') {
      const localModels = readLocalModels();
      return send(res, 200, { ok: true, ...localModels, modelDefaults: readModelDefaults(localModels) });
    }
    if (req.method === 'GET' && url.pathname === '/api/fs/list') {
      const out = browseFs(url.searchParams.get('dir') || '', url.searchParams.get('mode') === 'file' ? 'file' : 'dir');
      return send(res, out.ok ? 200 : 400, out);
    }
    if (req.method === 'POST' && url.pathname === '/api/pick-folder') {
      const body = await readBody(req);
      return send(res, 200, await pickNative('dir', cleanPathInput(body.initialDir)));
    }
    if (req.method === 'POST' && url.pathname === '/api/pick-file') {
      const body = await readBody(req);
      return send(res, 200, await pickNative('file', cleanPathInput(body.initialDir)));
    }
    if (req.method === 'POST' && url.pathname === '/api/demo/materials') {
      try {
        const out = makeDemoMaterials();
        return send(res, 200, { ok: true, ...out, note: '已生成演示客户材料（全部为虚构示例，仅用于功能演示与教学）' });
      } catch (e) {
        return send(res, 500, { ok: false, errors: [`生成演示材料失败：${e.message}`] });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/checklist-package.zip') {
      let zip;
      try { zip = buildChecklistZip(); } catch (e) { return send(res, 500, { ok: false, errors: [`生成文件夹包失败：${e.message}`] }); }
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': zip.length,
        'Content-Disposition': `attachment; filename="credit-report-material-folders.zip"; filename*=UTF-8''${encodeURIComponent(PACK_ZIP_FILENAME)}`,
        'Cache-Control': 'no-store',
      });
      return res.end(zip);
    }
    if (req.method === 'POST' && url.pathname === '/api/make-folders') {
      const body = await readBody(req);
      const out = makeChecklistFolders(body.destDir);
      return send(res, out.status, out.data);
    }
    if (req.method === 'POST' && url.pathname === '/api/prepare') {
      const body = await readBody(req);
      const materialRoot = cleanPathInput(body.materialRoot);
      const templatePath = cleanPathInput(body.templatePath);
      if (!materialRoot) return send(res, 400, { ok: false, errors: ['请先选择客户材料文件夹'] });
      let r;
      try { r = scanForForm({ materialRoot, templatePath, fallbackTemplatePath: DEFAULT_TEMPLATE, config }); }
      catch (e) { return send(res, 400, { ok: false, errors: [e.message] }); }
      return send(res, 200, { ok: true, scan: compactScan(r.scan, r.moduleScans, r.template, r.checklistCoverage) });
    }
    if (req.method === 'POST' && url.pathname === '/api/submit') {
      const body = await readBody(req);
      const out = handleSubmit(body);
      if (out.data?.ok) {
        const prevSession = readJson(CURRENT_FILE) || {};
        writeJson(CURRENT_FILE, {
          status: 'submitted', sessionId: SESSION_ID, runId: out.data.runId, taskId: out.data.taskId,
          taskFile: out.data.taskFile, revision: out.data.revision, changedScope: out.data.changedScope,
          mode: modeLabel(), createdAt: prevSession.createdAt || new Date().toISOString(),
          submittedAt: new Date().toISOString(), formUrl: currentFormUrl,
          pid: process.pid, version: SKILL_VERSION,
        });
        if (!NO_EXIT) setTimeout(() => { try { server.close(); } catch {} setTimeout(() => process.exit(0), 300); }, 1200);
      }
      return send(res, out.status, out.data);
    }
    if (req.method === 'GET' && url.pathname === '/api/latest') {
      const latest = readJson(LATEST_FILE);
      return send(res, 200, { ok: !!latest, latest });
    }
    return send(res, 404, { ok: false, error: 'Not found' });
  } catch (e) {
    return send(res, 500, { ok: false, errors: [e.message || '服务内部错误'] });
  }
});
function modeLabel() { return prevTask ? 'edit' : 'new'; }

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      const p = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', () => {
        try { const p2 = spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }); p2.on('error', () => {}); p2.unref(); } catch { /* ignore */ }
      });
      p.unref();
    } else if (process.platform === 'darwin') {
      const p = spawn('open', [url], { detached: true, stdio: 'ignore' }); p.on('error', () => {}); p.unref();
    } else {
      const p = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }); p.on('error', () => {}); p.unref();
    }
  } catch { /* 浏览器无法自动打开时，URL 已输出，请用户手动访问 */ }
}

let port = BASE_PORT;
let attempts = 0;
function listen() {
  server.once('error', (e) => {
    if (e.code === 'EADDRINUSE' && attempts < 20) { attempts++; port++; server.listen(port, '127.0.0.1'); }
    else { console.error('[credit-report-form] 启动失败：' + e.message); process.exit(1); }
  });
  server.listen(port, '127.0.0.1', () => {
    currentFormUrl = `http://127.0.0.1:${port}/`;
    writeJson(CURRENT_FILE, {
      status: 'waiting', sessionId: SESSION_ID, mode: modeLabel(), createdAt: new Date().toISOString(),
      formUrl: currentFormUrl, existingTaskFile: prevTask ? editTaskFile : '', revision: prevTask?.revision || 0,
      pid: process.pid, port, version: SKILL_VERSION, skillVersion: SKILL_VERSION,
    });
    console.log(`FORM_URL=${currentFormUrl}`);
    console.log(`FORM_MODE=${modeLabel()}`);
    console.log(`FORM_SESSION=${SESSION_ID}`);
    console.log(`FORM_VERSION=${SKILL_VERSION}`);
    console.log('[credit-report-form] 交互页面已启动，等待客户经理填写并提交。若浏览器未自动打开，请手动访问上方 FORM_URL。');
    if (AUTO_OPEN) setTimeout(() => openBrowser(currentFormUrl), 350);
  });
}
listen();
