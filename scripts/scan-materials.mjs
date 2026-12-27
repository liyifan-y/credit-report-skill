import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(__dirname, '..');

export function loadConfig() {
  return JSON.parse(fs.readFileSync(path.join(SKILL_DIR, 'config', 'modules.json'), 'utf8'));
}

export function loadChecklistDirs() {
  return JSON.parse(fs.readFileSync(path.join(SKILL_DIR, 'config', 'checklist-dirs.json'), 'utf8'));
}

export function cleanPathInput(p) {
  let s = String(p ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1).trim();
  return s;
}

export function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function isIgnoredName(name) {
  return /^~\$/.test(name) || name === '.DS_Store' || name === 'Thumbs.db' || name === 'desktop.ini' || name === '.git';
}

function walk(root) {
  const files = [];
  const dirs = [];
  let truncated = false;
  const MAX_FILES = 8000;
  const MAX_DEPTH = 14;
  const stack = [{ abs: root, rel: '', depth: 0 }];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur.abs, { withFileTypes: true }); }
    catch (e) { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
    for (const ent of entries) {
      if (isIgnoredName(ent.name)) continue;
      const abs = path.join(cur.abs, ent.name);
      const rel = cur.rel ? `${cur.rel}/${ent.name}` : ent.name;
      let stat;
      try { stat = fs.statSync(abs); } catch { continue; }
      if (stat.isDirectory()) {
        if (cur.depth >= MAX_DEPTH) { truncated = true; continue; }
        dirs.push(rel);
        stack.push({ abs, rel, depth: cur.depth + 1 });
      } else if (stat.isFile()) {
        if (files.length >= MAX_FILES) { truncated = true; continue; }
        const ext = path.extname(ent.name).toLowerCase();
        files.push({ relPath: rel, name: ent.name, ext, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  }
  files.sort((a, b) => a.relPath.localeCompare(b.relPath, 'zh-Hans-CN'));
  dirs.sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  return { files, dirs, truncated };
}

function findMaterialBase(root, dirs) {
  const candidates = [];
  if (dirs.includes('1.借款人基础材料') || dirs.includes('2.担保、抵押材料') || dirs.includes('3.内部材料')) {
    candidates.push({ rel: '', score: 0 });
  }
  for (const d of dirs) {
    const parts = d.split('/');
    if (parts[parts.length - 1] === '1.借款人基础材料' || parts[parts.length - 1] === '2.担保、抵押材料') {
      const parentParts = parts.slice(0, -1);
      candidates.push({ rel: parentParts.join('/'), score: parentParts.length });
    }
  }
  candidates.sort((a, b) => a.score - b.score);
  if (!candidates.length) return { baseRel: '', matched: false };
  return { baseRel: candidates[0].rel, matched: true };
}

export function scanMaterialRoot(inputRoot) {
  const rawRoot = cleanPathInput(inputRoot);
  if (!rawRoot) throw new Error('请填写客户材料文件夹路径');
  const root = path.resolve(rawRoot);
  if (!fs.existsSync(root)) throw new Error(`客户材料文件夹不存在：${root}`);
  const st = fs.statSync(root);
  if (!st.isDirectory()) throw new Error(`客户材料路径不是文件夹：${root}`);
  const { files, dirs, truncated } = walk(root);
  const allDirs = ['', ...dirs];
  const baseInfo = findMaterialBase(root, dirs);
  const baseRel = baseInfo.baseRel;
  const basePrefix = baseRel ? baseRel + '/' : '';
  const baseDirs = new Set(allDirs.map((d) => (baseRel ? (d === baseRel ? '' : d.startsWith(basePrefix) ? d.slice(basePrefix.length) : null) : d)).filter((x) => x !== null));
  for (const f of files) {
    if (baseRel && !f.relPath.startsWith(basePrefix)) {
      f.baseRelPath = '';
      f.inBase = false;
    } else {
      f.baseRelPath = baseRel ? f.relPath.slice(basePrefix.length) : f.relPath;
      f.inBase = true;
    }
    f.topFolder = f.relPath.split('/')[0];
    f.baseTopFolder = f.baseRelPath ? f.baseRelPath.split('/')[0] : '';
  }
  const extCounts = {};
  for (const f of files) extCounts[f.ext || '(无扩展名)'] = (extCounts[f.ext || '(无扩展名)'] || 0) + 1;
  const topGroups = [];
  const groupMap = new Map();
  for (const f of files) {
    const top = f.topFolder;
    if (!groupMap.has(top)) { groupMap.set(top, { name: top, fileCount: 0, dirCount: 0, files: [] }); topGroups.push(groupMap.get(top)); }
    const g = groupMap.get(top);
    g.fileCount++;
    g.files.push({ relPath: f.relPath, name: f.name, size: f.size, ext: f.ext });
  }
  for (const d of dirs) {
    const top = d.split('/')[0];
    if (groupMap.has(top)) groupMap.get(top).dirCount++;
  }
  return {
    root,
    effectiveBase: baseRel ? path.join(root, ...baseRel.split('/')) : root,
    baseRel,
    baseMatched: baseInfo.matched,
    files,
    dirs,
    baseDirs: [...baseDirs],
    extCounts,
    topGroups,
    truncated,
    scannedAt: new Date().toISOString(),
    totalFiles: files.length,
    totalDirs: dirs.length,
  };
}

export function computeModuleScans(scan, config) {
  const checklist = new Set(loadChecklistDirs());
  const baseDirs = new Set(scan.baseDirs || ['']);
  const result = {};
  for (const unit of config.units) {
    const folders = (unit.primaryFolders || []).map((p) => {
      const norm = toPosix(p).replace(/\/+$/, '');
      const exists = baseDirs.has(norm);
      const fileCount = exists ? scan.files.filter((f) => f.inBase !== false && f.baseRelPath && f.baseRelPath.startsWith(norm + '/')).length : 0;
      let status = 'missing';
      if (exists) status = fileCount > 0 ? 'ok' : 'empty';
      // checklist match: exact dir or a checklist entry is inside this folder
      const inChecklist = checklist.has(norm) || [...checklist].some((c) => c.startsWith(norm + '/'));
      return { path: norm, exists, fileCount, status, inChecklist };
    });
    const warnings = folders.filter((f) => f.status !== 'ok');
    result[unit.id] = { folders, warnings, ok: warnings.length === 0 };
  }
  return result;
}

export function computeChecklistCoverage(scan) {
  const checklist = loadChecklistDirs();
  const baseDirs = new Set(scan.baseDirs || ['']);
  const items = checklist.map((dir) => {
    const exists = baseDirs.has(dir);
    const inBaseFiles = scan.files.filter((f) => f.inBase !== false && f.baseRelPath && f.baseRelPath.startsWith(dir + '/')).length;
    return { path: dir, exists, fileCount: inBaseFiles };
  });
  return {
    total: items.length,
    existing: items.filter((x) => x.exists).length,
    withFiles: items.filter((x) => x.fileCount > 0).length,
    empty: items.filter((x) => x.exists && x.fileCount === 0).length,
    missing: items.filter((x) => !x.exists).length,
  };
}

function inspectTemplate(templatePath, builtin = false) {
  try {
    const tp = path.resolve(cleanPathInput(templatePath));
    if (!fs.existsSync(tp)) throw new Error(`调查报告模板不存在：${tp}`);
    const st = fs.statSync(tp);
    if (!st.isFile()) throw new Error('调查报告模板路径不是文件');
    if (!/\.docx$/i.test(tp)) throw new Error('调查报告模板须为 .docx 文件');
    return { ok: true, path: tp, name: path.basename(tp), size: st.size, builtin };
  } catch (e) {
    return { ok: false, error: e.message, builtin };
  }
}

/**
 * 模板为选填：templatePath 为空时使用 fallbackTemplatePath（技能内置模板），
 * 两者都没有时返回 template=null（仅做材料扫描）。
 */
export function scanForForm({ materialRoot, templatePath, fallbackTemplatePath = '', config }) {
  const scan = scanMaterialRoot(materialRoot);
  const moduleScans = computeModuleScans(scan, config);
  let template = null;
  if (templatePath) {
    template = inspectTemplate(templatePath, false);
  } else if (fallbackTemplatePath) {
    template = inspectTemplate(fallbackTemplatePath, true);
  }
  return { scan, moduleScans, template, checklistCoverage: computeChecklistCoverage(scan) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const idx = args.indexOf('--root');
    const root = idx >= 0 ? args[idx + 1] : args[0];
    const config = loadConfig();
    const res = scanForForm({ materialRoot: root, templatePath: '', config });
    console.log(JSON.stringify({
      root: res.scan.root,
      effectiveBase: res.scan.effectiveBase,
      totalFiles: res.scan.totalFiles,
      totalDirs: res.scan.totalDirs,
      extCounts: res.scan.extCounts,
      checklistCoverage: res.checklistCoverage,
      moduleWarnings: Object.fromEntries(Object.entries(res.moduleScans).map(([k, v]) => [k, v.warnings.map((w) => `${w.path}（${w.status}）`)])),
    }, null, 2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
