const net = require('node:net');

/**
 * Normalizes IP addresses, stripping IPv6-mapped IPv4 prefixes (::ffff:127.0.0.1 -> 127.0.0.1).
 */
function normalizeIp(rawIp) {
  if (!rawIp || typeof rawIp !== 'string') return '';
  let ip = rawIp.trim();
  if (ip.includes(',')) {
    ip = ip.split(',')[0].trim();
  }
  if (ip.startsWith('[') && ip.includes(']')) {
    ip = ip.slice(1, ip.indexOf(']'));
  } else if (ip.includes(':') && ip.includes('.') && ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  } else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) {
    ip = ip.split(':')[0];
  }
  return ip;
}

/**
 * Extracts the client IP from request headers/socket.
 * Relies on Express `trust proxy` or x-forwarded-for when deployed behind a reverse proxy.
 */
function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  const xri = req.headers['x-real-ip'];
  const raw = xff || xri || req.ip || (req.socket && req.socket.remoteAddress) || '';
  return normalizeIp(String(raw));
}

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    num = (num << 8) + n;
  }
  return num >>> 0;
}

function ipMatchesRule(clientIp, rule) {
  const ip = normalizeIp(clientIp);
  const pattern = (rule || '').trim();
  if (!ip || !pattern) return false;

  if (pattern === '*') return true;
  if (ip === pattern) return true;

  // Treat ::1 and 127.0.0.1 equivalently for localhost testing
  if ((ip === '::1' || ip === '127.0.0.1') && (pattern === '::1' || pattern === '127.0.0.1')) {
    return true;
  }

  // CIDR match for IPv4 (e.g., 192.168.1.0/24 or 10.0.0.0/8)
  if (pattern.includes('/')) {
    const [base, prefixStr] = pattern.split('/');
    const prefix = parseInt(prefixStr, 10);
    if (net.isIPv4(ip) && net.isIPv4(base) && !Number.isNaN(prefix) && prefix >= 0 && prefix <= 32) {
      const ipInt = ipv4ToInt(ip);
      const baseInt = ipv4ToInt(base);
      const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
      return (ipInt & mask) === (baseInt & mask);
    }
    if (net.isIPv6(ip) && net.isIPv6(base) && prefix === 128) {
      return ip.toLowerCase() === base.toLowerCase();
    }
  }

  // Prefix wildcard match (e.g., 192.168.1.*)
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -1);
    return ip.startsWith(prefix);
  }

  return false;
}

/**
 * Server-side network verification for Attendance Check-in / Check-out.
 * Never trusts browser-reported Wi-Fi SSID names.
 */
function verifyOfficeNetwork(req, settings) {
  const clientIp = getClientIp(req);
  const enforce = Boolean(Number(settings.enforce_office_network));

  let allowedRules = [];
  try {
    allowedRules = JSON.parse(settings.authorized_ips || '[]');
    if (!Array.isArray(allowedRules)) allowedRules = [];
  } catch {
    allowedRules = String(settings.authorized_ips || '')
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  // Always check IP against configured authorized office networks
  const matchedRule = allowedRules.find((rule) => ipMatchesRule(clientIp, rule)) || null;
  const isAuthorizedNetwork = Boolean(matchedRule);

  const strictWifiOnly = Boolean(Number(settings.strict_wifi_only ?? 0));

  return {
    clientIp,
    enforce,
    strictWifiOnly,
    isAuthorizedNetwork,
    matchedRule,
    allowed: !enforce || isAuthorizedNetwork,
    networkName: settings.office_wifi_label || 'Company Authorized Network'
  };
}

module.exports = {
  normalizeIp,
  getClientIp,
  ipMatchesRule,
  verifyOfficeNetwork
};
