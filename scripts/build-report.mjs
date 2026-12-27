import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeZip, xmlEscape } from './zip-util.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SKILL_DIR = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) out[argv[i].slice(2)] = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return out;
}
const args = parseArgs(process.argv.slice(2));

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function fmtDateCN(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}年${p(d.getMonth() + 1)}月${p(d.getDate())}日`;
}
function fmtAmount(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return '';
  return num.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}
function fmtTerm(business) {
  if (!business?.termValue) return '';
  return `${business.termValue}${business.termUnit || '月'}`;
}

const taskArg = args.task || args.t || '';
let taskFile = '';
let task;
if (taskArg) {
  taskFile = path.resolve(String(taskArg));
  if (!fs.existsSync(taskFile)) { console.error('找不到任务包：' + taskFile); process.exit(1); }
  task = readJson(taskFile);
} else if (args.work) {
  const wd = path.resolve(String(args.work));
  taskFile = path.join(wd, '任务包.json');
  task = readJson(taskFile);
} else {
  const latest = path.join(process.cwd(), '工作底稿', '.session', 'latest.json');
  if (!fs.existsSync(latest)) { console.error('用法：node build-report.mjs --task <任务包.json>，且未找到 latest.json'); process.exit(1); }
  taskFile = readJson(latest).taskFile;
  task = readJson(taskFile);
}

const config = readJson(path.join(SKILL_DIR, 'config', 'modules.json'));
const workDir = task.paths?.workDir || path.dirname(taskFile);
const outputDir = task.paths?.outputDir || path.join(process.cwd(), '输出结果', task.runId || 'report');
const draftDir = task.paths?.draftDir || path.join(workDir, '草稿');
fs.mkdirSync(outputDir, { recursive: true });
const shortName = path.basename(outputDir) || '报告';
const business = task.business || {};
const modulesById = new Map((task.modules || []).map((m) => [m.id, m]));

/* ---------------- draft cleanup ---------------- */
function stripSourceMarkers(s) {
  return s
    .replace(/〔来源：[^〕]*〕/g, '')
    .replace(/〖来源：[^〗]*〗/g, '')
    .replace(/\[来源[:：][^\]]*\]/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
}

function cleanDraft(raw, unit) {
  let s = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  s = stripSourceMarkers(s);
  let lines = s.split('\n');
  // 去掉开头重复的报告/章节大标题（保留 6.1/6.2 这类小节标题）
  while (lines.length) {
    const idx = lines.findIndex((l) => l.trim() !== '');
    if (idx < 0) { lines = []; break; }
    if (idx > 0) lines = lines.slice(idx);
    const first = lines[0].trim();
    const h = first.match(/^(#{1,3})\s+(.*)$/);
    if (!h) break;
    const level = h[1].length;
    const heading = h[2].replace(/[＊*]/g, '').replace(/^[0-9.]+[、.\s]*/, '').trim();
    const titleNorm = String(unit.sectionTitle || '').replace(/\s+/g, '');
    const unitNorm = String(unit.unitTitle || '').replace(/\s+/g, '');
    const isTopDoc = level === 1 && /对公授信调查报告|调查报告/.test(first);
    const isDupSection = level <= 3 && (heading.replace(/\s+/g, '') === titleNorm || heading.replace(/\s+/g, '') === `${unit.sectionNo}、${titleNorm}`);
    if (isTopDoc || isDupSection) { lines = lines.slice(1); continue; }
    break;
  }
  // 去掉草稿末尾的内部说明区（从这些标题开始）
  const tailRe = /^#{1,4}\s*(?:需总控确认事项|数据来源与缺口|数据来源与取数说明|测算底稿与取数说明|测算底稿|内部批注|给总控的说明|工作底稿说明|自查与缺口)/;
  const cutAt = lines.findIndex((l) => tailRe.test(l.trim()));
  if (cutAt >= 0) lines = lines.slice(0, cutAt);
  // 去掉纯内部标记行
  lines = lines.filter((l) => !/^\s*(?:【内部[^】]*】|\[内部[^\]]*\]|（内部[^）]*）)\s*$/.test(l));
  s = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return s;
}

function placeholderFor(unit, mod) {
  if (!mod) return `> 【待补充】“${unit.cardTitle}”尚未生成草稿，请核实后补充。`;
  if (mod.applicable === false) return `> 本节不适用：${unit.whenText}。`;
  if (mod.confirm === 'supplement_later') return `> 【待补充】本板块因材料待补充暂未撰写，待材料补齐后补充。`;
  if (!mod.enabled) return `> 【待补充】本板块未启用，尚未生成草稿，请核实是否需要补充。`;
  return `> 【待补充】“${unit.cardTitle}”草稿尚未生成，请检查子智能体执行情况后补充。`;
}

const sectionReports = [];
const sectionsMarkdown = [];
for (const sec of config.sections) {
  const parts = [];
  const unitsInfo = [];
  const enabledUnitCount = sec.units.filter((uid) => modulesById.get(uid)?.enabled).length;
  for (const uid of sec.units) {
    const unit = config.units.find((u) => u.id === uid);
    if (!unit) continue;
    const mod = modulesById.get(uid) || { enabled: false, applicable: false };
    const draftPath = path.join(workDir, ...unit.draftFile.split('/'));
    let text = '';
    let fromDraft = false;
    if (mod.enabled) {
      if (mod.confirm !== 'supplement_later' && fs.existsSync(draftPath)) {
        const raw = fs.readFileSync(draftPath, 'utf8');
        const cleaned = cleanDraft(raw, unit);
        if (cleaned) { text = cleaned; fromDraft = true; }
      }
      if (!text) text = placeholderFor(unit, mod);
      parts.push(text);
    } else if (!text) {
      // 本章存在其他已启用单元时，不适用/未启用单元不单独占位，避免“不适用”与正文并列
      const isOnlyUnit = enabledUnitCount === 0;
      if (isOnlyUnit || mod.applicable !== false) text = placeholderFor(unit, mod);
      if (text) parts.push(text);
    }
    unitsInfo.push({ id: uid, agent: unit.agent, enabled: !!mod.enabled, fromDraft, chars: text.length, placeholder: !fromDraft });
  }
  const body = parts.join('\n\n').trim();
  sectionsMarkdown.push(`## ${sec.number}、${sec.title}\n\n${body}`);
  sectionReports.push({
    number: sec.number, title: sec.title, units: unitsInfo,
    chars: body.length,
    placeholders: (body.match(/【[^】]*(?:待补充|待核实|待确认)[^】]*】/g) || []).length,
    complete: unitsInfo.some((u) => u.fromDraft) && unitsInfo.every((u) => u.fromDraft || u.enabled === false),
  });
}

