const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const nodemailer = require('nodemailer');

function loadMergedEnv() {
  const candidatePaths = [
    process.env.APP_USER_DATA_DIR ? path.join(process.env.APP_USER_DATA_DIR, '.env') : null,
    process.execPath ? path.join(path.dirname(process.execPath), '.env') : null,
    process.resourcesPath ? path.join(process.resourcesPath, '.env') : null,
    path.resolve(__dirname, '..', '.env'),
  ].filter(Boolean);

  const merged = {};
  for (const p of candidatePaths.reverse()) {
    try {
      if (fs.existsSync(p)) {
        const parsed = dotenv.parse(fs.readFileSync(p, 'utf8'));
        Object.assign(merged, parsed);
      }
    } catch (err) {
      console.warn('Could not read .env at', p, err.message);
    }
  }
  return { ...merged, ...process.env };
}

function isPlaceholder(val) {
  if (!val) return true;
  const s = String(val).trim().toLowerCase();
  return (
    s === '' ||
    s === 'your-smtp-email@gmail.com' ||
    s === 'your-smtp-app-password' ||
    s === 'office@example.com'
  );
}

function getSmtpConfig() {
  const env = loadMergedEnv();
  const host = String(env.SMTP_HOST || env.MAIL_HOST || '').trim();
  const port = Number(env.SMTP_PORT || env.MAIL_PORT || 587) || 587;
  const secure =
    String(env.SMTP_SECURE || '').toLowerCase() === 'true' ||
    String(env.MAIL_ENCRYPTION || '').toLowerCase() === 'ssl' ||
    port === 465;
  const user = String(env.SMTP_USER || env.MAIL_USERNAME || '').trim();
  const pass = String(env.SMTP_PASS || env.MAIL_PASSWORD || '').trim();
  const fromName = String(env.SMTP_FROM_NAME || env.MAIL_FROM_NAME || 'GST Billing Application').trim();
  const fromEmail = String(env.SMTP_FROM_EMAIL || env.MAIL_FROM_ADDRESS || user).trim();
  const officeEmail = String(
    env.OFFICE_BACKUP_EMAIL || env.BACKUP_OFFICE_EMAIL || env.MAIL_TO_ADDRESS || env.MAIL_TO || ''
  ).trim();

  const configured =
    !isPlaceholder(host) &&
    !isPlaceholder(user) &&
    !isPlaceholder(pass) &&
    !isPlaceholder(officeEmail);

  return {
    configured,
    host,
    port,
    secure,
    user,
    pass,
    fromName,
    fromEmail,
    officeEmail,
  };
}

async function sendCompanyMail({ to, subject, text, html, attachments }) {
  const smtp = getSmtpConfig();
  if (!smtp.configured) {
    throw new Error(
      'SMTP or company email is not configured in .env (SMTP_HOST, SMTP_USER, SMTP_PASS, OFFICE_BACKUP_EMAIL).'
    );
  }

  const recipient = String(to || smtp.officeEmail).trim();
  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: {
      user: smtp.user,
      pass: smtp.pass,
    },
  });

  await transporter.sendMail({
    from: `"${smtp.fromName}" <${smtp.fromEmail}>`,
    to: recipient,
    subject,
    text,
    html,
    attachments,
  });

  return { recipient, smtp };
}

module.exports = {
  loadMergedEnv,
  getSmtpConfig,
  sendCompanyMail,
};
