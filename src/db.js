const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const bcrypt = require('bcryptjs');
const { SCHEMA_SQL } = require('./schema');

let SQL = null;
let db = null;
let dbFilePath = null;
let inTransaction = false;
let deferredMode = false;

function nowIso() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

async function ensureSqlEngine() {
  if (!SQL) {
    const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
    SQL = await initSqlJs({
      locateFile: () => wasmPath,
    });
  }
  return SQL;
}

function persist() {
  if (!db || !dbFilePath || inTransaction || deferredMode) return;
  const data = db.export();
  const dir = path.dirname(dbFilePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${dbFilePath}.tmp`;
  fs.writeFileSync(tmpPath, Buffer.from(data));
  fs.renameSync(tmpPath, dbFilePath);
}

function closeCurrentDb() {
  if (db) {
    try {
      db.close();
    } catch (_) {
      // ignore close errors
    }
    db = null;
  }
}

const MIGRATION_COLUMNS = {
  users: [
    ['business_name', 'TEXT'],
    ['role', "TEXT NOT NULL DEFAULT 'admin'"],
    ['trial_started_at', 'TEXT'],
    ['plan', "TEXT NOT NULL DEFAULT 'trial'"],
    ['trial_days', 'INTEGER NOT NULL DEFAULT 14'],
    ['active', 'INTEGER NOT NULL DEFAULT 1'],
    ['allowed_navs', 'TEXT'],
    ['email_otp', 'TEXT'],
    ['otp_expires_at', 'TEXT'],
    ['is_verified', 'INTEGER NOT NULL DEFAULT 0'],
    ['email_verified_at', 'TEXT'],
    ['remember_token', 'TEXT'],
  ],
  settings: [
    ['profile_signature_data', 'TEXT'],
    ['default_tax_rate', 'REAL NOT NULL DEFAULT 12.00'],
    ['invoice_prefix', "TEXT NOT NULL DEFAULT 'GST'"],
    ['invoice_start_value', 'INTEGER NOT NULL DEFAULT 1'],
    ['composition_valid_days', 'INTEGER NOT NULL DEFAULT 30'],
  ],
  invoices: [
    ['e_way_bill_no', 'TEXT'],
    ['delivery_note', 'TEXT'],
    ['reference_no_date', 'TEXT'],
    ['other_references', 'TEXT'],
    ['buyers_order_no', 'TEXT'],
    ['buyers_order_date', 'TEXT'],
    ['dispatch_doc_no', 'TEXT'],
    ['delivery_note_date', 'TEXT'],
    ['dispatched_through', 'TEXT'],
    ['destination', 'TEXT'],
    ['terms_of_delivery', 'TEXT'],
    ['discount_amount', 'REAL NOT NULL DEFAULT 0.00'],
    ['round_off', 'REAL NOT NULL DEFAULT 0.00'],
    ['paid_amount', 'REAL NOT NULL DEFAULT 0.00'],
    ['status', "TEXT NOT NULL DEFAULT 'unpaid'"],
    ['payment_mode', 'TEXT'],
    ['notes', 'TEXT'],
  ],
  stock_registers: [
    ['conversion_notes', 'TEXT'],
  ],
};

function ensureSchemaMigrations(targetDb) {
  if (!targetDb) return;
  for (const [tableName, columns] of Object.entries(MIGRATION_COLUMNS)) {
    const stmt = targetDb.prepare(`PRAGMA table_info(${tableName})`);
    const existingCols = new Set();
    try {
      while (stmt.step()) {
        const row = stmt.getAsObject();
        if (row && row.name) existingCols.add(row.name);
      }
    } finally {
      stmt.free();
    }
    if (existingCols.size === 0) continue;
    for (const [colName, colDef] of columns) {
      if (!existingCols.has(colName)) {
        targetDb.run(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef}`);
      }
    }
  }
}

