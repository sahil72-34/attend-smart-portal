const jwt = require('jsonwebtoken');
const { get } = require('../db');

const JWT_SECRET = process.env.JWT_SECRET || 'attendx-pro-dev-secret-change-in-production-2026';
const COOKIE_NAME = 'attendx_token';

function signSessionToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      username: user.username,
      role: user.role,
      full_name: user.full_name,
      employee_code: user.employee_code || null
    },
    JWT_SECRET,
    { expiresIn: '24h' }
  );
}

function setAuthCookie(res, token) {
  const isProd = process.env.NODE_ENV === 'production';
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd && process.env.ALLOW_INSECURE_COOKIES !== 'true',
    maxAge: 24 * 60 * 60 * 1000,
    path: '/'
  });
}

function clearAuthCookie(res) {
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

function extractToken(req) {
  if (req.cookies && req.cookies[COOKIE_NAME]) {
    return req.cookies[COOKIE_NAME];
  }
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return null;
}

async function authenticate(req, res, next) {
  try {
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Authentication required. Please log in.' });
    }
    const payload = jwt.verify(token, JWT_SECRET);
    const user = await get(
      'SELECT id, username, email, role, full_name, employee_code, is_active FROM users WHERE id = ?',
      [payload.sub]
    );
    if (!user || !Number(user.is_active)) {
      return res.status(401).json({ error: 'Session expired or account deactivated.' });
    }
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired session token.' });
  }
}

function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: `Access denied. Required role: ${allowedRoles.join(' or ')}.`
      });
    }
    next();
  };
}

function isManagerRole(role) {
  return ['super_admin', 'admin', 'hr', 'manager'].includes(role);
}

function isEmployeeRole(role) {
  return ['employee', 'remote_employee'].includes(role);
}

module.exports = {
  JWT_SECRET,
  COOKIE_NAME,
  signSessionToken,
  setAuthCookie,
  clearAuthCookie,
  authenticate,
  requireRole,
  isManagerRole,
  isEmployeeRole
};
