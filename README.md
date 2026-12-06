# GST Billing Desktop Application (Offline Electron App)

Standalone offline desktop version of the **GST Billing & Weaving Loom Ledger** application built with **Electron**, **Express**, **EJS**, and local **SQLite** (`sql.js`).

## Features
- **100% Offline**: All fonts (`Outfit`, `Plus Jakarta Sans`), icons (`Material Symbols Outlined`), and charts (`Chart.js`) are bundled locally inside `node_modules`.
- **Local SQLite Database**: Stored at `%APPDATA%\gst-billing-desktop\gst_billing.sqlite` with all 15 tables (`users`, `password_reset_tokens`, `sessions`, `customers`, `products`, `invoices`, `invoice_items`, `delivery_sheets`, `delivery_sheet_items`, `payments`, `settings`, `workers`, `stock_registers`, `looms`, `borrows`).
- **Default Login Credentials** (auto-seeded on first run):
  - **Email**: `admin@example.com`
  - **Password**: `admin123`

## Run Locally
```powershell
npm start
```

## Build Windows Installer / Portable `.exe`
```powershell
npm run build
# or portable only:
npm run build:portable
```
The compiled `.exe` will be output to `dist/`.
