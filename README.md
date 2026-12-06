<p align="center"><img src="assets/header.svg" alt="Kilo LaTeX Patch" width="100%"></p>

<p align="center">Hiện công thức LaTeX trong chat Kilo Desktop và Cline (Windows), dùng tạm tới khi Kilo sửa <a href="https://github.com/Kilo-Org/kilo-desktop/issues/70">#70</a>.</p>

<p align="center"><img src="assets/divider.svg" alt="" width="100%"></p>

**Cài**: mở PowerShell rồi dán lệnh này. Tool tự vá mọi app tìm thấy (Kilo, Cline). Mỗi lần app cập nhật thì chạy lại.

```powershell
irm https://raw.githubusercontent.com/QuangquyNguyenvo/kilo-latex-patch/main/install.ps1 | iex
```

**Gỡ**

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/QuangquyNguyenvo/kilo-latex-patch/main/install.ps1))) restore
```

<p align="center"><img src="assets/divider.svg" alt="" width="100%"></p>

<details><summary>Cách hoạt động</summary>

Tool chèn `remark-math` và `rehype-katex` vào bộ hiển thị markdown của Kilo, hỗ trợ `$$…$$`, `\[…\]`, `\(…\)` và `$…$`. Nó cũng cập nhật mã kiểm tra toàn vẹn trong `kilo-desktop.exe`, nên chữ ký số của file exe không còn hợp lệ. App vẫn chạy bình thường khi Smart App Control tắt. Lệnh gỡ trả mọi file về giống hệt bản gốc.

Với Cline (app Tauri), giao diện nằm nén bên trong `cline-app.exe`. Tool chèn KaTeX vào chunk Streamdown của Cline và bật ô `plugins.math` có sẵn, đặt phần dữ liệu mới vào một section riêng trong exe. Chữ ký số của `cline-app.exe` cũng mất hiệu lực; bản gốc được sao lưu ở `kilo-latex-patch\cline-app.exe.orig` cạnh exe để gỡ vá. Chỉ vá một app: thêm `--app kilo` hoặc `--app cline`. Cần Node.js 18 trở lên; nếu máy chưa có, script sẽ hỏi rồi cài giúp.

</details>

<p align="center"><img src="assets/footer.svg" alt="unofficial · MIT · not affiliated with Kilo" width="100%"></p>
