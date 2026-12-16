const express = require('express');
const bcrypt = require('bcryptjs');
const { get, all, run, insert } = require('../db');
const {
  authenticate,
  requireRole,
  signSessionToken,
  setAuthCookie,
  clearAuthCookie
} = require('../middleware/auth');
const { logAudit } = require('../services/audit');
const { verifyOfficeNetwork, getClientIp } = require('../utils/network');
const { getPartsInTimezone } = require('../utils/time');
const { makeEmployeeSlug } = require('../db/seed');

const router = express.Router();

// In-memory failed login rate limiter (keyed by IP + identifier so shared office Wi-Fi never locks out coworkers)
const loginAttempts = new Map();
function isRateLimited(ip, identifier = '') {
  const now = Date.now();
  const key = `${ip}:${String(identifier).toLowerCase()}`;
  const entry = loginAttempts.get(key);
  if (!entry || now > entry.resetAt) return false;
  return entry.count >= 15;
}
function recordFailedAttempt(ip, identifier = '') {
  const now = Date.now();
  const key = `${ip}:${String(identifier).toLowerCase()}`;
  const entry = loginAttempts.get(key) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 15 * 60 * 1000;
  }
  entry.count += 1;
  loginAttempts.set(key, entry);
}
function clearFailedAttempts(ip, identifier = '') {
  loginAttempts.delete(`${ip}:${String(identifier).toLowerCase()}`);
}

router.post('/login', async (req, res) => {
  try {
    const ip = getClientIp(req);
    const identifier = String(req.body.username || req.body.email || '').trim();
    const password = String(req.body.password || '');

    if (!identifier || !password) {
      return res.status(400).json({ error: 'Employee ID / Username / Email and password are required.' });
    }

    if (isRateLimited(ip, identifier)) {
      return res.status(429).json({ error: 'Too many failed login attempts. Please try again in 15 minutes.' });
    }

    const normalizedIdentifier = makeEmployeeSlug(identifier, identifier);
    const user = await get(
      `SELECT * FROM users
       WHERE LOWER(username) = LOWER(?)
          OR LOWER(email) = LOWER(?)
          OR (role IN ('employee', 'remote_employee') AND (
            LOWER(COALESCE(employee_code, '')) = LOWER(?)
            OR LOWER(REPLACE(username, ' ', '')) = ?
            OR LOWER(REPLACE(full_name, ' ', '')) = ?
          ))`,
      [identifier, identifier, identifier, normalizedIdentifier, normalizedIdentifier]
    );

    if (!user || !Number(user.is_active)) {
      recordFailedAttempt(ip, identifier);
      return res.status(401).json({ error: 'Invalid credentials or inactive account.' });
    }

    let valid = await bcrypt.compare(password, user.password_hash);
    if (!valid && ['employee', 'remote_employee'].includes(user.role)) {
      // Allow case/space variations (e.g. "Dhanashree@1234" or "Saniya Malek@1234") ONLY when still on default <name>@1234 password
      const slug = makeEmployeeSlug(user.full_name || user.username, user.employee_code);
      const canonicalDefault = `${slug}@1234`;
      const normalizedInputPass = password.trim().toLowerCase().replace(/\s+/g, '');
      if (normalizedInputPass === canonicalDefault) {
        valid = await bcrypt.compare(canonicalDefault, user.password_hash);
      }
    }
    if (!valid) {
      recordFailedAttempt(ip, identifier);
      await logAudit({
        req,
        user: { id: user.id, username: user.username, role: user.role },
        action: 'LOGIN_FAILED',
        entityType: 'user',
        entityId: user.id,
        details: 'Incorrect password'
      });
      return res.status(401).json({ error: 'Invalid credentials.' });
    }
    clearFailedAttempts(ip, identifier);

    const nowIso = new Date().toISOString();
    await run('UPDATE users SET last_login = ? WHERE id = ?', [nowIso, user.id]);

    const token = signSessionToken(user);
    setAuthCookie(res, token);

    const roleDef = await get('SELECT label, permissions_json FROM roles_permissions WHERE role = ?', [user.role]);
    const permissions = roleDef ? JSON.parse(roleDef.permissions_json) : [];

    await logAudit({
      req,
      user,
      action: 'LOGIN_SUCCESS',
      entityType: 'user',
      entityId: user.id,
      details: `Logged in as ${user.role}`
    });

    const responsePayload = {
      expires_in_seconds: 24 * 60 * 60,
      user: {
        id: user.id,
        username: user.username,
        email: user.email,
        role: user.role,
        role_label: roleDef ? roleDef.label : user.role,
        full_name: user.full_name,
        employee_code: user.employee_code,
        permissions
      }
    };
    if (req.body.return_token === true || req.headers['x-client-platform'] === 'android') {
      responsePayload.token = token;
    }
    return res.json(responsePayload);
  } catch (err) {
    console.error('[Login Error]', err);
    return res.status(500).json({ error: 'Login failed due to server error.' });
  }
});

router.post('/logout', authenticate, async (req, res) => {
  await logAudit({
    req,
    action: 'LOGOUT',
    entityType: 'user',
    entityId: req.user.id,
    details: 'User logged out'
  });
  clearAuthCookie(res);
  res.json({ ok: true });
});