async function initDatabase(targetDbPath) {
  dbFilePath = targetDbPath;
  deferredMode = false;
  inTransaction = false;
  const dir = path.dirname(dbFilePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  await ensureSqlEngine();
  closeCurrentDb();

  if (fs.existsSync(dbFilePath) && fs.statSync(dbFilePath).size > 0) {
    const buffer = fs.readFileSync(dbFilePath);
    db = new SQL.Database(buffer);
  } else {
    db = new SQL.Database();
  }

  db.run(SCHEMA_SQL);
  ensureSchemaMigrations(db);
  seedDefaultData();
  persist();
  return db;
}

async function initDeferredSessionDb(targetDbPath) {
  dbFilePath = targetDbPath;
  deferredMode = true;
  inTransaction = false;
  await ensureSqlEngine();
  closeCurrentDb();

  db = new SQL.Database();
  db.run(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER,
      ip_address TEXT,
      user_agent TEXT,
      payload TEXT NOT NULL,
      last_activity INTEGER NOT NULL
    );
  `);
  return db;
}

async function inspectDatabaseFile(targetDbPath) {
  if (!targetDbPath || !fs.existsSync(targetDbPath)) {
    return { exists: false };
  }
  const stat = fs.statSync(targetDbPath);
  if (stat.size === 0) {
    return { exists: false };
  }

  const baseInfo = {
    exists: true,
    valid: false,
    size: stat.size,
    modifiedAt: new Date(stat.mtimeMs).toLocaleString(),
    businessName: null,
    userEmail: null,
    counts: { invoices: 0, customers: 0, products: 0, workers: 0 },
  };

  let tempDb = null;
  try {
    await ensureSqlEngine();
    const buffer = fs.readFileSync(targetDbPath);
    if (buffer.length < 100 || buffer.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0') {
      return { ...baseInfo, error: 'Not a valid SQLite database file.' };
    }

    tempDb = new SQL.Database(new Uint8Array(buffer));
    const tableStmt = tempDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'");
    const tables = new Set();
    try {
      while (tableStmt.step()) {
        const row = tableStmt.getAsObject();
        if (row && row.name) tables.add(row.name);
      }
    } finally {
      tableStmt.free();
    }

    if (!tables.has('users') || !tables.has('settings')) {
      return { ...baseInfo, error: 'Database is missing GST Billing tables.' };
    }

    const readOne = (sql) => {
      try {
        const s = tempDb.prepare(sql);
        try {
          return s.step() ? s.getAsObject() : null;
        } finally {
          s.free();
        }
      } catch (_) {
        return null;
      }
    };

    const userRow =
      readOne('SELECT email, name, business_name FROM users ORDER BY active DESC, id ASC LIMIT 1') ||
      readOne('SELECT * FROM users LIMIT 1');
    const settingRow = readOne('SELECT * FROM settings ORDER BY id ASC LIMIT 1');
    const countTable = (tbl) => {
      if (!tables.has(tbl)) return 0;
      const r = readOne(`SELECT COUNT(*) AS cnt FROM ${tbl}`);
      return r ? Number(r.cnt || 0) : 0;
    };

    return {
      ...baseInfo,
      valid: true,
      businessName: (settingRow && settingRow.profile_name) || (userRow && (userRow.business_name || userRow.name)) || null,
      userEmail: (userRow && userRow.email) || null,
      counts: {
        invoices: countTable('invoices'),
        customers: countTable('customers'),
        products: countTable('products'),
        workers: countTable('workers'),
      },
    };
  } catch (err) {
    return { ...baseInfo, error: err.message };
  } finally {
    if (tempDb) {
      try {
        tempDb.close();
      } catch (_) {
        // ignore
      }
    }
  }
}

async function activateExistingDatabase() {
  if (!dbFilePath || !fs.existsSync(dbFilePath) || fs.statSync(dbFilePath).size === 0) {
    throw new Error('No existing database file found to restore.');
  }
  const info = await inspectDatabaseFile(dbFilePath);
  if (!info.valid) {
    throw new Error(info.error || 'Existing database file is invalid or corrupted.');
  }
  await initDatabase(dbFilePath);
  run('DELETE FROM sessions');
  return info;
}

async function resetToNewDatabase() {
  if (!dbFilePath) {
    throw new Error('Database path is not configured.');
  }
  deferredMode = false;
  inTransaction = false;
  await ensureSqlEngine();
  closeCurrentDb();

  const tmpPath = `${dbFilePath}.tmp`;
  if (fs.existsSync(tmpPath)) {
    fs.unlinkSync(tmpPath);
  }
  if (fs.existsSync(dbFilePath)) {
    fs.unlinkSync(dbFilePath);
  }

  db = new SQL.Database();
  db.run(SCHEMA_SQL);
  seedDefaultData();
  persist();
  return db;
}

function all(sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    return rows;
  } finally {
    stmt.free();
  }
}

function get(sql, params = []) {
  const rows = all(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

function run(sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.run(params);
  } finally {
    stmt.free();
  }
  const lastRow = get('SELECT last_insert_rowid() AS id');
  const changesRow = get('SELECT changes() AS changes');
  persist();
  return {
    lastInsertRowid: lastRow ? lastRow.id : 0,
    changes: changesRow ? changesRow.changes : 0,
  };
}

function transaction(fn) {
  if (inTransaction) {
    return fn();
  }
  inTransaction = true;
  db.run('BEGIN TRANSACTION');
  try {
    const result = fn();
    db.run('COMMIT');
    inTransaction = false;
    persist();
    return result;
  } catch (err) {
    try {
      db.run('ROLLBACK');
    } catch (_) {
      // ignore rollback errors if already rolled back
    }
    inTransaction = false;
    throw err;
  }
}

function seedDefaultData() {
  const existing = get('SELECT COUNT(*) AS cnt FROM users');
  if (existing && existing.cnt > 0) return;

  const ts = nowIso();
  const passwordHash = bcrypt.hashSync('admin123', 10);

  transaction(() => {
    const adminRes = run(
      `INSERT INTO users (name, email, business_name, role, trial_started_at, plan, trial_days, active, is_verified, email_verified_at, password, created_at, updated_at)
       VALUES (?, ?, ?, 'admin', ?, 'unlimited', 0, 1, 0, NULL, ?, ?, ?)`,
      ['Administrator', 'admin@example.com', 'GST Billing Application', ts, passwordHash, ts, ts]
    );
    const adminId = adminRes.lastInsertRowid;

    run(
      `INSERT INTO settings (
        user_id, profile_name, profile_email, profile_gstin, profile_phone,
        profile_state, profile_state_code, profile_address, profile_bank_name,
        profile_account_no, profile_branch_name, profile_ifsc, profile_declaration,
        profile_signatory, default_tax_rate, invoice_prefix, invoice_start_value,
        composition_valid_days, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        adminId,
        'GST Billing Application',
        'admin@example.com',
        '33AAAAA0000A1Z5',
        '9876543210',
        'Tamil Nadu',
        '33',
        '123 Business Street, Chennai, Tamil Nadu',
        'State Bank of India',
        '123456789012',
        'Main Branch',
        'SBIN0001234',
        'We declare that this invoice shows the actual price of the goods described and that all particulars are true and correct.',
        'Authorised Signatory',
        12.00,
        'GST',
        1,
        30,
        ts,
        ts,
      ]
    );

    run(
      `INSERT INTO customers (user_id, name, phone, email, gstin, address, state, state_code, balance, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        adminId,
        'Sample Customer Pvt Ltd',
        '9876500000',
        'customer@example.com',
        '33BBBBB0000B1Z6',
        '45 Commercial Road, Chennai',
        'Tamil Nadu',
        '33',
        0.00,
        ts,
        ts,
      ]
    );

    run(
      `INSERT INTO products (user_id, name, hsn_code, unit, price, tax_rate, stock, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [adminId, 'Cotton Fabric', '5208', 'Meter', 150.00, 5.00, 500.00, ts, ts]
    );

    run(
      `INSERT INTO products (user_id, name, hsn_code, unit, price, tax_rate, stock, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [adminId, 'Polyester Yarn', '5402', 'Kgs', 280.00, 12.00, 250.00, ts, ts]
    );
  });
}

function getDbFilePath() {
  return dbFilePath;
}

function exportDatabaseBytes() {
  if (!db) throw new Error('Database is not initialized.');
  persist();
  return Buffer.from(db.export());
}

function restoreFromBuffer(buffer) {
  if (!SQL) throw new Error('SQLite engine is not initialized.');
  if (!Buffer.isBuffer(buffer) || buffer.length < 100) {
    throw new Error('Invalid database file: file is empty or too small.');
  }
  const magic = buffer.subarray(0, 16).toString('utf8');
  if (magic !== 'SQLite format 3\0') {
    throw new Error('Invalid file format: please select a valid .sqlite database file.');
  }

  let candidateDb = null;
  try {
    candidateDb = new SQL.Database(new Uint8Array(buffer));
    const stmt = candidateDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'");
    const tables = new Set();
    try {
      while (stmt.step()) {
        const row = stmt.getAsObject();
        if (row && row.name) tables.add(row.name);
      }
    } finally {
      stmt.free();
    }

    if (!tables.has('users') || !tables.has('settings')) {
      throw new Error('This SQLite file does not contain GST Billing Application data (missing users/settings tables).');
    }

    const userStmt = candidateDb.prepare('SELECT id, email, name, business_name, active FROM users ORDER BY id ASC');
    const users = [];
    try {
      while (userStmt.step()) {
        users.push(userStmt.getAsObject());
      }
    } finally {
      userStmt.free();
    }

    if (users.length === 0) {
      throw new Error('Selected database backup has no user accounts.');
    }

    candidateDb.run(SCHEMA_SQL);
    ensureSchemaMigrations(candidateDb);

    const oldDb = db;
    db = candidateDb;
    candidateDb = null;
    if (oldDb) {
      try {
        oldDb.close();
      } catch (_) {
        // ignore close errors
      }
    }

    inTransaction = false;
    deferredMode = false;
    persist();

    const primaryUser = users.find((u) => Boolean(u.active)) || users[0];
    return { ok: true, primaryUser };
  } catch (err) {
    if (candidateDb) {
      try {
        candidateDb.close();
      } catch (_) {
        // ignore
      }
    }
    throw err;
  }
}

module.exports = {
  initDatabase,
  initDeferredSessionDb,
  inspectDatabaseFile,
  activateExistingDatabase,
  resetToNewDatabase,
  all,
  get,
  run,
  transaction,
  nowIso,
  getDbFilePath,
  persist,
  exportDatabaseBytes,
  restoreFromBuffer,
};
