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
  const xff = req.headers['x-forwarded-for'] || req.headers['x-vercel-forwarded-for'];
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

function ipv6ToBigInt(ip) {
  let addr = normalizeIp(ip).split('%')[0].toLowerCase();
  if (!addr || !net.isIPv6(addr)) return null;

  // Handle IPv4-embedded IPv6 suffix (e.g. ::ffff:192.0.2.128)
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4Int = ipv4ToInt(addr.slice(lastColon + 1));
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;

  const groups = halves.length === 2
    ? [...left, ...Array(missing).fill('0'), ...right]
    : left;
  if (groups.length !== 8) return null;

  let val = 0n;
  for (const g of groups) {
    const n = parseInt(g, 16);
    if (Number.isNaN(n) || n < 0 || n > 0xffff) return null;
    val = (val << 16n) + BigInt(n);
  }
  return val;
}

function suggestAuthorizedRule(rawIp, mode = 'exact') {
  const ip = normalizeIp(rawIp);
  if (!ip) return '';
  if (net.isIPv4(ip)) {
    if (ip === '127.0.0.1') return '127.0.0.1/32';
    if (mode === 'subnet') {
      const octets = ip.split('.');
      return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
    }
    return `${ip}/32`;
  }
  if (net.isIPv6(ip)) {
    if (ip === '::1') return '::1/128';
    // For IPv6 office Wi-Fi routers, phones & laptops rotate host suffixes within the same /64 prefix
    const val = ipv6ToBigInt(ip);
    if (val === null) return ip;
    const prefixMask = ((1n << 64n) - 1n) << 64n;
    const netVal = val & prefixMask;
    const hextets = [];
    for (let shift = 112n; shift >= 64n; shift -= 16n) {
      hextets.push(((netVal >> shift) & 0xffffn).toString(16));
    }
    return `${hextets.join(':')}::/64`;
  }
  return ip;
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

  // CIDR match for IPv4 (/0..32) and IPv6 (/0..128)
  if (pattern.includes('/')) {
    const [base, prefixStr] = pattern.split('/');
    const prefix = parseInt(prefixStr, 10);
    if (net.isIPv4(ip) && net.isIPv4(base) && !Number.isNaN(prefix) && prefix >= 0 && prefix <= 32) {
      const ipInt = ipv4ToInt(ip);
      const baseInt = ipv4ToInt(base);
      const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
      return (ipInt & mask) === (baseInt & mask);
    }
    if (net.isIPv6(ip) && net.isIPv6(base) && !Number.isNaN(prefix) && prefix >= 0 && prefix <= 128) {
      const ipVal = ipv6ToBigInt(ip);
      const baseVal = ipv6ToBigInt(base);
      if (ipVal !== null && baseVal !== null) {
        if (prefix === 0) return true;
        const shift = BigInt(128 - prefix);
        return (ipVal >> shift) === (baseVal >> shift);
      }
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
  suggestAuthorizedRule,
  ipMatchesRule,
  verifyOfficeNetwork
};
