const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../db');
const { wantsJson } = require('../helpers');
const { getSmtpConfig, sendCompanyMail } = require('../mailer');

const MAX_LOCAL_BACKUPS = 10;

function getBackupDir() {
  const dir = process.env.BACKUP_DIR || path.join(os.homedir(), 'Documents', 'GST Billing Backups');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function formatFileTimestamp(date = new Date()) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${yyyy}-${mm}-${dd}_${hh}-${min}-${ss}-${ms}`;
}

function listLocalBackups(backupDir) {
  if (!fs.existsSync(backupDir)) return [];
  const entries = fs.readdirSync(backupDir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.toLowerCase().endsWith('.sqlite')) continue;
    const fullPath = path.join(backupDir, entry.name);
    const stat = fs.statSync(fullPath);
    files.push({
      name: entry.name,
      fullPath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      createdAt: new Date(stat.mtimeMs).toLocaleString(),
    });
  }
  files.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.name.localeCompare(a.name);
  });
  return files;
}

function enforceBackupRetention(backupDir, maxKeep = MAX_LOCAL_BACKUPS) {
  const files = listLocalBackups(backupDir);
  const toDelete = files.slice(maxKeep);
  const deletedFiles = [];
  for (const file of toDelete) {
    try {
      fs.unlinkSync(file.fullPath);
      deletedFiles.push(file.name);
    } catch (err) {
      console.error('Failed to delete old backup:', file.fullPath, err.message);
    }
  }
  return {
    retainedCount: Math.min(files.length, maxKeep),
    deletedFiles,
  };
}

function createBackupRouter() {
  const router = express.Router();

  router.get('/backup', (req, res) => {
    const backupDir = getBackupDir();
    const backups = listLocalBackups(backupDir);
    const smtp = getSmtpConfig();

    if (wantsJson(req)) {
      return res.json({
        success: true,
        backupDir,
        maxBackups: MAX_LOCAL_BACKUPS,
        backups,
        smtp: {
          configured: smtp.configured,
          host: smtp.host,
          port: smtp.port,
          user: smtp.configured ? smtp.user : '',
          officeEmail: smtp.officeEmail,
        },
      });
    }

    res.render('backup/index', {
      currentNav: 'backup',
      backupDir,
      maxBackups: MAX_LOCAL_BACKUPS,
      backups,
      smtp: {
        configured: smtp.configured,
        host: smtp.host,
        port: smtp.port,
        user: smtp.user,
        officeEmail: smtp.officeEmail,
      },
    });
  });

  router.post('/api/backup/create', async (req, res) => {
    try {
      const backupDir = getBackupDir();
      const dbBytes = db.exportDatabaseBytes();
      const now = new Date();
      const fileName = `gst_billing_backup_${formatFileTimestamp(now)}.sqlite`;
      const targetPath = path.join(backupDir, fileName);

      fs.writeFileSync(targetPath, dbBytes);

      const retention = enforceBackupRetention(backupDir, MAX_LOCAL_BACKUPS);
      const backups = listLocalBackups(backupDir);
      const smtp = getSmtpConfig();

      let emailSent = false;
      let emailMessage = '';

      if (!smtp.configured) {
        emailMessage =
          'Local backup saved. SMTP / Office Email is not configured in .env yet (update SMTP_HOST, SMTP_USER, SMTP_PASS, and OFFICE_BACKUP_EMAIL).';
      } else {
        try {
          const businessName =
            (req.authUser && (req.authUser.business_name || req.authUser.name)) || 'GST Billing Application';

          await sendCompanyMail({
            to: smtp.officeEmail,
            subject: `GST Billing Database Backup - ${businessName} (${now.toLocaleDateString()})`,
            text: [
              `Database backup created for ${businessName}.`,
              `Backup File: ${fileName}`,
              `Date & Time: ${now.toLocaleString()}`,
              `Local Backup Path: ${targetPath}`,
              '',
              'To restore this backup after reinstalling or moving to another PC, open the Backup page in GST Billing Application, click Restore, and import the attached .sqlite file.',
            ].join('\n'),
            attachments: [
              {
                filename: fileName,
                path: targetPath,
              },
            ],
          });

          emailSent = true;
          emailMessage = `Backup saved locally and sent to office mail (${smtp.officeEmail}).`;
        } catch (mailErr) {
          console.error('SMTP backup email failed:', mailErr);
          emailSent = false;
          emailMessage = `Local backup saved, but sending email to ${smtp.officeEmail} failed: ${mailErr.message}`;
        }
      }

      return res.json({
        success: true,
        fileName,
        fileSize: dbBytes.length,
        backupDir,
        retainedCount: retention.retainedCount,
        deletedFiles: retention.deletedFiles,
        backups,
        emailSent,
        officeEmail: smtp.officeEmail,
        message: emailMessage,
      });
    } catch (err) {
      console.error('Backup error:', err);
      return res.status(500).json({
        success: false,
        message: `Failed to create backup: ${err.message}`,
      });
    }
  });

  router.post('/api/backup/restore', async (req, res) => {
    try {
      const body = req.body || {};
      let buffer = null;
      let sourceName = '';

      if (body.localFileName) {
        const safeName = path.basename(String(body.localFileName));
        const backupDir = getBackupDir();
        const candidatePath = path.join(backupDir, safeName);
        if (!fs.existsSync(candidatePath)) {
          return res.status(404).json({
            success: false,
            message: `Local backup file "${safeName}" was not found.`,
          });
        }
        buffer = fs.readFileSync(candidatePath);
        sourceName = safeName;
      } else if (body.fileBase64) {
        const rawB64 = String(body.fileBase64).replace(/^data:[^;]+;base64,/, '');
        buffer = Buffer.from(rawB64, 'base64');
        sourceName = path.basename(String(body.fileName || 'uploaded_backup.sqlite'));
      } else {
        return res.status(422).json({
          success: false,
          message: 'Please select a .sqlite database backup file to restore.',
        });
      }

      const result = db.restoreFromBuffer(buffer);

      if (result.primaryUser && req.session) {
        req.session.userId = result.primaryUser.id;
        await new Promise((resolve, reject) => {
          req.session.save((err) => (err ? reject(err) : resolve()));
        });
      }

      return res.json({
        success: true,
        sourceName,
        message: `Database restored successfully from "${sourceName}"!`,
        redirect: '/',
      });
    } catch (err) {
      console.error('Restore error:', err);
      return res.status(422).json({
        success: false,
        message: err.message || 'Failed to restore database.',
      });
    }
  });

  return router;
}

module.exports = createBackupRouter;
module.exports.getBackupDir = getBackupDir;
module.exports.listLocalBackups = listLocalBackups;
module.exports.enforceBackupRetention = enforceBackupRetention;
module.exports.MAX_LOCAL_BACKUPS = MAX_LOCAL_BACKUPS;
