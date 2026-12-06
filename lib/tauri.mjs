// Read and rewrite the frontend assets a Tauri 2 app embeds in its .exe.
//
// tauri-codegen stores the assets as a phf map in .rdata: one 32-byte entry per
// file = (&str path, &[u8] brotli data) = 4 little-endian u64 (ptr, len, ptr, len).
// A phf map cannot gain keys, but an entry's data slice can be pointed anywhere
// in the image. So a patched asset is brotli-compressed into a new PE section
// appended to the exe and its entry is redirected there. The pointer slot
// already has a base relocation, so ASLR keeps working. The Authenticode
// signature no longer matches and is dropped (Windows still runs the exe while
// Smart App Control is off).
import zlib from 'node:zlib';

const SECTION_NAME = '.klp';
const IMAGE_SCN_CNT_INITIALIZED_DATA = 0x40;
const IMAGE_SCN_MEM_READ = 0x40000000;

const align = (n, a) => Math.ceil(n / a) * a;

export function parsePe(buf) {
  if (buf.length < 0x40 || buf.toString('ascii', 0, 2) !== 'MZ') throw new Error('không phải file exe');
  const pe = buf.readUInt32LE(0x3c);
  if (buf.toString('ascii', pe, pe + 4) !== 'PE\0\0') throw new Error('không phải file exe (thiếu PE header)');
  const opt = pe + 24;
  if (buf.readUInt16LE(opt) !== 0x20b) throw new Error('chỉ hỗ trợ exe 64-bit');
  const nsec = buf.readUInt16LE(pe + 6);
  const optSize = buf.readUInt16LE(pe + 20);
  const secTable = opt + optSize;
  const sections = [];
  for (let i = 0; i < nsec; i++) {
    const s = secTable + i * 40;
    sections.push({
      name: buf.toString('ascii', s, s + 8).replace(/\0+$/, ''),
      vsize: buf.readUInt32LE(s + 8),
      rva: buf.readUInt32LE(s + 12),
      rawSize: buf.readUInt32LE(s + 16),
      raw: buf.readUInt32LE(s + 20),
    });
  }
  const dd = opt + 112;
  return {
    pe,
    opt,
    secTable,
    sections,
    imageBase: buf.readBigUInt64LE(opt + 24),
    sectionAlign: buf.readUInt32LE(opt + 32),
    fileAlign: buf.readUInt32LE(opt + 36),
    sizeOfHeaders: buf.readUInt32LE(opt + 60),
    checksumAt: opt + 64,
    securityDirAt: dd + 4 * 8,
    certOffset: buf.readUInt32LE(dd + 32),
    certSize: buf.readUInt32LE(dd + 36),
  };
}

function vaToOffset(pe, va) {
  const rva = Number(va - pe.imageBase);
  for (const s of pe.sections) {
    if (rva >= s.rva && rva < s.rva + Math.min(s.vsize, s.rawSize)) return rva - s.rva + s.raw;
  }
  return -1;
}

// Every embedded asset: { entryAt, path, dataAt, size }.
export function listAssets(buf, pe = parsePe(buf)) {
  const rdata = pe.sections.find((s) => s.name === '.rdata');
  if (!rdata) throw new Error('exe không có section .rdata');
  const lo = pe.imageBase + BigInt(Math.min(...pe.sections.map((s) => s.rva)));
  const hi = pe.imageBase + BigInt(Math.max(...pe.sections.map((s) => s.rva + Math.max(s.vsize, s.rawSize))));
  const out = [];
  for (let o = rdata.raw; o + 32 <= rdata.raw + rdata.rawSize; o += 8) {
    const sp = buf.readBigUInt64LE(o);
    if (sp < lo || sp >= hi) continue;
    const sl = buf.readBigUInt64LE(o + 8);
    if (sl < 2n || sl > 512n) continue;
    const so = vaToOffset(pe, sp);
    if (so < 0 || buf[so] !== 0x2f) continue; // "/"
    const p = buf.toString('latin1', so, so + Number(sl));
    if (!/^\/[\w./@~+-]+$/.test(p)) continue;
    const dp = buf.readBigUInt64LE(o + 16);
    const dl = buf.readBigUInt64LE(o + 24);
    if (dp < lo || dp >= hi || dl === 0n || dl > 64_000_000n) continue;
    const dataAt = vaToOffset(pe, dp);
    if (dataAt < 0 || dataAt + Number(dl) > buf.length) continue;
    out.push({ entryAt: o, path: p, dataAt, size: Number(dl) });
  }
  return out;
}

