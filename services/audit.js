const { insert } = require('../db');
const { getClientIp } = require('../utils/network');

async function logAudit({ req = null, user = null, action, entityType = '', entityId = '', details = '' }) {
  try {
    const actor = user || (req && req.user) || {};
    const ip = req ? getClientIp(req) : '';
    const detailStr = typeof details === 'string' ? details : JSON.stringify(details);
    await insert(
      `INSERT INTO audit_logs (user_id, username, role, action, entity_type, entity_id, details, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        actor.id || null,
        actor.username || 'system',
        actor.role || 'system',
        action,
        entityType,
        String(entityId || ''),
        detailStr,
        ip
      ]
    );
  } catch (err) {
    console.error('[AuditLog Error]', err.message);
  }
}

module.exports = { logAudit };