router.get('/me', authenticate, async (req, res) => {
  try {
    const roleDef = await get('SELECT label, permissions_json FROM roles_permissions WHERE role = ?', [req.user.role]);
    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const netStatus = verifyOfficeNetwork(req, settings || {});
    const nowParts = getPartsInTimezone(new Date(), settings?.timezone || 'Asia/Kolkata');

    let employee = null;
    if (req.user.employee_code) {
      employee = await get('SELECT * FROM employees WHERE emp_code = ?', [req.user.employee_code]);
    }

    res.json({
      user: {
        ...req.user,
        role_label: roleDef ? roleDef.label : req.user.role,
        permissions: roleDef ? JSON.parse(roleDef.permissions_json) : []
      },
      employee,
      network: netStatus,
      server_time: nowParts,
      office_settings: settings ? {
        company_name: settings.company_name,
        office_start_time: settings.office_start_time,
        office_end_time: settings.office_end_time,
        grace_period_minutes: settings.grace_period_minutes,
        timezone: settings.timezone,
        office_wifi_label: settings.office_wifi_label,
        enforce_office_network: Boolean(Number(settings.enforce_office_network)),
        strict_wifi_only: Boolean(Number(settings.strict_wifi_only ?? 0)),
        currency_symbol: settings.currency_symbol
      } : null
    });
  } catch (err) {
    console.error('[Me Error]', err);
    res.status(500).json({ error: 'Failed to load profile.' });
  }
});

router.post('/change-password', authenticate, async (req, res) => {
  try {
    const currentPassword = String(req.body.currentPassword || '');
    const newPassword = String(req.body.newPassword || '');
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    }
    const user = await get('SELECT * FROM users WHERE id = ?', [req.user.id]);
    const ok = await bcrypt.compare(currentPassword, user.password_hash);
    if (!ok) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }
    const hash = await bcrypt.hash(newPassword, 10);
    await run('UPDATE users SET password_hash = ? WHERE id = ?', [hash, req.user.id]);
    await logAudit({
      req,
      action: 'PASSWORD_CHANGED',
      entityType: 'user',
      entityId: req.user.id,
      details: 'Password updated by user'
    });
    res.json({ ok: true, message: 'Password updated successfully.' });
  } catch (err) {
    console.error('[Change Password Error]', err);
    res.status(500).json({ error: 'Failed to change password.' });
  }
});

// User Account Management (Admin / Super Admin / HR)
router.get('/users', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const rows = await all(
      `SELECT id, username, email, role, full_name, employee_code, is_active, last_login, created_at
       FROM users ORDER BY id ASC`
    );
    res.json({ users: rows });
  } catch (err) {
    console.error('[List Users Error]', err);
    res.status(500).json({ error: 'Failed to fetch users.' });
  }
});

router.post('/users', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const role = String(req.body.role || 'employee').trim();
    const fullName = String(req.body.full_name || '').trim();
    const employeeCode = req.body.employee_code ? String(req.body.employee_code).trim() : null;

    if (!username || !email || !password || !fullName) {
      return res.status(400).json({ error: 'Username, email, password, and full name are required.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }
    const allowedRoles = req.user.role === 'super_admin'
      ? ['super_admin', 'admin', 'manager', 'hr', 'guard', 'employee', 'remote_employee']
      : req.user.role === 'admin'
        ? ['admin', 'manager', 'hr', 'guard', 'employee', 'remote_employee']
        : ['guard', 'employee', 'remote_employee'];
    if (!allowedRoles.includes(role)) {
      return res.status(403).json({ error: 'You cannot assign that role.' });
    }

    const existing = await get(
      'SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)',
      [username, email]
    );
    if (existing) {
      return res.status(409).json({ error: 'Username or email already exists.' });
    }

    const hash = await bcrypt.hash(password, 10);
    const created = await insert(
      `INSERT INTO users (username, email, password_hash, role, full_name, employee_code)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [username, email, hash, role, fullName, employeeCode]
    );

    await logAudit({
      req,
      action: 'USER_CREATED',
      entityType: 'user',
      entityId: created.id,
      details: `Created user ${username} (${role})`
    });

    const row = await get(
      'SELECT id, username, email, role, full_name, employee_code, is_active, created_at FROM users WHERE id = ?',
      [created.id]
    );
    res.status(201).json({ user: row });
  } catch (err) {
    console.error('[Create User Error]', err);
    res.status(500).json({ error: 'Failed to create user.' });
  }
});

router.patch('/users/:id', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const targetId = parseInt(req.params.id, 10);
    const target = await get('SELECT * FROM users WHERE id = ?', [targetId]);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    if (target.role === 'super_admin' && req.user.role !== 'super_admin') {
      return res.status(403).json({ error: 'Only Super Admin can modify a Super Admin account.' });
    }
    if (req.user.role === 'hr' && ['super_admin', 'admin'].includes(target.role) && target.id !== req.user.id) {
      return res.status(403).json({ error: 'HR cannot modify Admin or Super Admin accounts.' });
    }

    if (typeof req.body.is_active !== 'undefined') {
      if (target.id === req.user.id && !req.body.is_active) {
        return res.status(400).json({ error: 'You cannot deactivate your own active account.' });
      }
      await run('UPDATE users SET is_active = ? WHERE id = ?', [req.body.is_active ? 1 : 0, targetId]);
    }
    if (req.body.full_name) {
      await run('UPDATE users SET full_name = ? WHERE id = ?', [String(req.body.full_name).trim(), targetId]);
    }
    if (req.body.new_password) {
      const pw = String(req.body.new_password);
      if (pw.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
      const hash = await bcrypt.hash(pw, 10);
      await run('UPDATE users SET password_hash = ? WHERE id = ?', [hash, targetId]);
    }

    await logAudit({
      req,
      action: 'USER_UPDATED',
      entityType: 'user',
      entityId: targetId,
      details: 'Updated user status/password'
    });

    const updated = await get(
      'SELECT id, username, email, role, full_name, employee_code, is_active, last_login FROM users WHERE id = ?',
      [targetId]
    );
    res.json({ user: updated });
  } catch (err) {
    console.error('[Update User Error]', err);
    res.status(500).json({ error: 'Failed to update user.' });
  }
});

module.exports = router;