/* ---------------- final markdown ---------------- */
const t = new Date();
const amountWan = fmtAmount(business.amount);
const amountYuan = fmtAmount(Number(business.amount) * 10000);
const mdCell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');
const coverRows = [
  ['项目', '内容'],
  ['申请人', business.companyName || '【待补充】'],
  ['报告类型', `对公授信调查报告（${business.loanType || '【待补充】'} · ${business.businessNature || '【待补充】'}）`],
  ['申请金额', `${business.currency || '人民币'} ${amountWan} 万元（折合 ${amountYuan} 元）`],
  ['期限', fmtTerm(business) || '【待补充】'],
  ['资金用途', business.purpose || '【待补充】'],
  ['利率', `${business.rateMode || ''}，${business.rateDetail || '【待补充】'}`],
  ['还款方式', business.repaymentMethod || '【待补充】'],
  ['担保方式', `${(business.guaranteeTypes || []).join('、')}${business.guaranteeDetail ? '：' + business.guaranteeDetail : ''}`],
  ['调查日期', task.updatedAt ? String(task.updatedAt).slice(0, 10) : fmtDateCN(t)],
];
const mdParts = [];
mdParts.push(`# ${business.companyName || shortName}对公授信调查报告`);
mdParts.push(['| 项目 | 内容 |', '| --- | --- |', ...coverRows.slice(1).map((r) => `| ${mdCell(r[0])} | ${mdCell(r[1])} |`)].join('\n'));
mdParts.push('> 重要提示：本报告由智能体基于客户提供材料辅助撰写。文中【待补充】【待核实】【待确认】标记处，须由主办客户经理核实情况、补充材料或取得有权人确认后方可正式上报。本报告不替代有权审批机构的审批意见。');
mdParts.push(...sectionsMarkdown);
mdParts.push(`## 签字栏

主办客户经理（签字）：____________________　　日期：________________

协办客户经理（签字）：____________________　　日期：________________

上报机构经营主责任人/经营负责人意见：

________________________________________________________________________________

签字：____________________　　日期：________________`);
const finalMd = mdParts.join('\n\n') + '\n';
const finalMdPath = task.paths?.finalMd && path.basename(task.paths.finalMd) ? task.paths.finalMd : path.join(outputDir, `${shortName}-对公授信调查报告.md`);
fs.writeFileSync(finalMdPath, finalMd, 'utf8');

