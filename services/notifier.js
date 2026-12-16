const { insert, get, all } = require('../db');

/**
 * In-memory SSE subscriber registry for real-time in-app notifications.
 * Falls back cleanly in serverless environments via database polling.
 */
const subscribers = new Set();

function addSseClient(res, user) {
  const client = { res, user };
  subscribers.add(client);
  return () => subscribers.delete(client);
}

function broadcastNotification(record) {
  const payload = `event: notification\ndata: ${JSON.stringify(record)}\n\n`;
  for (const client of subscribers) {
    const matchesUser = record.user_id && Number(record.user_id) === Number(client.user.id);
    const matchesEmp = record.employee_code && client.user.employee_code === record.employee_code;
    const isManager = ['admin', 'super_admin', 'hr', 'manager'].includes(client.user.role);
    const matchesRole = record.target_role && (
      record.target_role === client.user.role ||
      (['admin', 'hr', 'manager'].includes(record.target_role) && isManager)
    );
    const isBroadcast = !record.user_id && !record.target_role && !record.employee_code;
    if (matchesUser || matchesEmp || matchesRole || isBroadcast) {
      try {
        client.res.write(payload);
      } catch {
        subscribers.delete(client);
      }
    }
  }
}

function broadcastSyncEvent(topic, data = {}) {
  const payload = `event: sync\ndata: ${JSON.stringify({ topic, ...data, ts: Date.now() })}\n\n`;
  for (const client of subscribers) {
    try {
      client.res.write(payload);
    } catch {
      subscribers.delete(client);
    }
  }
}

function normalizePhoneForWhatsApp(rawPhone) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

function buildWhatsAppLink(recipientPhone, companyWaNumber, text) {
  const targetPhone = normalizePhoneForWhatsApp(recipientPhone || '');
  const fallback = normalizePhoneForWhatsApp(companyWaNumber || '9104630598') || '919104630598';
  return `https://wa.me/${targetPhone || fallback}?text=${encodeURIComponent(text || '')}`;
}

/**
 * Dispatches outbound WhatsApp (Cloud API when token is set, or ready-to-send company link from 9104630598),
 * Email, and Webhook integrations without blocking the primary HTTP request.
 */
async function dispatchExternalChannels(notification, settings, options = {}) {
  let emailStatus = 'disabled';
  let whatsappStatus = 'disabled';
  const companyWa = (settings && settings.company_whatsapp_number) || '9104630598';

  if (settings && Number(settings.email_enabled) || options.sendEmail) {
    const toEmail = String(options.recipientEmail || '').trim();
    const subject = String(options.emailSubject || notification.title || 'TEJASKP AI Notification');
    const textBody = String(options.emailText || notification.message || '');
    if (process.env.RESEND_API_KEY && toEmail) {
      emailStatus = 'sent_resend';
      fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: process.env.EMAIL_FROM || 'TEJASKP AI <alerts@tejaskp.ai>',
          to: [toEmail],
          subject,
          text: textBody
        })
      }).catch(() => {});
    } else if (process.env.SMTP_HOST) {
      emailStatus = 'queued';
    } else if (options.sendEmail) {
      emailStatus = toEmail ? `alert_logged_${toEmail}` : 'alert_logged_email';
    } else {
      emailStatus = 'ready_needs_smtp_env';
    }
  }

  if (settings && Number(settings.whatsapp_enabled)) {
    const recipientPhone = normalizePhoneForWhatsApp(options.recipientPhone || '');
    const waText = options.whatsappText || notification.message;

    if (process.env.WHATSAPP_API_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID && recipientPhone) {
      whatsappStatus = 'sent_cloud_api';
      fetch(`https://graph.facebook.com/v20.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_API_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: recipientPhone,
          type: 'text',
          text: { body: `[From Company WhatsApp: ${companyWa}]\n${waText}` }
        })
      }).catch(() => {});
    } else if (options.sendWhatsApp) {
      whatsappStatus = `ready_from_${companyWa}`;
    } else {
      whatsappStatus = `enabled_${companyWa}`;
    }
  }

  const webhookUrl = (settings && settings.webhook_url) || process.env.NOTIFICATION_WEBHOOK_URL || '';
  if (webhookUrl && /^https?:\/\//i.test(webhookUrl)) {
    fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: notification.type,
        title: notification.title,
        message: notification.message,
        severity: notification.severity,
        employee_code: notification.employee_code,
        company_whatsapp: companyWa,
        recipient_phone: options.recipientPhone || '',
        whatsapp_text: options.whatsappText || '',
        created_at: notification.created_at
      })
    }).catch(() => {});
  }

  return { emailStatus, whatsappStatus };
}

async function createNotification({
  userId = null,
  targetRole = null,
  employeeCode = null,
  type,
  title,
  message,
  severity = 'info',
  sendWhatsApp = false,
  recipientPhone = '',
  whatsappText = '',
  sendEmail = false,
  recipientEmail = '',
  emailSubject = '',
  emailText = ''
}) {
  const settings = await get(
    'SELECT email_enabled, whatsapp_enabled, webhook_url, company_whatsapp_number FROM office_settings WHERE id = 1'
  );
  const nowIso = new Date().toISOString();

  const tempRecord = { type, title, message, severity, employee_code: employeeCode, created_at: nowIso };
  const { emailStatus, whatsappStatus } = await dispatchExternalChannels(tempRecord, settings, {
    sendWhatsApp,
    recipientPhone,
    whatsappText,
    sendEmail,
    recipientEmail,
    emailSubject,
    emailText
  });

  const res = await insert(
    `INSERT INTO notifications (
      user_id, target_role, employee_code, type, title, message, severity, is_read, email_status, whatsapp_status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    [userId, targetRole, employeeCode, type, title, message, severity, emailStatus, whatsappStatus, nowIso]
  );

  const created = await get('SELECT * FROM notifications WHERE id = ?', [res.id]);
  if (created) {
    broadcastNotification(created);
  }
  return created;
}

async function getNotificationsForUser(user, limit = 60) {
  const safeLimit = Math.min(200, Math.max(1, parseInt(limit, 10) || 60));
  if (['super_admin', 'admin', 'hr', 'manager'].includes(user.role)) {
    return all(
      `SELECT * FROM notifications
       WHERE target_role IN ('admin', 'super_admin', 'hr', 'manager') OR user_id = ?
       ORDER BY id DESC LIMIT ?`,
      [user.id, safeLimit]
    );
  }
  if (['employee', 'remote_employee'].includes(user.role)) {
    return all(
      `SELECT * FROM notifications
       WHERE user_id = ? OR employee_code = ? OR target_role IN ('employee', 'remote_employee')
       ORDER BY id DESC LIMIT ?`,
      [user.id, user.employee_code || '__none__', safeLimit]
    );
  }
  return all(
    `SELECT * FROM notifications
     WHERE user_id = ? OR target_role = 'guard'
     ORDER BY id DESC LIMIT ?`,
    [user.id, safeLimit]
  );
}

module.exports = {
  addSseClient,
  broadcastSyncEvent,
  createNotification,
  getNotificationsForUser,
  normalizePhoneForWhatsApp,
  buildWhatsAppLink
};
