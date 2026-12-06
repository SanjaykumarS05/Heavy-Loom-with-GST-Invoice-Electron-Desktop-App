// Local SQLite schema matching all Laravel migrations identically

const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  business_name TEXT,
  role TEXT NOT NULL DEFAULT 'admin',
  trial_started_at TEXT,
  plan TEXT NOT NULL DEFAULT 'trial',
  trial_days INTEGER NOT NULL DEFAULT 14,
  active INTEGER NOT NULL DEFAULT 1,
  allowed_navs TEXT,
  email_otp TEXT,
  otp_expires_at TEXT,
  is_verified INTEGER NOT NULL DEFAULT 0,
  email_verified_at TEXT,
  password TEXT NOT NULL,
  remember_token TEXT,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  email TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER,
  ip_address TEXT,
  user_agent TEXT,
  payload TEXT NOT NULL,
  last_activity INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_last_activity ON sessions(last_activity);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  gstin TEXT,
  address TEXT,
  state TEXT,
  state_code TEXT,
  balance REAL NOT NULL DEFAULT 0.00,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT NOT NULL DEFAULT 'Kgs',
  price REAL NOT NULL DEFAULT 0.00,
  tax_rate REAL NOT NULL DEFAULT 12.00,
  stock REAL NOT NULL DEFAULT 0.00,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invoice_number TEXT NOT NULL,
  invoice_date TEXT NOT NULL,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL,
  customer_phone TEXT,
  customer_address TEXT,
  customer_gstin TEXT,
  customer_state TEXT,
  customer_state_code TEXT,
  supply_type TEXT NOT NULL DEFAULT 'intra',
  e_way_bill_no TEXT,
  delivery_note TEXT,
  reference_no_date TEXT,
  other_references TEXT,
  buyers_order_no TEXT,
  buyers_order_date TEXT,
  dispatch_doc_no TEXT,
  delivery_note_date TEXT,
  dispatched_through TEXT,
  destination TEXT,
  terms_of_delivery TEXT,
  subtotal REAL NOT NULL DEFAULT 0.00,
  taxable_amount REAL NOT NULL DEFAULT 0.00,
  cgst_amount REAL NOT NULL DEFAULT 0.00,
  sgst_amount REAL NOT NULL DEFAULT 0.00,
  igst_amount REAL NOT NULL DEFAULT 0.00,
  discount_amount REAL NOT NULL DEFAULT 0.00,
  round_off REAL NOT NULL DEFAULT 0.00,
  grand_total REAL NOT NULL DEFAULT 0.00,
  paid_amount REAL NOT NULL DEFAULT 0.00,
  status TEXT NOT NULL DEFAULT 'unpaid',
  payment_mode TEXT,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_invoices_invoice_number ON invoices(invoice_number);

CREATE TABLE IF NOT EXISTS invoice_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  product_name TEXT NOT NULL,
  hsn_code TEXT,
  unit TEXT NOT NULL DEFAULT 'Kgs',
  quantity REAL NOT NULL DEFAULT 1.00,
  rate REAL NOT NULL DEFAULT 0.00,
  tax_rate REAL NOT NULL DEFAULT 12.00,
  taxable_amount REAL NOT NULL DEFAULT 0.00,
  cgst_amount REAL NOT NULL DEFAULT 0.00,
  sgst_amount REAL NOT NULL DEFAULT 0.00,
  igst_amount REAL NOT NULL DEFAULT 0.00,
  total_amount REAL NOT NULL DEFAULT 0.00,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS delivery_sheets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sheet_number TEXT NOT NULL,
  sheet_date TEXT NOT NULL,
  driver_name TEXT,
  vehicle_number TEXT,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS delivery_sheet_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_sheet_id INTEGER NOT NULL REFERENCES delivery_sheets(id) ON DELETE CASCADE,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
  invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
  payment_number TEXT,
  payment_date TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0.00,
  payment_mode TEXT NOT NULL DEFAULT 'cash',
  reference_number TEXT,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  profile_name TEXT,
  profile_email TEXT,
  profile_gstin TEXT,
  profile_phone TEXT,
  profile_state TEXT,
  profile_state_code TEXT,
  profile_address TEXT,
  profile_bank_name TEXT,
  profile_account_no TEXT,
  profile_branch_name TEXT,
  profile_ifsc TEXT,
  profile_declaration TEXT,
  profile_signatory TEXT,
  profile_signature_data TEXT,
  default_tax_rate REAL NOT NULL DEFAULT 12.00,
  invoice_prefix TEXT NOT NULL DEFAULT 'GST',
  invoice_start_value INTEGER NOT NULL DEFAULT 1,
  composition_valid_days INTEGER NOT NULL DEFAULT 30,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS workers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phone TEXT,
  address TEXT,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS stock_registers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  worker_id INTEGER REFERENCES workers(id) ON DELETE SET NULL,
  entry_date TEXT NOT NULL,
  item_name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'in' CHECK(type IN ('in', 'out')),
  details TEXT,
  qty_in REAL NOT NULL DEFAULT 0,
  qty_out REAL NOT NULL DEFAULT 0,
  balance_qty REAL NOT NULL DEFAULT 0,
  conversion_notes TEXT,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS looms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  worker_id INTEGER REFERENCES workers(id) ON DELETE SET NULL,
  entry_date TEXT NOT NULL,
  details TEXT,
  type TEXT NOT NULL DEFAULT 'in' CHECK(type IN ('in', 'out')),
  qty_in REAL NOT NULL DEFAULT 0,
  qty_out REAL NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS borrows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  worker_id INTEGER NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  entry_date TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'given',
  amount REAL NOT NULL DEFAULT 0,
  notes TEXT,
  created_at TEXT,
  updated_at TEXT
);
`;

module.exports = { SCHEMA_SQL };