/* ---------------- markdown -> docx ---------------- */
function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = []; let cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') { cur += '|'; i++; }
    else if (ch === '|') { cells.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}
const isSepRow = (cells) => cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c.trim()));

function parseMarkdown(md) {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trim = line.trim();
    if (!trim) { i++; continue; }
    // fenced code
    if (/^```/.test(trim)) {
      i++; const buf = [];
      while (i < lines.length && !/^```/.test(lines[i].trim())) { buf.push(lines[i]); i++; }
      if (i < lines.length) i++;
      blocks.push({ type: 'code', text: buf.join('\n') });
      continue;
    }
    // heading
    const hm = trim.match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      blocks.push({ type: 'heading', level: hm[1].length, text: hm[2].replace(/\s+#+\s*$/, '').trim() });
      i++; continue;
    }
    if (/^-{3,}$|^\*{3,}$/.test(trim)) { blocks.push({ type: 'hr' }); i++; continue; }
    // table
    if (trim.startsWith('|')) {
      const rows = [];
      let j = i;
      while (j < lines.length && lines[j].trim().startsWith('|')) {
        const cells = splitTableRow(lines[j]);
        if (!isSepRow(cells)) rows.push(cells);
        j++;
      }
      if (rows.length) {
        const nCols = Math.max(...rows.map((r) => r.length));
        const norm = rows.map((r) => { const c = r.slice(); while (c.length < nCols) c.push(''); return c; });
        const isCover = norm[0] && /^项目$/.test(norm[0][0] || '') && /^内容$/.test(norm[0][1] || '') && norm[0].length === 2;
        blocks.push({ type: 'table', rows: norm, cover: isCover });
      }
      i = j; continue;
    }
    // blockquote
    if (trim.startsWith('>')) {
      const buf = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) { buf.push(lines[i].trim().replace(/^>\s?/, '')); i++; }
      blocks.push({ type: 'quote', text: buf.join(' ') });
      continue;
    }
    // list
    const lm = line.match(/^(\s*)([-*+]|\d+[.、)])\s+(.*)$/);
    if (lm) {
      const depth = Math.min(4, Math.floor(lm[1].replace(/\t/g, '  ').length / 2));
      const ordered = /^\d/.test(lm[2]);
      let text = lm[3].trim();
      // 续行
      i++;
      while (i < lines.length) {
        const nxt = lines[i];
        if (!nxt.trim()) break;
        if (/^(\s*)([-*+]|\d+[.、)])\s+/.test(nxt) || /^#{1,6}\s+/.test(nxt.trim()) || nxt.trim().startsWith('|') || nxt.trim().startsWith('>')) break;
        text += nxt.trim(); i++;
      }
      blocks.push({ type: 'list', depth, ordered, marker: lm[2], text });
      continue;
    }
    // paragraph
    const buf = [trim];
    i++;
    while (i < lines.length) {
      const nxt = lines[i];
      const nt = nxt.trim();
      if (!nt) break;
      if (/^#{1,6}\s+/.test(nt) || nt.startsWith('|') || nt.startsWith('>') || /^```/.test(nt) || /^-{3,}$/.test(nt)) break;
      if (/^(\s*)([-*+]|\d+[.、)])\s+/.test(nxt)) break;
      // 行尾两空格保留换行
      buf.push(nt);
      i++;
    }
    blocks.push({ type: 'para', text: buf.join('') });
  }
  return blocks;
}

