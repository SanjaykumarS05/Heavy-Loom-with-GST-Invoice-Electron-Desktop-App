const express = require('express');
const db = require('../db');
const { getBackupDir, listLocalBackups, resolveBackupBuffer } = require('./backup');
const { getSetupContext, isSetupPending, markSetupCompleted } = require('../installState');

function clearSessionUser(req) {
  return new Promise((resolve) => {
    if (!req.session) return resolve();
    req.session.userId = null;
    req.session.save(() => resolve());
  });
}

function createSetupRouter() {
  const router = express.Router();

  router.get('/setup', async (req, res) => {
    if (!isSetupPending()) {
      return res.redirect('/login');
    }

    const setupCtx = getSetupContext();
    const backupDir = getBackupDir();
    const localBackups = listLocalBackups(backupDir);
    const oldDbInfo = await db.inspectDatabaseFile(setupCtx.dbPath);

    return res.render('auth/setup', {
      oldDbInfo,
      localBackups,
      backupDir,
      setupReason: setupCtx.reason || 'install',
    });
  });

  router.post('/api/setup/choose', async (req, res) => {
    if (!isSetupPending()) {
      return res.json({ success: true, redirect: '/login' });
    }

    const body = req.body || {};
    const action = String(body.action || '').trim();

    try {
      if (action === 'use-existing-db') {
        const info = await db.activateExistingDatabase();
        markSetupCompleted('fetch_backup');
        await clearSessionUser(req);
        return res.json({
          success: true,
          action,
          businessName: info.businessName,
          message: 'Previous database restored! Please sign in.',
          redirect: '/login',
        });
      }

      if (action === 'restore-backup') {
        const { buffer, sourceName } = resolveBackupBuffer(body);
        db.restoreFromBuffer(buffer);
        db.run('DELETE FROM sessions');
        markSetupCompleted('fetch_backup');
        await clearSessionUser(req);
        return res.json({
          success: true,
          action,
          sourceName,
          message: `Backup "${sourceName}" restored! Please sign in.`,
          redirect: '/login',
        });
      }

      if (action === 'new-application') {
        await db.resetToNewDatabase();
        markSetupCompleted('new_application');
        await clearSessionUser(req);
        return res.json({
          success: true,
          action,
          message: 'New database created! Default login: admin@example.com / admin123',
          redirect: '/login',
        });
      }

      return res.status(400).json({
        success: false,
        message: 'Invalid setup action selected.',
      });
    } catch (err) {
      console.error('Install setup choice error:', err);
      return res.status(err.statusCode || 422).json({
        success: false,
        message: err.message || 'Failed to initialize database.',
      });
    }
  });

  return router;
}

module.exports = createSetupRouter;
