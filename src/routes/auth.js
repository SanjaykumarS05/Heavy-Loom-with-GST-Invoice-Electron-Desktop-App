const express = require('express');
const crypto = require('crypto');
const db = require('../db');
const {
  getFirstAvailableNavUrl,
  verifyPassword,
  hashPassword,
  wantsJson,
  ensureUserSetting,
  parseAllowedNavs,
} = require('../helpers');

function createAuthRouter() {
  const router = express.Router();

  function formatUser(user) {
    if (!user) return null;
    const { password, remember_token, email_otp, ...safe } = user;
    return {
      ...safe,
      active: Boolean(user.active),
      is_verified: Boolean(user.is_verified),
      allowed_navs: parseAllowedNavs(user),
    };
  }

  function getTrialStatus(user) {
    return {
      active: true,
      unlimited: true,
      daysLeft: null,
      startedAt: user.trial_started_at || null,
      endsAt: null,
    };
  }

  router.get('/login', (req, res) => {
    if (req.authUser) {
      return res.redirect(getFirstAvailableNavUrl(req.authUser));
    }
    res.render('auth/login', {
      require_otp: false,
      otp_email: '',
      otp_message: '',
      debug_otp: null,
      error: null,
      oldEmail: '',
    });
  });

  router.post('/api/signup', (req, res) => {
    const business_name = String(req.body.business_name || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (!business_name || !email || password.length < 6) {
      return res.status(422).json({
        success: false,
        message: 'Business name, valid email, and password (min 6 chars) are required.',
      });
    }

    const existing = db.get('SELECT id FROM users WHERE email = ?', [email]);
    if (existing) {
      return res.status(422).json({ success: false, message: 'Email already exists.' });
    }

    const otp = String(Math.floor(100000 + Math.random() * 900000));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const ts = db.nowIso();

    db.run(
      `INSERT INTO users (name, email, business_name, password, role, trial_started_at, plan, trial_days, active, email_otp, otp_expires_at, is_verified, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'admin', ?, 'unlimited', 0, 1, ?, ?, 0, ?, ?)`,
      [business_name, email, business_name, hashPassword(password), ts, otp, expiresAt, ts, ts]
    );

    if (wantsJson(req)) {
      return res.json({
        success: true,
        require_otp: true,
        email,
        message: `Verification code generated: ${otp} (Offline Mode). Valid for 10 minutes.`,
        debug_otp: otp,
      });
    }

    return res.render('auth/login', {
      require_otp: true,
      otp_email: email,
      otp_message: `Verification code generated: ${otp}. Valid for 10 minutes.`,
      debug_otp: otp,
      error: null,
      oldEmail: email,
    });
  });

  router.post('/api/signin', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (!email || !password) {
      if (wantsJson(req)) {
        return res.status(422).json({ success: false, message: 'Email and password are required.' });
      }
      return res.render('auth/login', {
        require_otp: false,
        otp_email: '',
        otp_message: '',
        debug_otp: null,
        error: 'Email and password are required.',
        oldEmail: email,
      });
    }

    const user = db.get('SELECT * FROM users WHERE email = ?', [email]);
    if (!user || !verifyPassword(password, user.password)) {
      if (wantsJson(req)) {
        return res.status(422).json({ success: false, message: 'Invalid email or password.' });
      }
      return res.render('auth/login', {
        require_otp: false,
        otp_email: '',
        otp_message: '',
        debug_otp: null,
        error: 'Invalid email or password.',
        oldEmail: email,
      });
    }

    if (!user.active) {
      const msg = 'Your account has been deactivated by system administrator.';
      if (wantsJson(req)) {
        return res.status(403).json({ success: false, message: msg });
      }
      return res.render('auth/login', {
        require_otp: false,
        otp_email: '',
        otp_message: '',
        debug_otp: null,
        error: msg,
        oldEmail: email,
      });
    }

    if (!user.is_verified) {
      const otp = String(Math.floor(100000 + Math.random() * 900000));
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      db.run('UPDATE users SET email_otp = ?, otp_expires_at = ?, updated_at = ? WHERE id = ?', [
        otp,
        expiresAt,
        db.nowIso(),
        user.id,
      ]);

      if (wantsJson(req)) {
        return res.status(403).json({
          success: false,
          require_otp: true,
          email: user.email,
          debug_otp: otp,
          message: `Your email is not verified yet. Verification code: ${otp}`,
        });
      }

      return res.render('auth/login', {
        require_otp: true,
        otp_email: user.email,
        otp_message: `Your email is not verified. Verification code: ${otp}`,
        debug_otp: otp,
        error: null,
        oldEmail: email,
      });
    }

    req.session.userId = user.id;
    const redirectUrl = getFirstAvailableNavUrl(user);

    if (wantsJson(req)) {
      return res.json({
        success: true,
        user: formatUser(user),
        trialStatus: getTrialStatus(user),
        redirect: redirectUrl,
      });
    }

    return res.redirect(redirectUrl);
  });

  router.post('/api/verify-otp', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const otp = String(req.body.otp || '').trim();
    const user = db.get('SELECT * FROM users WHERE email = ?', [email]);

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    if (user.is_verified) {
      req.session.userId = user.id;
      return res.json({
        success: true,
        message: 'Account already verified.',
        redirect: getFirstAvailableNavUrl(user),
      });
    }

    if (user.email_otp !== otp) {
      return res.status(422).json({ success: false, message: 'Invalid verification code.' });
    }

    if (!user.otp_expires_at || Date.now() > new Date(user.otp_expires_at).getTime()) {
      return res.status(422).json({
        success: false,
        message: 'Verification code has expired. Please request a new code.',
      });
    }

    const ts = db.nowIso();
    db.run(
      'UPDATE users SET is_verified = 1, email_otp = NULL, otp_expires_at = NULL, email_verified_at = ?, updated_at = ? WHERE id = ?',
      [ts, ts, user.id]
    );

    ensureUserSetting(db, user);
    req.session.userId = user.id;

    return res.json({
      success: true,
      message: 'Email verified successfully!',
      redirect: getFirstAvailableNavUrl(user),
    });
  });

  router.post('/api/resend-otp', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const user = db.get('SELECT * FROM users WHERE email = ?', [email]);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    const otp = String(Math.floor(100000 + Math.random() * 900000));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    db.run('UPDATE users SET email_otp = ?, otp_expires_at = ?, updated_at = ? WHERE id = ?', [
      otp,
      expiresAt,
      db.nowIso(),
      user.id,
    ]);

    return res.json({
      success: true,
      message: `New verification code: ${otp} (Valid for 10 minutes).`,
      debug_otp: otp,
    });
  });

  router.post('/api/forgot-password', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const user = db.get('SELECT * FROM users WHERE email = ?', [email]);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'We could not find a user with that email address.',
      });
    }

    const token = crypto.randomBytes(32).toString('hex');
    const hashed = hashPassword(token);
    const ts = db.nowIso();

    db.run(
      `INSERT INTO password_reset_tokens (email, token, created_at) VALUES (?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET token = excluded.token, created_at = excluded.created_at`,
      [user.email, hashed, ts]
    );

    const resetUrl = `/reset-password?token=${encodeURIComponent(token)}&email=${encodeURIComponent(user.email)}`;
    return res.json({
      success: true,
      message: 'Offline password reset ready. Click the reset link below to set a new password.',
      reset_url: resetUrl,
    });
  });

  router.get('/reset-password', (req, res) => {
    res.render('auth/reset-password', {
      token: req.query.token || '',
      email: req.query.email || '',
    });
  });

  router.post('/api/reset-password', (req, res) => {
    const email = String(req.body.email || '').trim().toLowerCase();
    const token = String(req.body.token || '');
    const password = String(req.body.password || '');
    const passwordConfirmation = String(req.body.password_confirmation || '');

    if (!email || !token || password.length < 6 || password !== passwordConfirmation) {
      return res.status(422).json({
        success: false,
        message: 'Valid email, token, and matching password (min 6 chars) are required.',
      });
    }

    const record = db.get('SELECT * FROM password_reset_tokens WHERE email = ?', [email]);
    if (!record || !verifyPassword(token, record.token)) {
      return res.status(422).json({
        success: false,
        message: 'This password reset token is invalid or expired.',
      });
    }

    const user = db.get('SELECT * FROM users WHERE email = ?', [email]);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found.' });
    }

    db.run('UPDATE users SET password = ?, updated_at = ? WHERE id = ?', [
      hashPassword(password),
      db.nowIso(),
      user.id,
    ]);
    db.run('DELETE FROM password_reset_tokens WHERE email = ?', [user.email]);

    return res.json({
      success: true,
      message: 'Password has been reset successfully! You can now sign in with your new password.',
      redirect: '/login',
    });
  });

  router.post('/api/logout', (req, res) => {
    req.session.destroy(() => {
      if (wantsJson(req)) {
        return res.json({ success: true, redirect: '/login' });
      }
      return res.redirect('/login');
    });
  });

  router.get('/api/me', (req, res) => {
    if (!req.authUser) {
      return res.status(401).json({ success: false, user: null });
    }
    return res.json({
      success: true,
      user: formatUser(req.authUser),
      trialStatus: getTrialStatus(req.authUser),
    });
  });

  return router;
}

module.exports = createAuthRouter;
