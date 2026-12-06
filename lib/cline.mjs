// LaTeX for the Cline desktop app (Tauri 2, Windows).
//
// Cline's chat is rendered by Streamdown, whose `plugins.math` slot Cline leaves
// empty. The patch prepends dist/cline-math.js (remark-math + rehype-katex +
// CSS) to the Streamdown chunk embedded in cline-app.exe and fills that slot.
// The original exe is kept next to it, so restore is a byte-exact copy back.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parsePe, listAssets, readAsset, rewriteAssets } from './tauri.mjs';
import { createUi } from './ui.mjs';
import { kiloProcesses, closeKilo, assertWritable, renameRetry, removeQuiet, withRetry } from './winfs.mjs';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUNDLE = path.join(PKG_ROOT, 'dist', 'cline-math.js');
const EXE_NAME = 'cline-app.exe';
const STATE_DIR = 'kilo-latex-patch';
export const CLINE_MARKER = '/*kilo-latex-patch:cline*/';
const PATCH_VERSION = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version;

const ID = '[\\w$]+';
// <Streamdown ... plugins:x, ... children:e}> inside Cline's MemoizedMarkdown.
const STREAMDOWN_PROPS = /\.Streamdown,\{([^{}]*)\}/g;
const PLUGINS = new RegExp(`(^|,)plugins:(${ID})(?=,|$)`);
const CHILDREN = new RegExp(`(^|,)children:(${ID})(?=,|$)`);

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

// ---------- locating ----------

