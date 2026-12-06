#!/usr/bin/env node
import { findAppDir, patch, restore, status, versionOf, PATCH_VERSION } from '../lib/patcher.mjs';
import { locateKilo, isKiloAppDir } from '../lib/locate.mjs';
import { locateCline, patchCline, restoreCline, clineStatus } from '../lib/cline.mjs';
import { createUi, color } from '../lib/ui.mjs';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const VALUE_FLAGS = ['--app-dir', '--root', '--app', '--cline-exe'];
const cmd = args.find((a, i) => !a.startsWith('-') && !VALUE_FLAGS.includes(args[i - 1])) ?? 'patch';

const HELP = `kilo-latex-patch ${PATCH_VERSION}
Thêm hiển thị công thức LaTeX vào chat Kilo Desktop và Cline (Windows).

Cách dùng:
  kilo-latex-patch [patch]     vá mọi app tìm thấy trên máy (Kilo, Cline)
  kilo-latex-patch status      xem đã vá chưa
  kilo-latex-patch restore     gỡ vá, trả về bản gốc
  kilo-latex-patch patch --dry-run

Tuỳ chọn:
  --app <kilo|cline|all>  chỉ làm với một app (mặc định: all)
  --app-dir <path>        Kilo: chọn một thư mục app-x.y.z cụ thể
  --root <path>           Kilo: thư mục cài (mặc định: tự tìm)
  --cline-exe <path>      Cline: đường dẫn cline-app.exe hoặc thư mục chứa nó
  --close-kilo            tự tắt app (và các tiến trình con) trước khi vá/gỡ

Thoát app trước khi patch/restore. Chạy lại "patch" sau mỗi lần app cập nhật.`;

const started = Date.now();
const secs = () => ((Date.now() - started) / 1000).toFixed(1);

function errorText(err) {
  return ['EPERM', 'EBUSY', 'EACCES'].includes(err.code)
    ? `Windows không cho ghi/đọc ${err.path ?? 'file của app'} (file đang bị khoá). ` +
        'Tắt hẳn app, đợi vài giây rồi chạy lại. Nếu vẫn lỗi, tạm tắt quét virus thời gian thực rồi thử lại.'
    : err.message;
}

// ---------- targets ----------

function kiloTarget(ui, explicit) {
  let appDir;
  if (flag('--app-dir')) {
    appDir = flag('--app-dir');
    if (!isKiloAppDir(appDir)) throw new Error(`${appDir} không phải thư mục Kilo (cần có kilo-desktop.exe và resources\\app.asar).`);
  } else if (flag('--root')) {
    appDir = findAppDir(flag('--root'));
  } else {
    try {
      appDir = locateKilo({ log: (m) => ui.info(m) }).appDir;
    } catch (err) {
      if (explicit) throw err;
      return null;
    }
  }
  const ver = versionOf(appDir);
  return {
    name: 'Kilo',
    label: `Kilo ${ver}`,
    patch: (o) => patch(appDir, o),
    restore: (o) => restore(appDir, o),
    status() {
      const s = status(appDir);
      console.log(`Kilo ${ver}  ${color.dim(s.appDir)}`);
      console.log(`  Trạng thái: ${s.patched ? color.green(`đã vá (bản vá ${s.state?.patchVersion ?? '?'})`) : color.yellow('chưa vá')}`);
      if (!s.exeMatchesAsar) console.log(color.red('  Cảnh báo: mã kiểm tra trong exe không khớp app.asar, Kilo sẽ không mở được.'));
    },
  };
}

function clineTarget(explicit) {
  const found = locateCline({ exe: flag('--cline-exe') });
  if (!found) {
    if (explicit) {
      throw new Error(
        'Không tìm thấy Cline trên máy. Nếu đã cài ở chỗ khác, chỉ đường dẫn:\n  kilo-latex-patch --app cline --cline-exe "D:\\Cline\\cline-app.exe"',
      );
    }
    return null;
  }
  const label = `Cline${found.version ? ` ${found.version}` : ''}`;
  return {
    name: 'Cline',
    label,
    patch: (o) => patchCline(found.exe, { ...o, version: found.version }),
    restore: (o) => restoreCline(found.exe, o),
    status() {
      const s = clineStatus(found.exe);
      console.log(`${label}  ${color.dim(s.exe)}`);
      console.log(`  Trạng thái: ${s.patched ? color.green(`đã vá (bản vá ${s.state?.patchVersion ?? '?'})`) : color.yellow('chưa vá')}`);
    },
  };
}

// ---------- main ----------

if (cmd === 'help' || args.includes('--help') || args.includes('-h')) {
  console.log(HELP);
  process.exit(0);
}
if (!['patch', 'restore', 'status'].includes(cmd)) {
  console.error(`Lệnh không hợp lệ: ${cmd}\n\n${HELP}`);
  process.exit(2);
}
const which = (flag('--app') ?? (flag('--app-dir') || flag('--root') ? 'kilo' : flag('--cline-exe') ? 'cline' : 'all')).toLowerCase();
if (!['kilo', 'cline', 'all'].includes(which)) {
  console.error(`--app phải là kilo, cline hoặc all (nhận: ${which}).`);
  process.exit(2);
}

const ui = createUi();
const targets = [];
let failed = 0;
for (const [name, make] of [
  ['kilo', () => kiloTarget(ui, which === 'kilo')],
  ['cline', () => clineTarget(which === 'cline')],
]) {
  if (which !== 'all' && which !== name) continue;
  try {
    const t = make();
    if (t) targets.push(t);
  } catch (err) {
    failed++;
    console.error(`\n${color.red(`Lỗi: ${errorText(err)}`)}`);
  }
}
if (!targets.length && !failed) {
  console.error(
    `\n${color.red('Lỗi: Không tìm thấy Kilo Desktop hay Cline trên máy.')}\n` +
      'Nếu đã cài ở chỗ khác, chỉ đường dẫn: --app-dir "...\\app-1.0.0" (Kilo) hoặc --cline-exe "...\\cline-app.exe" (Cline).',
  );
  process.exit(1);
}

const opts = { dryRun: args.includes('--dry-run'), closeKilo: args.includes('--close-kilo'), ui };
for (const [i, t] of targets.entries()) {
  if (targets.length > 1 && cmd !== 'status') console.log(`${i ? '\n' : ''}${color.bold(`== ${t.label} ==`)}`);
  try {
    if (cmd === 'status') t.status();
    else if (cmd === 'patch') {
      const r = t.patch(opts);
      if (r.changed) ui.ok(`Đã vá ${t.label} (${secs()} giây).`);
    } else {
      const r = t.restore(opts);
      if (r.changed) ui.ok(`Đã gỡ vá, ${t.label} trở về bản gốc (${secs()} giây).`);
    }
  } catch (err) {
    failed++;
    console.error(`${color.red(`Lỗi (${t.name}): ${errorText(err)}`)}`);
  }
}
process.exit(failed ? 1 : 0);