function parseInline(text, base = {}) {
  const out = [];
  const re = /【[^】]*(?:待补充|待核实|待确认)[^】]*】|\*\*[^*]+?\*\*|`[^`]+?`/g;
  let last = 0; let m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ ...base, text: text.slice(last, m.index) });
    const tok = m[0];
    if (tok.startsWith('【')) out.push({ ...base, text: tok, bold: true, color: 'C00000', shade: 'FFF2CC' });
    else if (tok.startsWith('**')) out.push(...parseInline(tok.slice(2, -2), { ...base, bold: true }));
    else if (tok.startsWith('`')) out.push({ ...base, text: tok.slice(1, -1), code: true, shade: base.shade || 'F1F3F5' });
    last = re.lastIndex;
  }
  if (last < text.length) out.push({ ...base, text: text.slice(last) });
  return out.filter((r) => r.text !== '');
}

function runXml(r, base = {}) {
  const o = { ...base, ...r };
  const size = o.size || 21;
  const fontAscii = o.code ? 'Consolas' : (o.ascii || 'Times New Roman');
  const fontEast = o.code ? 'Consolas' : (o.eastAsia || '宋体');
  let rPr = `<w:rPr><w:rFonts w:ascii="${fontAscii}" w:hAnsi="${fontAscii}" w:eastAsia="${fontEast}" w:cs="${fontAscii}"/>`;
  if (o.bold) rPr += '<w:b/><w:bCs/>';
  if (o.italics) rPr += '<w:i/>';
  if (o.color) rPr += `<w:color w:val="${o.color}"/>`;
  if (o.shade) rPr += `<w:shd w:val="clear" w:color="auto" w:fill="${o.shade}"/>`;
  rPr += `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr>`;
  const parts = String(o.text ?? '').split('\n');
  const content = parts.map((p) => `<w:t xml:space="preserve">${xmlEscape(p)}</w:t>`).join('<w:br/>');
  return `<w:r>${rPr}${content}</w:r>`;
}

function runsXml(text, base = {}) {
  return parseInline(String(text ?? ''), base).map((r) => runXml(r, base)).join('');
}

function pXml(textOrRuns, pPr = '', base = {}) {
  const runs = Array.isArray(textOrRuns) ? textOrRuns : runsXml(textOrRuns, base);
  return `<w:p><w:pPr>${pPr}</w:pPr>${runs}</w:p>`;
}

