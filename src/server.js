const path = require('path');
const express = require('express');
const session = require('express-session');
const db = require('./db');
const {
  canAccessNav,
  getFirstAvailableNavUrl,
  formatDateDMY,
  numberFormat,
  wantsJson,
} = require('./helpers');
const createAuthRouter = require('./routes/auth');
const createBillingRouter = require('./routes/billing');
const createLedgerRouter = require('./routes/ledger');
const createBackupRouter = require('./routes/backup');
const createSetupRouter = require('./routes/setup');
const { isSetupPending } = require('./installState');

class SqliteSessionStore extends session.Store {
  get(sid, callback) {
    try {
      const row = db.get('SELECT * FROM sessions WHERE id = ?', [sid]);
      if (!row) return callback(null, null);
      const maxAgeSec = 7 * 24 * 60 * 60;
      const nowSec = Math.floor(Date.now() / 1000);
      if (row.last_activity && nowSec - row.last_activity > maxAgeSec) {
        db.run('DELETE FROM sessions WHERE id = ?', [sid]);
        return callback(null, null);
      }
      const data = JSON.parse(row.payload);
      return callback(null, data);
    } catch (err) {
      return callback(err);
    }
  }

  set(sid, sessionData, callback) {
    try {
      const userId = sessionData && sessionData.userId ? sessionData.userId : null;
      const payload = JSON.stringify(sessionData || {});
      const lastActivity = Math.floor(Date.now() / 1000);
      db.run(
        `INSERT INTO sessions (id, user_id, ip_address, user_agent, payload, last_activity)
         VALUES (?, ?, '127.0.0.1', 'Electron', ?, ?)
         ON CONFLICT(id) DO UPDATE SET user_id = excluded.user_id, payload = excluded.payload, last_activity = excluded.last_activity`,
        [sid, userId, payload, lastActivity]
      );
      if (callback) callback(null);
    } catch (err) {
      if (callback) callback(err);
    }
  }

  destroy(sid, callback) {
    try {
      db.run('DELETE FROM sessions WHERE id = ?', [sid]);
      if (callback) callback(null);
    } catch (err) {
      if (callback) callback(err);
    }
  }
}

function getNavKeyForRequest(req) {
  const reqPath = String(req.path || '').replace(/^\/+|\/+$/g, '');
  if (reqPath === '' || reqPath === 'dashboard' || reqPath.startsWith('api/dashboard')) return 'dashboard';
  if (reqPath.startsWith('billing') || reqPath.startsWith('api/billing')) return 'billing';
  if (reqPath === 'api/invoices' && req.method === 'POST') return 'billing';
  if (reqPath.startsWith('invoices') || reqPath.startsWith('api/invoices')) return 'invoices';
  if (reqPath.startsWith('delivery-sheets') || reqPath.startsWith('api/delivery-sheets')) return 'delivery-sheets';
  if (reqPath.startsWith('payments') || reqPath.startsWith('api/payments')) return 'payments';
  if (reqPath.startsWith('customers') || reqPath.startsWith('api/customers')) return 'customers';
  if (reqPath.startsWith('products') || reqPath.startsWith('api/products')) return 'products';
  if (reqPath.startsWith('product-sales')) return 'product-sales';
  if (reqPath.startsWith('stock-register') || reqPath.startsWith('api/stock-register')) return 'stock-register';
  if (reqPath.startsWith('looms') || reqPath.startsWith('api/looms')) return 'looms';
  if (reqPath.startsWith('workers') || reqPath.startsWith('api/workers')) return 'workers';
  if (reqPath.startsWith('borrows') || reqPath.startsWith('api/borrows')) return 'borrows';
  if (reqPath.startsWith('backup') || reqPath.startsWith('api/backup')) return 'backup';
  if (reqPath.startsWith('settings') || reqPath.startsWith('api/settings')) return 'settings';
  return null;
}

function createExpressApp() {
  const app = express();
  const rootDir = path.resolve(__dirname, '..');

  app.set('etag', false);
  app.set('view engine', 'ejs');
  app.set('views', path.join(rootDir, 'views'));

  app.use(express.json({ limit: '100mb' }));
  app.use(express.urlencoded({ extended: true, limit: '100mb' }));

  app.use(
    session({
      store: new SqliteSessionStore(),
      secret: 'gst-billing-desktop-offline-secret-key',
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: 'lax',
        maxAge: 7 * 24 * 60 * 60 * 1000,
      },
    })
  );

  // Offline static assets & bundled npm libraries
  app.use(express.static(path.join(rootDir, 'public')));
  app.use('/vendor/chart.js', express.static(path.join(rootDir, 'node_modules/chart.js/dist')));
  app.use('/vendor/material-symbols', express.static(path.join(rootDir, 'node_modules/material-symbols')));
  app.use('/vendor/fonts/outfit', express.static(path.join(rootDir, 'node_modules/@fontsource/outfit')));
  app.use(
    '/vendor/fonts/plus-jakarta-sans',
    express.static(path.join(rootDir, 'node_modules/@fontsource/plus-jakarta-sans'))
  );

  // Disable HTTP caching on all dynamic pages and API responses
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    next();
  });

  // Attach authenticated user & template helpers
  app.use((req, res, next) => {
    const setupPending = isSetupPending();
    const userId = !setupPending && req.session && req.session.userId ? req.session.userId : null;
    const user = userId ? db.get('SELECT * FROM users WHERE id = ?', [userId]) : null;
    req.authUser = user && user.active && user.is_verified ? user : null;

    res.locals.authUser = req.authUser;
    res.locals.canNav = (key) => canAccessNav(req.authUser, key);
    res.locals.formatDateDMY = formatDateDMY;
    res.locals.numberFormat = numberFormat;
    res.locals.currentNav = '';
    res.locals.appUrl = '';
    res.locals.csrfToken = 'desktop-local-token';
    next();
  });

  // First-install / Reinstall setup gate
  app.use(createSetupRouter());
  app.use((req, res, next) => {
    if (!isSetupPending()) return next();
    if (req.path === '/setup' || req.path.startsWith('/api/setup')) return next();
    if (wantsJson(req) || req.path.startsWith('/api/')) {
      return res.status(409).json({
        success: false,
        setupRequired: true,
        message: 'Application setup is required before continuing.',
        redirect: '/setup',
      });
    }
    return res.redirect('/setup');
  });

  // Public auth routes
  app.use(createAuthRouter());

  // Authentication & Nav Permission guard for all remaining routes
  app.use((req, res, next) => {
    if (!req.authUser) {
      if (wantsJson(req) || req.path.startsWith('/api/')) {
        return res.status(401).json({ success: false, message: 'Unauthenticated.' });
      }
      return res.redirect('/login');
    }

    const navKey = getNavKeyForRequest(req);
    if (navKey && !canAccessNav(req.authUser, navKey)) {
      if (wantsJson(req) || req.path.startsWith('/api/')) {
        return res.status(403).json({
          success: false,
          message: 'Unauthorized access to this section.',
        });
      }
      return res.redirect(getFirstAvailableNavUrl(req.authUser));
    }

    next();
  });

  app.use(createBillingRouter());
  app.use(createLedgerRouter());
  app.use(createBackupRouter());

  return app;
}

function startServer(port = 0) {
  return new Promise((resolve, reject) => {
    const app = createExpressApp();
    const server = app.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ app, server, port: addr.port, url: `http://127.0.0.1:${addr.port}` });
    });
    server.on('error', reject);
  });
}

module.exports = { createExpressApp, startServer };
