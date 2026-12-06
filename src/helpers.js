const bcrypt = require('bcryptjs');

const NAV_ORDER = [
  ['dashboard', '/'],
  ['billing', '/billing'],
  ['invoices', '/invoices'],
  ['delivery-sheets', '/delivery-sheets'],
  ['payments', '/payments'],
  ['customers', '/customers'],
  ['products', '/products'],
  ['product-sales', '/product-sales'],
  ['stock-register', '/stock-register'],
  ['looms', '/looms'],
  ['workers', '/workers'],
  ['borrows', '/borrows'],
  ['backup', '/backup'],
  ['settings', '/settings'],
];

function parseAllowedNavs(user) {
  if (!user || !user.allowed_navs) return null;
  if (Array.isArray(user.allowed_navs)) return user.allowed_navs;
  try {
    const parsed = JSON.parse(user.allowed_navs);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function canAccessNav(user, navKey) {
  if (!navKey) return true;
  if (!user) return false;
  const allowedNavs = parseAllowedNavs(user);
  if (Number(user.id) === 1 || !allowedNavs || allowedNavs.length === 0) {
    return true;
  }
  return allowedNavs.includes(navKey);
}

function getFirstAvailableNavUrl(user) {
  for (const [navKey, url] of NAV_ORDER) {
    if (canAccessNav(user, navKey)) {
      return url;
    }
  }
  return '/';
}

function getNavKeyForPath(reqPath) {
  const path = String(reqPath || '').replace(/^\/+|\/+$/g, '');
  if (path === '' || path === 'dashboard' || path.startsWith('api/dashboard')) return 'dashboard';
  if (path.startsWith('billing') || path.startsWith('api/billing')) return 'billing';
  if (path === 'api/invoices' && false) return 'billing'; // POST /api/invoices handled per-method in middleware
  if (path.startsWith('invoices') || path.startsWith('api/invoices')) return 'invoices';
  if (path.startsWith('delivery-sheets') || path.startsWith('api/delivery-sheets')) return 'delivery-sheets';
  if (path.startsWith('payments') || path.startsWith('api/payments')) return 'payments';
  if (path.startsWith('customers') || path.startsWith('api/customers')) return 'customers';
  if (path.startsWith('products') || path.startsWith('api/products')) return 'products';
  if (path.startsWith('product-sales')) return 'product-sales';
  if (path.startsWith('stock-register') || path.startsWith('api/stock-register')) return 'stock-register';
  if (path.startsWith('looms') || path.startsWith('api/looms')) return 'looms';
  if (path.startsWith('workers') || path.startsWith('api/workers')) return 'workers';
  if (path.startsWith('borrows') || path.startsWith('api/borrows')) return 'borrows';
  if (path.startsWith('backup') || path.startsWith('api/backup')) return 'backup';
  if (path.startsWith('settings') || path.startsWith('api/settings')) return 'settings';
  return null;
}

function formatDateDMY(dateStr) {
  if (!dateStr) return '';
  const m = String(dateStr).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return String(dateStr);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function todayYMD() {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function formatTimestampDMYHM() {
  const d = new Date();
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${dd}-${mm}-${yyyy}_${hh}-${min}`;
}

function numberFormat(val, decimals = 2, thousandsSep = ',') {
  const num = Number(val) || 0;
  const fixed = num.toFixed(decimals);
  if (!thousandsSep) return fixed;
  const parts = fixed.split('.');
  parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, thousandsSep);
  return parts.join('.');
}

function round2(val) {
  return Math.round((Number(val) + Number.EPSILON) * 100) / 100;
}

function verifyPassword(plain, hashed) {
  if (!plain || !hashed) return false;
  const normalized = hashed.startsWith('$2y$') ? '$2a$' + hashed.slice(4) : hashed;
  return bcrypt.compareSync(plain, normalized);
}

function hashPassword(plain) {
  return bcrypt.hashSync(plain, 10);
}

function wantsJson(req) {
  const accept = String(req.headers.accept || '');
  return (
    req.xhr ||
    accept.includes('application/json') ||
    String(req.headers['content-type'] || '').includes('application/json')
  );
}

function buildCsvContent(headers, rows, totalsRow = null) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [headers.map(esc).join(',')];
  for (const r of rows) {
    lines.push(r.map(esc).join(','));
  }
  if (totalsRow) {
    lines.push(totalsRow.map(esc).join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

function ensureUserSetting(db, user) {
  let setting = db.get('SELECT * FROM settings WHERE user_id = ?', [user.id]);
  if (!setting) {
    const ts = db.nowIso();
    db.run(
      `INSERT INTO settings (
        user_id, profile_name, profile_email, profile_declaration, profile_signatory,
        default_tax_rate, invoice_prefix, invoice_start_value, composition_valid_days,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        user.id,
        user.business_name || user.name,
        user.email,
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
    setting = db.get('SELECT * FROM settings WHERE user_id = ?', [user.id]);
  }
  return setting;
}

function sendCsvDownload(res, prefix, headers, rows, totalsRow = null) {
  const filename = `${prefix}_${formatTimestampDMYHM()}.csv`;
  const csv = buildCsvContent(headers, rows, totalsRow);
  res.setHeader('Content-Type', 'text/csv; charset=UTF-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(csv);
}

function findBlockingRelations(db, checks) {
  const blockers = [];
  for (const { label, sql, params } of checks) {
    const row = db.get(sql, params);
    const count = row ? Number(row.cnt || 0) : 0;
    if (count > 0) {
      blockers.push(`${label} (${count})`);
    }
  }
  return blockers;
}

module.exports = {
  NAV_ORDER,
  parseAllowedNavs,
  canAccessNav,
  getFirstAvailableNavUrl,
  getNavKeyForPath,
  formatDateDMY,
  todayYMD,
  formatTimestampDMYHM,
  numberFormat,
  round2,
  verifyPassword,
  hashPassword,
  wantsJson,
  buildCsvContent,
  sendCsvDownload,
  ensureUserSetting,
  findBlockingRelations,
};