function tableXml(block) {
  const rows = block.rows;
  const nCols = rows[0]?.length || 1;
  let pcts;
  if (nCols === 1) pcts = [100];
  else if (nCols === 2) pcts = block.cover ? [24, 76] : [30, 70];
  else {
    const basePct = Math.floor(100 / nCols);
    pcts = Array.from({ length: nCols }, (_, i) => (i === nCols - 1 ? 100 - basePct * (nCols - 1) : basePct));
  }
  const grid = pcts.map((p) => `<w:gridCol w:w="${Math.round(9000 * p / 100)}"/>`).join('');
  const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="B9C6D5"/>`).join('');
  let xml = `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblInd w:w="0" w:type="dxa"/><w:tblBorders>${borders}</w:tblBorders><w:tblLayout w:type="autofit"/><w:tblCellMar><w:top w:w="70" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:bottom w:w="70" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${grid}</w:tblGrid>`;
  const cellFont = nCols > 6 ? 16 : 18;
  rows.forEach((row, rIdx) => {
    const isHeader = rIdx === 0;
    xml += '<w:tr><w:trPr><w:cantSplit/>' + (isHeader ? '<w:tblHeader/>' : '') + '</w:trPr>';
    for (let c = 0; c < nCols; c++) {
      let raw = String(row[c] ?? '').replace(/<br\s*\/?>/gi, '\n');
      const isCoverKey = block.cover && rIdx > 0 && c === 0;
      let fill = isHeader ? '12395C' : (rIdx % 2 === 0 ? 'F4F7FB' : 'FFFFFF');
      if (isCoverKey) fill = 'EAF1F8';
      const cellP = `<w:tcPr><w:tcW w:w="${pcts[c] * 50}" w:type="pct"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr>`;
      let runs;
      if (isHeader) runs = runsXml(raw, { bold: true, color: 'FFFFFF', size: cellFont, eastAsia: '黑体' });
      else if (isCoverKey) runs = runsXml(raw, { bold: true, color: '234B6B', size: cellFont });
      else runs = runsXml(raw, { color: '24364B', size: cellFont });
      if (!runs) runs = runXml({ text: '' }, { size: cellFont });
      const para = `<w:p><w:pPr><w:pStyle w:val="TableText"/><w:spacing w:before="0" w:after="0" w:line="300" w:lineRule="auto"/></w:pPr>${runs}</w:p>`;
      xml += `<w:tc>${cellP}${para}</w:tc>`;
    }
    xml += '</w:tr>';
  });
  xml += '</w:tbl>';
  return xml;
}

function bodyXml(blocks) {
  let xml = '';
  let h1Count = 0;
  for (const b of blocks) {
    if (b.type === 'heading') {
      if (b.level === 1) {
        xml += pXml(b.text, `<w:pStyle w:val="Title"/><w:jc w:val="center"/><w:spacing w:before="320" w:after="120" w:line="320" w:lineRule="auto"/>`, { size: 36, bold: true, color: '12395C', eastAsia: '黑体', ascii: 'Arial' });
      } else if (b.level === 2) {
        h1Count++;
        const breakXml = h1Count === 1 ? '<w:pageBreakBefore/>' : '';
        xml += pXml(b.text, `<w:pStyle w:val="Heading1"/>${breakXml}<w:keepNext/><w:spacing w:before="${h1Count === 1 ? 120 : 360}" w:after="160" w:line="320" w:lineRule="auto"/><w:ind w:firstLine="0" w:firstLineChars="0"/><w:pBdr><w:bottom w:val="single" w:sz="10" w:space="4" w:color="B9CDDF"/></w:pBdr>`, { size: 30, bold: true, color: '12395C', eastAsia: '黑体', ascii: 'Arial' });
      } else if (b.level === 3) {
        xml += pXml(b.text, `<w:pStyle w:val="Heading2"/><w:keepNext/><w:spacing w:before="240" w:after="100" w:line="320" w:lineRule="auto"/><w:ind w:firstLine="0" w:firstLineChars="0"/>`, { size: 25, bold: true, color: '1B4F72', eastAsia: '黑体', ascii: 'Arial' });
      } else {
        xml += pXml(b.text, `<w:pStyle w:val="Heading3"/><w:keepNext/><w:spacing w:before="180" w:after="80" w:line="320" w:lineRule="auto"/><w:ind w:firstLine="0" w:firstLineChars="0"/>`, { size: 22, bold: true, color: '263F57', eastAsia: '黑体', ascii: 'Arial' });
      }
    } else if (b.type === 'para') {
      xml += pXml(b.text, `<w:pStyle w:val="Normal"/><w:spacing w:before="0" w:after="80" w:line="360" w:lineRule="auto"/><w:ind w:firstLine="420" w:firstLineChars="200"/><w:jc w:val="both"/>`, { size: 21, color: '1F2E3F' });
    } else if (b.type === 'list') {
      const marker = b.ordered ? `${b.marker.replace(/[、)]$/, '.')} ` : '• ';
      const left = 480 + b.depth * 360;
      xml += pXml(marker + b.text, `<w:pStyle w:val="ListParagraph"/><w:spacing w:before="0" w:after="40" w:line="320" w:lineRule="auto"/><w:ind w:left="${left}" w:hanging="260" w:firstLine="0"/><w:jc w:val="both"/>`, { size: 21, color: '1F2E3F' });
    } else if (b.type === 'quote') {
      xml += pXml(b.text, `<w:pStyle w:val="Quote"/><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="C28A38"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="FBF6EC"/><w:spacing w:before="80" w:after="140" w:line="320" w:lineRule="auto"/><w:ind w:left="300" w:right="160" w:firstLine="0"/><w:jc w:val="both"/>`, { size: 20, color: '5D4A2A' });
    } else if (b.type === 'table') {
      xml += tableXml(b);
      xml += `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="140" w:lineRule="auto"/></w:pPr></w:p>`;
    } else if (b.type === 'code') {
      xml += pXml(b.text, `<w:pStyle w:val="CodeBlock"/><w:shd w:val="clear" w:color="auto" w:fill="F4F6F9"/><w:spacing w:before="60" w:after="100" w:line="260" w:lineRule="auto"/><w:ind w:left="240" w:right="120" w:firstLine="0"/>`, { size: 18, code: true, color: '334155' });
    }
  }
  return xml;
}

function buildDocx(md, outPath) {
  const blocks = parseMarkdown(md);
  const body = bodyXml(blocks);
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<w:body>${body}<w:sectPr><w:footerReference w:type="default" r:id="rId3"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1361" w:bottom="1440" w:left="1361" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:space="425"/><w:docGrid w:type="lines" w:linePitch="312"/></w:sectPr></w:body></w:document>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/><w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="80" w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:jc w:val="center"/><w:spacing w:before="320" w:after="120" w:line="320" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="黑体"/><w:b/><w:color w:val="12395C"/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="0"/><w:spacing w:before="360" w:after="160"/></w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="黑体"/><w:b/><w:color w:val="12395C"/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="1"/><w:spacing w:before="240" w:after="100"/></w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="黑体"/><w:b/><w:color w:val="1B4F72"/><w:sz w:val="25"/><w:szCs w:val="25"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="2"/><w:spacing w:before="180" w:after="80"/></w:pPr><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="黑体"/><w:b/><w:color w:val="263F57"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="TableText"><w:name w:val="Table Text"/><w:basedOn w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/></w:style>
<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
</w:styles>`;

  const settingsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:zoom w:percent="100"/><w:defaultTabStop w:val="420"/><w:characterSpacingControl w:val="doNotCompress"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`;

  const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="0" w:after="0"/></w:pPr><w:r><w:rPr><w:color w:val="7A8796"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">第 </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:rPr><w:color w:val="7A8796"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve"> 页</w:t></w:r></w:p></w:ftr>`;

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;

  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;

  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
