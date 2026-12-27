import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readZip, decodeXmlEntities } from './zip-util.mjs';
import { parseXls } from './xls-reader.mjs';

const args = process.argv.slice(2);
const noFormulas = args.includes('--no-formulas');
const positional = args.filter((a, i) => !a.startsWith('--') && !(args[i - 1] === '--out' || args[i - 1] === '--max-rows'));
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : '';
const maxRowsIdx = args.indexOf('--max-rows');
const maxRows = maxRowsIdx >= 0 ? Number(args[maxRowsIdx + 1]) || 0 : 0;

function decodeXml(s) {
  return decodeXmlEntities(s.replace(/<w:tab\/>/g, '\t').replace(/<w:br\/>/g, '\n'));
}

function docxText(buf) {
  const entries = readZip(buf);
  const doc = entries.get('word/document.xml');
  if (!doc) throw new Error('docx 中缺少 word/document.xml');
  const xml = doc.toString('utf8');
  const bodyMatch = xml.match(/<w:body[^>]*>([\s\S]*)<\/w:body>/);
  const body = bodyMatch ? bodyMatch[1] : xml;
  const out = [];

  function paraText(p) {
    let s = '';
    // 顺序遍历 run / hyperlink / ins 等中的 w:t；避免把红字示例误当正文时无法分辨，这里只取纯文本
    const re = /<w:r(?:\s[^>]*)?>([\s\S]*?)<\/w:r>/g;
    let m;
    while ((m = re.exec(p))) {
      const inner = m[1];
      const tRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
      let tm;
      while ((tm = tRe.exec(inner))) s += decodeXml(tm[1]);
      if (/<w:tab\/>/.test(inner)) s += '\t';
      if (/<w:br\/>/.test(inner)) s += '\n';
    }
    // 修订删除的文字不在 w:t 正常文本中；域代码结果可能重复，保留可读文本
    return s;
  }
  function paraStyle(p) {
    const m = p.match(/<w:pStyle w:val="([^"]+)"/);
    return m ? m[1] : '';
  }
  function walk(el, depth = 0) {
    const tagRe = /<(w:p|w:tbl)(?:\s[^>]*)?>|<\/(w:p|w:tbl)>/g;
    let m; let last = 0; let idx = 0;
    while ((m = tagRe.exec(el))) {
      const full = m[0];
      if (full.startsWith('</')) continue;
      const tag = m[1];
      if (tag === 'w:p') {
        // find matching close with nesting for w:p
        let level = 1; let j = tagRe.lastIndex; let end = -1;
        const subRe = /<w:p(?:\s[^>]*)?>|<\/w:p>/g; subRe.lastIndex = j;
        let sm;
        while ((sm = subRe.exec(el))) {
          if (sm[0].startsWith('</')) level--; else level++;
          if (level === 0) { end = sm.index; break; }
        }
        if (end < 0) break;
        const p = el.slice(j, end);
        const t = paraText(p).trim();
        if (t) {
          const st = paraStyle(p);
          if (/Heading|heading|标题|Title/i.test(st)) out.push(`\n${'#'.repeat(Math.min(6, 2 + depth))} ${t}`);
          else out.push(t);
        }
        tagRe.lastIndex = end + 6;
      } else if (tag === 'w:tbl') {
        let level = 1; const subRe = /<w:tbl(?:\s[^>]*)?>|<\/w:tbl>/g; subRe.lastIndex = tagRe.lastIndex;
        let sm; let end = -1;
        while ((sm = subRe.exec(el))) {
          if (sm[0].startsWith('</')) level--; else level++;
          if (level === 0) { end = sm.index; break; }
        }
        if (end < 0) break;
        const tbl = el.slice(tagRe.lastIndex, end);
        out.push('');
        const rows = [...tbl.matchAll(/<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g)];
        let headerPrinted = false;
        for (const row of rows) {
          const cells = [...row[1].matchAll(/<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g)].map((cm) => {
            const texts = [];
            const pRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g;
            let pm;
            while ((pm = pRe.exec(cm[1]))) {
              const t = paraText(pm[1]).trim();
              if (t) texts.push(t);
            }
            return texts.join('<br>').replace(/\|/g, '\\|').replace(/\n/g, '<br>');
          });
          if (!cells.some((c) => c)) continue;
          out.push(`| ${cells.join(' | ')} |`);
          if (!headerPrinted) {
            out.push(`| ${cells.map(() => '---').join(' | ')} |`);
            headerPrinted = true;
          }
        }
        out.push('');
        tagRe.lastIndex = end + 8;
      }
    }
  }
  walk(body, 0);
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function colLetter(n) {
  let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

function renderGrid(cells, opts = {}) {
  const rows = new Map();
  let maxCol = 0, minRow = Infinity, maxRow = 0;
  for (const c of cells) {
    if (c.v === undefined || c.v === null || c.v === '') continue;
    if (!rows.has(c.row)) rows.set(c.row, new Map());
    rows.get(c.row).set(c.col, c);
    if (c.col > maxCol) maxCol = c.col;
    if (c.row < minRow) minRow = c.row;
    if (c.row > maxRow) maxRow = c.row;
  }
  if (!rows.size) return '（空表）';
  if (opts.maxRows && maxRow > opts.maxRows) maxRow = opts.maxRows;
  const lines = [];
  const header = ['行', ...Array.from({ length: maxCol }, (_, i) => colLetter(i + 1))];
  lines.push(`| ${header.join(' | ')} |`);
  lines.push(`| ${header.map(() => '---').join(' | ')} |`);
  for (let r = minRow; r <= maxRow; r++) {
    const row = rows.get(r);
    if (!row) continue;
    const vals = [];
    for (let c = 1; c <= maxCol; c++) {
      const cell = row.get(c);
      if (!cell) { vals.push(''); continue; }
      let v = String(cell.v).replace(/\|/g, '\\|').replace(/\n/g, '<br>');
      if (cell.formula && !noFormulas) v = cell.formulaText ? `= ${cell.formulaText} → ${v}` : `${v} [公式]`;
      vals.push(v);
    }
    lines.push(`| ${r} | ${vals.join(' | ')} |`);
  }
  if (opts.maxRows && opts.truncatedRows) lines.push(`\n（已按 --max-rows 截断，完整内容请直接查看原工作簿）`);
  return lines.join('\n');
}

function xlsxText(buf, opts = {}) {
  const entries = readZip(buf);
  const ss = [];
  if (entries.has('xl/sharedStrings.xml')) {
    const sx = entries.get('xl/sharedStrings.xml').toString('utf8');
    for (const si of sx.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      const t = [...si[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decodeXml(m[1])).join('');
      ss.push(t);
    }
  }
  const wb = entries.get('xl/workbook.xml').toString('utf8');
  const rels = entries.get('xl/_rels/workbook.xml.rels').toString('utf8');
  const relMap = {};
  for (const m of rels.matchAll(/<Relationship[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g)) relMap[m[1]] = m[2];
  // 兼容属性顺序相反的情况
  for (const m of rels.matchAll(/<Relationship[^>]*Target="([^"]+)"[^>]*Id="([^"]+)"/g)) { if (!relMap[m[2]]) relMap[m[2]] = m[1]; }
  const out = [];
  for (const sm of wb.matchAll(/<sheet([^>]*)\/?>/g)) {
    const attrs = sm[1];
    const name = decodeXml((attrs.match(/name="([^"]*)"/) || [])[1] || 'Sheet');
    const rid = (attrs.match(/r:id="([^"]*)"/) || [])[1];
    let target = relMap[rid] || '';
    target = target.replace(/^\/+/, '');
    if (!target.startsWith('xl/')) target = 'xl/' + target;
    const sheetBuf = entries.get(target);
    if (!sheetBuf) { out.push(`## 工作表：${name}\n（未找到工作表 XML：${target}）`); continue; }
    const sx = sheetBuf.toString('utf8');
    const cells = [];
    for (const cm of sx.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1]; const inner = cm[2] || '';
      const ref = (attrs.match(/\br="([A-Z]+)(\d+)"/) || []);
      if (!ref.length) continue;
      const col = [...ref[1]].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0);
      const row = Number(ref[2]);
      const t = (attrs.match(/\bt="([^"]+)"/) || [])[1] || '';
      const fm = inner.match(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/);
      const vm = inner.match(/<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/);
      let v = '';
      if (t === 'inlineStr') {
        const im = inner.match(/<is>([\s\S]*?)<\/is>/);
        v = im ? [...im[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((x) => decodeXml(x[1])).join('') : '';
      } else if (vm) {
        const raw = decodeXml(vm[1]);
        if (t === 's') v = ss[Number(raw)] ?? raw;
        else if (t === 'b') v = raw === '1' ? 'TRUE' : 'FALSE';
        else v = raw;
      }
      if (fm) {
        // 共享公式只在主单元格有 f 文本，其他单元格标注 [公式]
        const ftxt = fm[1] ? decodeXml(fm[1]) : '';
        cells.push({ row, col, v, formula: true, formulaText: ftxt });
      } else if (v !== '') cells.push({ row, col, v });
    }
    const usedRows = new Set(cells.filter((c) => c.v !== '').map((c) => c.row));
    const maxRowUsed = usedRows.size ? Math.max(...usedRows) : 0;
    const truncatedRows = !!(opts.maxRows && maxRowUsed > opts.maxRows);
    out.push(`## 工作表：${name}`);
    out.push(renderGrid(cells, { ...opts, truncatedRows }));
    out.push('');
  }
  return out.join('\n').trim();
}

function xlsText(buf, opts = {}) {
  const sheets = parseXls(buf);
  const out = [];
  for (const sh of sheets) {
    const cells = sh.cells.map((c) => {
      const raw = String.fromCharCode(64 + c.col) + c.row;
      const col = c.col;
      // 针对 >26 列做转换
      let n = c.col, letters = '';
      while (n > 0) { const r = (n - 1) % 26; letters = String.fromCharCode(65 + r) + letters; n = Math.floor((n - 1) / 26); }
      return { ...c, ref: letters + c.row };
    });
    out.push(`## 工作表：${sh.name}`);
    out.push(renderGrid(cells, opts));
    out.push('');
  }
  return out.join('\n').trim();
}

function pdfText(file) {
  const r = spawnSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
  if (r.error) {
    if (r.error.code === 'ENOENT') throw new Error('未找到 pdftotext 命令，无法直接抽取 PDF；请使用 PDF 技能/阅读工具，或由人工将关键页转存为文本。');
    throw r.error;
  }
  if (r.status !== 0) throw new Error('pdftotext 解析失败：' + (r.stderr || '').slice(0, 300));
  return r.stdout;
}

export function extractFileText(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.docx') return docxText(fs.readFileSync(file));
  if (ext === '.xlsx' || ext === '.xlsm') return xlsxText(fs.readFileSync(file), { maxRows, noFormulas });
  if (ext === '.xls') return xlsText(fs.readFileSync(file), { maxRows, noFormulas });
  if (ext === '.pdf') return pdfText(file);
  if (['.txt', '.md', '.csv', '.json', '.xml', '.html', '.htm'].includes(ext)) return fs.readFileSync(file, 'utf8');
  if (ext === '.doc') throw new Error('旧版二进制 .doc 无法稳定自动抽取。请优先寻找同名 .docx/PDF，或由人工打开核对；不要猜测文件内容。');
  throw new Error(`暂不支持直接抽取 ${ext || '(无扩展名)'} 文件；请使用对应技能或人工核验。`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.stdout.on('error', (e) => { if (e.code === 'EPIPE') process.exit(0); });
  try {
    const file = positional[0];
    if (!file) throw new Error('用法：node extract-text.mjs <文件路径> [--out 输出.txt] [--max-rows N] [--no-formulas]');
    const abs = path.resolve(file);
    if (!fs.existsSync(abs)) throw new Error('文件不存在：' + abs);
    const text = extractFileText(abs);
    if (outFile) {
      const outAbs = path.resolve(outFile);
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, text, 'utf8');
      console.log(`EXTRACTED=${outAbs}\nCHARS=${text.length}`);
    } else {
      process.stdout.write(text + '\n');
    }
  } catch (e) {
    console.error('抽取失败：' + e.message);
    process.exit(1);
  }
}