export function readAsset(buf, asset) {
  return zlib.brotliDecompressSync(buf.subarray(asset.dataAt, asset.dataAt + asset.size));
}

export function compress(data) {
  return zlib.brotliCompressSync(data, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
      [zlib.constants.BROTLI_PARAM_SIZE_HINT]: data.length,
      [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
    },
  });
}

// PE checksum (same algorithm as imagehlp CheckSumMappedFile).
function peChecksum(buf, checksumAt) {
  let sum = 0;
  const len = buf.length;
  for (let i = 0; i < len; i += 2) {
    if (i === checksumAt || i === checksumAt + 2) continue;
    const w = i + 1 < len ? buf.readUInt16LE(i) : buf[i];
    sum += w;
    sum = (sum & 0xffff) + (sum >>> 16);
  }
  sum = (sum & 0xffff) + (sum >>> 16);
  return (sum + len) >>> 0;
}

// Returns a new exe buffer where each { asset, data } points at `data`
// (uncompressed; it is brotli-compressed here) inside a new section.
export function rewriteAssets(buf, replacements) {
  const pe = parsePe(buf);
  if (pe.sections.some((s) => s.name === SECTION_NAME)) throw new Error('exe đã có section của bản vá');
  if (pe.secTable + (pe.sections.length + 1) * 40 > pe.sizeOfHeaders) throw new Error('exe không còn chỗ thêm section');

  // Drop the signature (always the last thing in the file) and any overlay.
  const lastRawEnd = Math.max(...pe.sections.map((s) => s.raw + s.rawSize));
  if (pe.certOffset && pe.certOffset < lastRawEnd) throw new Error('vị trí chữ ký số trong exe không như mong đợi');
  const keep = lastRawEnd;
  if (!pe.certOffset && buf.length > keep) throw new Error('exe có dữ liệu lạ ở cuối file; dừng lại');

  const blobs = replacements.map((r) => compress(r.data));
  const sectionData = Buffer.concat(blobs.map((b) => Buffer.concat([b, Buffer.alloc(align(b.length, 16) - b.length)])));
  const rawStart = align(keep, pe.fileAlign);
  const rawSize = align(sectionData.length, pe.fileAlign);
  const last = pe.sections.reduce((a, s) => (s.rva > a.rva ? s : a));
  const rva = align(last.rva + Math.max(last.vsize, last.rawSize), pe.sectionAlign);

  const out = Buffer.alloc(rawStart + rawSize);
  buf.copy(out, 0, 0, keep);
  sectionData.copy(out, rawStart);

  // Section header.
  const sh = pe.secTable + pe.sections.length * 40;
  out.fill(0, sh, sh + 40);
  out.write(SECTION_NAME, sh, 'ascii');
  out.writeUInt32LE(sectionData.length, sh + 8);
  out.writeUInt32LE(rva, sh + 12);
  out.writeUInt32LE(rawSize, sh + 16);
  out.writeUInt32LE(rawStart, sh + 20);
  out.writeUInt32LE((IMAGE_SCN_CNT_INITIALIZED_DATA | IMAGE_SCN_MEM_READ) >>> 0, sh + 36);
  out.writeUInt16LE(pe.sections.length + 1, pe.pe + 6);
  out.writeUInt32LE(align(rva + sectionData.length, pe.sectionAlign), pe.opt + 56); // SizeOfImage

  // Redirect the asset entries.
  let at = 0;
  replacements.forEach((r, i) => {
    out.writeBigUInt64LE(pe.imageBase + BigInt(rva + at), r.asset.entryAt + 16);
    out.writeBigUInt64LE(BigInt(blobs[i].length), r.asset.entryAt + 24);
    at += align(blobs[i].length, 16);
  });

  out.writeUInt32LE(0, pe.securityDirAt);
  out.writeUInt32LE(0, pe.securityDirAt + 4);
  out.writeUInt32LE(peChecksum(out, pe.checksumAt), pe.checksumAt);
  return out;
}