function registryInstalls() {
  if (process.platform !== 'win32') return [];
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
Get-Process -Name 'cline-app' | ForEach-Object { "exe|$($_.Path)|" }
$keys = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
        'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
        'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
Get-ItemProperty $keys | Where-Object { $_.DisplayName -match '^cline' } | ForEach-Object { "reg|$($_.InstallLocation)|$($_.DisplayVersion)"; "reg|$($_.DisplayIcon)|$($_.DisplayVersion)" }
$shell = New-Object -ComObject WScript.Shell
$dirs = [Environment]::GetFolderPath('StartMenu'), [Environment]::GetFolderPath('CommonStartMenu'),
        [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('CommonDesktopDirectory')
Get-ChildItem $dirs -Recurse -Filter '*.lnk' | Where-Object { $_.BaseName -match 'cline' } | ForEach-Object { "lnk|$($shell.CreateShortcut($_.FullName).TargetPath)|" }
`;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30000,
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.trim().split('|'))
      .filter((p) => p.length === 3 && p[1])
      .map(([, p, version]) => ({ p: p.replace(/^"|"$/g, '').replace(/,\d+$/, '').trim(), version: version || null }));
  } catch {
    return [];
  }
}

function exeIn(candidate) {
  if (!candidate) return null;
  if (isFile(candidate)) return path.basename(candidate).toLowerCase() === EXE_NAME ? candidate : exeIn(path.dirname(candidate));
  const exe = path.join(candidate, EXE_NAME);
  return isFile(exe) ? exe : null;
}

// Returns { exe, version } or null.
export function locateCline({ exe } = {}) {
  if (exe) {
    const found = exeIn(exe);
    if (!found) throw new Error(`Không thấy ${EXE_NAME} ở ${exe}.`);
    return { exe: path.resolve(found), version: null };
  }
  const env = process.env;
  const defaults = [
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Cline'),
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Cline'),
    env.ProgramFiles && path.join(env.ProgramFiles, 'Cline'),
  ].filter(Boolean);
  const cands = [...registryInstalls(), ...defaults.map((p) => ({ p, version: null }))].map((c) => ({
    ...c,
    exe: exeIn(c.p) && path.resolve(exeIn(c.p)),
  }));
  const hit = cands.find((c) => c.exe);
  if (!hit) return null;
  const version = cands.find((c) => c.exe === hit.exe && c.version)?.version ?? null;
  return { exe: hit.exe, version };
}

function pathsFor(exe) {
  const dir = path.dirname(exe);
  const stateDir = path.join(dir, STATE_DIR);
  return {
    exe,
    dir,
    stateDir,
    stateFile: path.join(stateDir, 'cline-state.json'),
    backup: path.join(stateDir, `${EXE_NAME}.orig`),
    tmp: `${exe}.kilo-latex.tmp`,
  };
}

// ---------- inspecting the exe ----------

function findStreamdownChunk(buf) {
  const assets = listAssets(buf).filter((a) => a.path.endsWith('.js'));
  if (!assets.length) throw new Error(`Không đọc được giao diện nhúng trong ${EXE_NAME} (Cline đã đổi cách đóng gói).`);
  const hits = [];
  for (const a of assets) {
    let code;
    try {
      code = readAsset(buf, a).toString('utf8');
    } catch {
      continue;
    }
    if (code.includes('.Streamdown,{') || code.includes(CLINE_MARKER)) hits.push({ asset: a, code });
  }
  if (hits.length !== 1) {
    throw new Error(`Tìm thấy ${hits.length} chỗ hiển thị chat trong ${EXE_NAME} (cần đúng 1). Cline đã đổi giao diện; bản vá cần cập nhật.`);
  }
  return hits[0];
}

export function patchChunk(code, bundle) {
  if (code.includes(CLINE_MARKER)) throw new Error('chunk already patched');
  let n = 0;
  const out = code.replace(STREAMDOWN_PROPS, (m, props) => {
    if (!PLUGINS.test(props) || !CHILDREN.test(props)) return m;
    n++;
    const next = props
      .replace(PLUGINS, (_m, sep, id) => `${sep}plugins:(globalThis.__klpPlugins?globalThis.__klpPlugins(${id}):${id})`)
      .replace(CHILDREN, (_m, sep, id) => `${sep}children:(globalThis.__klpPre?globalThis.__klpPre(${id}):${id})`);
    return `.Streamdown,{${next}}`;
  });
  if (n !== 1) throw new Error(`Không tìm thấy đúng chỗ gọi Streamdown (thấy ${n}). Cline đã đổi giao diện; bản vá cần cập nhật.`);
  return `${CLINE_MARKER}${bundle.trim()}\n${out}`;
}

export function clineStatus(exe) {
  const p = pathsFor(exe);
  const buf = withRetry(exe, () => fs.readFileSync(exe));
  const { asset, code } = findStreamdownChunk(buf);
  const state = isFile(p.stateFile) ? JSON.parse(fs.readFileSync(p.stateFile, 'utf8')) : null;
  return { ...p, patched: code.includes(CLINE_MARKER), state, chunk: asset.path, hash: sha256(buf) };
}

// ---------- patch / restore ----------

function ensureClosed(dir, closeIt, ui) {
  if (closeIt) {
    const n = closeKilo(dir, { label: 'Cline' });
    if (n) ui.info(`Đã tắt ${n} tiến trình của Cline.`);
  } else if (kiloProcesses(dir).length) {
    throw new Error('Cline đang mở. Thoát hẳn Cline (kể cả icon ở khay hệ thống) rồi chạy lại, hoặc thêm --close-kilo.');
  }
}

export function patchCline(exe, { version = null, dryRun = false, closeKilo: closeIt = false, ui = createUi() } = {}) {
  if (!isFile(BUNDLE)) throw new Error('Thiếu dist/cline-math.js. Chạy `npm run build` trong thư mục gói trước.');
  const p = pathsFor(exe);
  ui.begin(4);

  ui.step(1, `Kiểm tra Cline${version ? ` ${version}` : ''}`);
  const buf = withRetry(exe, () => fs.readFileSync(exe));
  parsePe(buf);
  const { asset, code } = findStreamdownChunk(buf);
  if (code.includes(CLINE_MARKER)) {
    ui.info('Bản này đã được vá rồi, không cần làm gì.');
    return { changed: false, already: true };
  }
  if (!dryRun) {
    ensureClosed(p.dir, closeIt, ui);
    removeQuiet(p.tmp);
    assertWritable(exe);
  }

  ui.step(2, 'Chèn bộ hiển thị LaTeX (KaTeX) vào giao diện chat');
  const patched = Buffer.from(patchChunk(code, fs.readFileSync(BUNDLE, 'utf8')), 'utf8');
  const out = rewriteAssets(buf, [{ asset, data: patched }]);
  const check = findStreamdownChunk(out);
  if (check.asset.path !== asset.path || !readAsset(out, check.asset).equals(patched)) {
    throw new Error(`File ${EXE_NAME} mới không khớp khi kiểm tra lại. Đã huỷ, Cline giữ nguyên.`);
  }
  if (dryRun) {
    ui.info(`Chạy thử: sẽ sửa ${asset.path} (+${Math.round((out.length - buf.length) / 1024)} KB). Chưa ghi gì.`);
    return { changed: false };
  }

  ui.step(3, `Sao lưu ${EXE_NAME} gốc`);
  fs.mkdirSync(p.stateDir, { recursive: true });
  fs.writeFileSync(p.backup, buf);
  const state = {
    patchVersion: PATCH_VERSION,
    patchedAt: new Date().toISOString(),
    clineVersion: version,
    chunk: asset.path,
    original: { sha256: sha256(buf), size: buf.length },
    patched: { sha256: sha256(out), size: out.length },
  };
  fs.writeFileSync(p.stateFile, JSON.stringify(state, null, 2));

  ui.step(4, `Thay ${EXE_NAME}`);
  try {
    fs.writeFileSync(p.tmp, out);
    if (sha256(fs.readFileSync(p.tmp)) !== state.patched.sha256) throw new Error(`Ghi ${EXE_NAME} mới không thành công.`);
    renameRetry(p.tmp, exe);
  } catch (err) {
    removeQuiet(p.tmp);
    fs.rmSync(p.stateDir, { recursive: true, force: true });
    throw err;
  }
  return { changed: true };
}

export function restoreCline(exe, { closeKilo: closeIt = false, ui = createUi() } = {}) {
  const p = pathsFor(exe);
  ui.begin(2);
  ui.step(1, 'Kiểm tra Cline');
  if (!isFile(p.stateFile)) {
    ui.info('Cline chưa được vá, không có gì để gỡ.');
    return { changed: false, already: true };
  }
  const state = JSON.parse(fs.readFileSync(p.stateFile, 'utf8'));
  const cur = sha256(withRetry(exe, () => fs.readFileSync(exe)));
  if (cur !== state.patched.sha256) {
    // Cline was updated/reinstalled since: the exe is not ours any more.
    ui.info(`${EXE_NAME} không còn là bản đã vá (có thể Cline đã cập nhật). Chỉ xoá file sao lưu cũ.`);
    fs.rmSync(p.stateDir, { recursive: true, force: true });
    return { changed: false, already: true };
  }
  const orig = fs.readFileSync(p.backup);
  if (sha256(orig) !== state.original.sha256) throw new Error('File sao lưu cline-app.exe bị hỏng; không gỡ được. Cài lại Cline để khôi phục.');
  ensureClosed(p.dir, closeIt, ui);
  removeQuiet(p.tmp);
  assertWritable(exe);

  ui.step(2, `Khôi phục ${EXE_NAME} gốc`);
  try {
    fs.writeFileSync(p.tmp, orig);
    renameRetry(p.tmp, exe);
  } catch (err) {
    removeQuiet(p.tmp);
    throw err;
  }
  fs.rmSync(p.stateDir, { recursive: true, force: true });
  return { changed: true };
}
