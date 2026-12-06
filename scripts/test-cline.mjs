// Checks the Cline chunk patch and the Tauri exe asset rewrite on a synthetic
// PE, without needing Cline installed.
import zlib from 'node:zlib';
import { patchChunk, CLINE_MARKER } from '../lib/cline.mjs';
import { listAssets, readAsset, rewriteAssets, parsePe } from '../lib/tauri.mjs';

let failed = 0;
const check = (name, ok, extra = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? `: ${extra}` : ''}`);
};

// ---------- chunk patch ----------
const chunk =
  'let x={cjk:a.cjk,code:r.markdownCodeHighlighter};' +
  '(0,t.jsx)(c.Streamdown,{allowedTags:h?S:void 0,className:(0,d.cn)("cline-markdown",n),components:h?C:k,' +
  'mode:i?"streaming":"static",plugins:x,remarkPlugins:h,children:e})';
const out = patchChunk(chunk, '/*bundle*/');
check('marker + bundle prepended', out.startsWith(`${CLINE_MARKER}/*bundle*/\n`));
check('plugins wrapped', out.includes('plugins:(globalThis.__klpPlugins?globalThis.__klpPlugins(x):x)'));
check('children wrapped', out.includes('children:(globalThis.__klpPre?globalThis.__klpPre(e):e)'));
check('remarkPlugins untouched', out.includes(',remarkPlugins:h,'));
let threw = false;
try {
  patchChunk(out, '');
} catch {
  threw = true;
}
check('refuses double patch', threw);
threw = false;
try {
  patchChunk('(0,t.jsx)(c.Streamdown,{children:e})', '');
} catch {
  threw = true;
}
check('refuses unknown shape', threw);

// ---------- synthetic Tauri exe ----------
// Minimal PE32+: headers (0x400) + .rdata (0x400) with one asset entry.
function makeExe() {
  const imageBase = 0x140000000n;
  const buf = Buffer.alloc(0x800);
  buf.write('MZ', 0, 'ascii');
  buf.writeUInt32LE(0x80, 0x3c);
  buf.write('PE\0\0', 0x80, 'ascii');
  const coff = 0x84;
  buf.writeUInt16LE(0x8664, coff);
  buf.writeUInt16LE(1, coff + 2); // sections
  buf.writeUInt16LE(240, coff + 16); // optional header size
  const opt = 0x98;
  buf.writeUInt16LE(0x20b, opt);
  buf.writeBigUInt64LE(imageBase, opt + 24);
  buf.writeUInt32LE(0x1000, opt + 32);
  buf.writeUInt32LE(0x200, opt + 36);
  buf.writeUInt32LE(0x2000, opt + 56);
  buf.writeUInt32LE(0x400, opt + 60);
  const sh = opt + 240;
  buf.write('.rdata', sh, 'ascii');
  buf.writeUInt32LE(0x400, sh + 8);
  buf.writeUInt32LE(0x1000, sh + 12);
  buf.writeUInt32LE(0x400, sh + 16);
  buf.writeUInt32LE(0x400, sh + 20);
  // .rdata layout: [0] entry, [0x40] path string, [0x80] data
  const name = '/_next/a.js';
  const data = zlib.brotliCompressSync(Buffer.from('console.log(1)'));
  buf.write(name, 0x440, 'latin1');
  data.copy(buf, 0x480);
  buf.writeBigUInt64LE(imageBase + 0x1040n, 0x400);
  buf.writeBigUInt64LE(BigInt(name.length), 0x408);
  buf.writeBigUInt64LE(imageBase + 0x1080n, 0x410);
  buf.writeBigUInt64LE(BigInt(data.length), 0x418);
  return buf;
}
const exe = makeExe();
const assets = listAssets(exe);
check('finds asset', assets.length === 1 && assets[0].path === '/_next/a.js', JSON.stringify(assets.map((a) => a.path)));
check('reads asset', readAsset(exe, assets[0]).toString() === 'console.log(1)');
const big = Buffer.from('x'.repeat(100000));
const patched = rewriteAssets(exe, [{ asset: assets[0], data: big }]);
const pe = parsePe(patched);
check('new section added', pe.sections.length === 2 && pe.sections[1].name === '.klp');
const after = listAssets(patched);
check('asset redirected', after.length === 1 && readAsset(patched, after[0]).equals(big));
check('original data kept', patched.subarray(0, 0x400).equals(exe.subarray(0, 0x400)) === false && patched.subarray(0x440, 0x800).equals(exe.subarray(0x440, 0x800)));

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log('\nall passed');