</Relationships>`;

  const iso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<dc:title>${xmlEscape((business.companyName || shortName) + '对公授信调查报告')}</dc:title><dc:creator>授信报告总控智能体</dc:creator><cp:lastModifiedBy>授信报告总控智能体</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">${iso}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${iso}</dcterms:modified></cp:coreProperties>`;
  const appXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>Credit Report Skill Builder</Application><DocSecurity>0</DocSecurity><ScaleCrop>false</ScaleCrop><Company></Company><LinksUpToDate>false</LinksUpToDate><SharedDoc>false</SharedDoc><HyperlinksChanged>false</HyperlinksChanged><AppVersion>16.0000</AppVersion></Properties>`;

  const zip = writeZip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rootRels },
    { name: 'word/document.xml', data: docXml },
    { name: 'word/styles.xml', data: stylesXml },
    { name: 'word/settings.xml', data: settingsXml },
    { name: 'word/footer1.xml', data: footerXml },
    { name: 'word/_rels/document.xml.rels', data: docRels },
    { name: 'docProps/core.xml', data: coreXml },
    { name: 'docProps/app.xml', data: appXml },
  ]);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, zip);
}

const finalDocxPath = task.paths?.finalDocx && path.basename(task.paths.finalDocx) ? task.paths.finalDocx : path.join(outputDir, `${shortName}-对公授信调查报告.docx`);
buildDocx(finalMd, finalDocxPath);

/* ---------------- validation report ---------------- */
const allText = finalMd;
const placeholderMatches = allText.match(/【[^】]*(?:待补充|待核实|待确认)[^】]*】/g) || [];
const placeholderCounts = {};
for (const p of placeholderMatches) placeholderCounts[p] = (placeholderCounts[p] || 0) + 1;
const missingSections = sectionReports.filter((s) => s.units.every((u) => !u.fromDraft));
const report = {
  generatedAt: new Date().toISOString(),
  taskId: task.taskId,
  runId: task.runId,
  revision: task.revision,
  finalMd: finalMdPath,
  finalDocx: finalDocxPath,
  sectionCount: sectionReports.length,
  sections: sectionReports,
  missingOrEmptySections: missingSections.map((s) => `${s.number}、${s.title}`),
  placeholderCount: placeholderMatches.length,
  placeholderCounts,
  docxBytes: fs.statSync(finalDocxPath).size,
  note: '生成校验只检查章节草稿是否齐备与占位符数量，不替代 credit-qc 的实质质检。',
};
const checkFile = path.join(workDir, '生成校验.json');
fs.writeFileSync(checkFile, JSON.stringify(report, null, 2), 'utf8');

console.log('REPORT_BUILT');
console.log(`FINAL_DOCX=${finalDocxPath}`);
console.log(`FINAL_MD=${finalMdPath}`);
console.log(`CHECK_FILE=${checkFile}`);
console.log(`SECTIONS=${sectionReports.length}`);
console.log(`MISSING_SECTIONS=${report.missingOrEmptySections.join('；') || '无'}`);
console.log(`PLACEHOLDERS=${report.placeholderCount}`);
