import fs from 'node:fs';

export function readCfbStream(buf, wantedNames = ['Workbook', 'Book']) {
  const u16 = (o) => buf.readUInt16LE(o);
  const u32 = (o) => buf.readUInt32LE(o);
  if (buf.toString('hex', 0, 8) !== 'd0cf11e0a1b11ae1') throw new Error('not OLE/CFB');
  const secShift = u16(0x1e);
  const miniShift = u16(0x20);
  const secSize = 1 << secShift;
  const miniSize = 1 << miniShift;
  const firstDir = u32(0x30);
  const cutoff = u32(0x38);
  const firstMiniFat = u32(0x3c);
  const firstDifat = u32(0x44);
  const numDifat = u32(0x48);
  const sec = (id) => buf.subarray((id + 1) * secSize, (id + 2) * secSize);
  // DIFAT -> FAT sector ids
  const fatSectors = [];
  for (let i = 0; i < 109; i++) {
    const v = u32(0x4c + i * 4);
    if (v < 0xfffffffc) fatSectors.push(v);
  }
  let difat = firstDifat;
  for (let n = 0; n < numDifat && difat < 0xfffffffc; n++) {
    const s = sec(difat);
    const ents = secSize / 4 - 1;
    for (let i = 0; i < ents; i++) {
      const v = s.readUInt32LE(i * 4);
      if (v < 0xfffffffc) fatSectors.push(v);
    }
    difat = s.readUInt32LE(secSize - 4);
  }
  const fat = [];
  for (const id of fatSectors) {
    const s = sec(id);
    for (let i = 0; i < secSize / 4; i++) fat.push(s.readUInt32LE(i * 4));
  }
  const chain = (start, table) => {
    const out = [];
    let cur = start;
    let guard = 0;
    while (cur < 0xfffffffc && guard++ < 1e6) {
      out.push(cur);
      cur = table[cur];
      if (cur === undefined) break;
    }
    return out;
  };
  const readChain = (start) => Buffer.concat(chain(start, fat).map(sec));
  const dirBuf = readChain(firstDir);
  const entries = [];
  for (let o = 0; o + 128 <= dirBuf.length; o += 128) {
    const nameLen = dirBuf.readUInt16LE(o + 0x40);
    if (!nameLen) continue;
    const name = dirBuf.toString('utf16le', o, o + Math.max(0, nameLen - 2));
    entries.push({
      name,
      type: dirBuf[o + 0x42],
      start: dirBuf.readUInt32LE(o + 0x74),
      size: Number(dirBuf.readBigUInt64LE(o + 0x78)),
    });
  }
  const root = entries.find((e) => e.type === 5);
  const miniStream = root ? readChain(root.start).subarray(0, root.size) : Buffer.alloc(0);
  const miniFatRaw = firstMiniFat < 0xfffffffc ? readChain(firstMiniFat) : Buffer.alloc(0);
  const miniFat = [];
  for (let i = 0; i + 4 <= miniFatRaw.length; i += 4) miniFat.push(miniFatRaw.readUInt32LE(i));
  const readMiniChain = (start) => Buffer.concat(chain(start, miniFat).map((id) => miniStream.subarray(id * miniSize, (id + 1) * miniSize)));
  for (const name of wantedNames) {
    const e = entries.find((x) => x.name === name);
    if (!e) continue;
    const data = e.size < cutoff ? readMiniChain(e.start).subarray(0, e.size) : readChain(e.start).subarray(0, e.size);
    return { stream: data, entries };
  }
  throw new Error('Workbook stream not found: ' + entries.map((e) => e.name).join(','));
}

function decodeRK(n) {
  let v;
  if (n & 2) v = n >> 2;
  else {
    const b = Buffer.alloc(8);
    b.writeUInt32LE((n & 0xfffffffc) >>> 0, 4);
    v = b.readDoubleLE(0);
  }
  if (n & 1) v /= 100;
  return v;
}

function parseSst(chunks) {
  // chunks: array of Buffers; first is SST data, rest are CONTINUE data
  let ci = 0, pos = 0;
  const total = chunks[0].readUInt32LE(0);
  const unique = chunks[0].readUInt32LE(4);
  pos = 8;
  const readByte = () => {
    if (pos >= chunks[ci].length) { ci++; pos = 1; /* skip option byte at start of CONTINUE */ }
    return chunks[ci][pos++];
  };
  const readU16 = () => { const lo = readByte(); const hi = readByte(); return lo | (hi << 8); };
  const strings = [];
  for (let k = 0; k < unique; k++) {
    if (pos >= chunks[ci].length) { ci++; pos = 0; }
    const cch = chunks[ci].readUInt16LE(pos); pos += 2;
    const grbit = chunks[ci][pos++];
    const rich = grbit & 8, ext = grbit & 4, comp = !(grbit & 1);
    let cRun = 0, cbExt = 0;
    if (rich) { cRun = chunks[ci].readUInt16LE(pos); pos += 2; }
    if (ext) { cbExt = chunks[ci].readUInt32LE(pos); pos += 4; }
    let out = '';
    let remaining = cch;
    while (remaining > 0) {
      if (pos >= chunks[ci].length) {
        ci++; pos = 0;
        const opt = chunks[ci][pos++];
        // continued string may switch compression
        var contComp = !(opt & 1);
        if (contComp !== comp) { /* compression can change mid-string */ }
        // use contComp for following bytes
        let avail = chunks[ci].length - pos;
        if (contComp) {
          const take = Math.min(remaining, avail);
          out += chunks[ci].toString('latin1', pos, pos + take); pos += take; remaining -= take;
        } else {
          const take = Math.min(remaining, Math.floor(avail / 2));
          out += chunks[ci].toString('utf16le', pos, pos + take * 2); pos += take * 2; remaining -= take;
        }
        continue;
      }
      const avail = chunks[ci].length - pos;
      if (comp) {
        const take = Math.min(remaining, avail);
        out += chunks[ci].toString('latin1', pos, pos + take); pos += take; remaining -= take;
      } else {
        const take = Math.min(remaining, Math.floor(avail / 2));
        out += chunks[ci].toString('utf16le', pos, pos + take * 2); pos += take * 2; remaining -= take;
      }
    }
    pos += cRun * 4 + cbExt;
    while (pos > chunks[ci].length) { pos -= chunks[ci].length; ci++; pos += 1; }
    strings.push(out);
  }
  return strings;
}

export function parseXls(buf) {
  const { stream } = readCfbStream(buf);
  // records
  const records = [];
  let p = 0;
  while (p + 4 <= stream.length) {
    const type = stream.readUInt16LE(p), len = stream.readUInt16LE(p + 2);
    records.push({ type, data: stream.subarray(p + 4, p + 4 + len), off: p });
    p += 4 + len;
  }
  // SST
  let sst = [];
  for (let i = 0; i < records.length; i++) {
    if (records[i].type === 0x00fc) {
      const chunks = [records[i].data];
      let j = i + 1;
      while (j < records.length && records[j].type === 0x003c) { chunks.push(records[j].data); j++; }
      try { sst = parseSst(chunks); } catch (e) { console.error('SST parse error', e.message); }
      break;
    }
  }
  const sheets = [];
  for (const r of records) {
    if (r.type === 0x0085) {
      const off = r.data.readUInt32LE(0);
      const cch = r.data[6]; const grbit = r.data[7];
      const name = grbit & 1 ? r.data.toString('utf16le', 8, 8 + cch * 2) : r.data.toString('latin1', 8, 8 + cch);
      sheets.push({ name, off });
    }
  }
  const out = [];
  for (let si = 0; si < sheets.length; si++) {
    const sh = sheets[si];
    const cells = [];
    let i = records.findIndex((r) => r.off === sh.off);
    if (i < 0) continue;
    let depth = 0;
    for (; i < records.length; i++) {
      const r = records[i];
      if (r.type === 0x0809) { depth++; if (depth > 1) break; continue; }
      if (r.type === 0x000a) break;
      const d = r.data;
      if (r.type === 0x00fd && d.length >= 10) {
        const row = d.readUInt16LE(0), col = d.readUInt16LE(2), isst = d.readUInt32LE(6);
        cells.push({ row: row + 1, col: col + 1, v: sst[isst] ?? `#SST${isst}` });
      } else if (r.type === 0x027e && d.length >= 10) {
        const row = d.readUInt16LE(0), col = d.readUInt16LE(2), rk = d.readInt32LE(6);
        cells.push({ row: row + 1, col: col + 1, v: decodeRK(rk) });
      } else if (r.type === 0x00bd && d.length >= 6) {
        const row = d.readUInt16LE(0), c0 = d.readUInt16LE(2), c1 = d.readUInt16LE(d.length - 2);
        for (let c = c0; c <= c1; c++) {
          const o = 4 + (c - c0) * 6;
          cells.push({ row: row + 1, col: c + 1, v: decodeRK(d.readInt32LE(o + 2)), xf: d.readUInt16LE(o) });
        }
      } else if (r.type === 0x0203 && d.length >= 14) {
        const row = d.readUInt16LE(0), col = d.readUInt16LE(2);
        cells.push({ row: row + 1, col: col + 1, v: d.readDoubleLE(6) });
      } else if (r.type === 0x0006 && d.length >= 20) {
        const row = d.readUInt16LE(0), col = d.readUInt16LE(2);
        const res = d.subarray(6, 14);
        let v;
        if (res[6] === 0xff && res[7] === 0xff) {
          const t = res[0];
          if (t === 0) { // string follows
            const nx = records[i + 1];
            if (nx && nx.type === 0x0207) {
              const cch = nx.data.readUInt16LE(0), gr = nx.data[2];
              v = gr & 1 ? nx.data.toString('utf16le', 3, 3 + cch * 2) : nx.data.toString('latin1', 3, 3 + cch);
            } else v = 'FORMULA_STRING';
          } else if (t === 1) v = Boolean(res[2]);
          else v = '#ERR';
        } else v = res.readDoubleLE(0);
        cells.push({ row: row + 1, col: col + 1, v, formula: true });
      } else if (r.type === 0x0204 && d.length >= 8) {
        const row = d.readUInt16LE(0), col = d.readUInt16LE(2);
        const cch = d.readUInt16LE(6), gr = d[8];
        const v = gr & 1 ? d.toString('utf16le', 9, 9 + cch * 2) : d.toString('latin1', 9, 9 + cch);
        cells.push({ row: row + 1, col: col + 1, v });
      }
    }
    out.push({ name: sh.name, cells });
  }
  return out;
}

if (process.argv[1] && process.argv[1].endsWith('xls_dump.mjs')) {
  const file = process.argv[2];
  const sheets = parseXls(fs.readFileSync(file));
  for (const sh of sheets) {
    console.log('###', sh.name, 'cells', sh.cells.length);
    for (const c of sh.cells) {
      if (c.v === '' || c.v === 0 || c.v === null) continue;
      console.log(`${String.fromCharCode(64 + c.col)}${c.row}: ${c.v}${c.formula ? ' [公式缓存值]' : ''}`);
    }
  }
}
