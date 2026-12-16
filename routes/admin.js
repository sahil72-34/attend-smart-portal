const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { get, all, run, insert } = require('../db');
const { authenticate, requireRole } = require('../middleware/auth');
const { addSseClient, getNotificationsForUser, broadcastSyncEvent } = require('../services/notifier');
const { logAudit } = require('../services/audit');
const { getClientIp, suggestAuthorizedRule, verifyOfficeNetwork } = require('../utils/network');
const { validateTimeZone } = require('../utils/time');

const router = express.Router();

// ==================== SETTINGS ====================
router.get('/settings', authenticate, async (req, res) => {
  try {
    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const clientIp = getClientIp(req);
    let parsedIps = [];
    try {
      parsedIps = JSON.parse(settings.authorized_ips || '[]');
    } catch {
      parsedIps = [];
    }
    res.json({
      settings: {
        ...settings,
        authorized_ips_list: parsedIps,
        enforce_office_network: Boolean(Number(settings.enforce_office_network)),
        strict_wifi_only: Boolean(Number(settings.strict_wifi_only ?? 0)),
        email_enabled: Boolean(Number(settings.email_enabled)),
        whatsapp_enabled: Boolean(Number(settings.whatsapp_enabled)),
        auto_waive_first_penalty: Boolean(Number(settings.auto_waive_first_penalty ?? 1)),
        whatsapp_on_second_penalty: Boolean(Number(settings.whatsapp_on_second_penalty ?? 1)),
        whatsapp_on_third_penalty: Boolean(Number(settings.whatsapp_on_third_penalty ?? 1)),
        auto_mark_absent_enabled: Boolean(Number(settings.auto_mark_absent_enabled ?? 0)),
        auto_checkout_enabled: Boolean(Number(settings.auto_checkout_enabled ?? 0))
      },
      your_ip: clientIp
    });
  } catch (err) {
    console.error('[Get Settings Error]', err);
    res.status(500).json({ error: 'Failed to load settings.' });
  }
});

router.put('/settings', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const current = await get('SELECT * FROM office_settings WHERE id = 1');
    const companyName = String(req.body.company_name ?? current.company_name).trim() || 'AttendX Technologies';
    const officeStart = String(req.body.office_start_time ?? current.office_start_time).trim();
    const officeEnd = String(req.body.office_end_time ?? current.office_end_time).trim();
    const graceMin = Math.max(0, Math.min(180, parseInt(req.body.grace_period_minutes ?? current.grace_period_minutes, 10) || 0));
    const timezone = validateTimeZone(String(req.body.timezone ?? current.timezone).trim());
    const wifiLabel = String(req.body.office_wifi_label ?? current.office_wifi_label).trim();
    const enforceNet = req.body.enforce_office_network !== undefined
      ? (req.body.enforce_office_network ? 1 : 0)
      : current.enforce_office_network;
    const strictWifiOnly = req.body.strict_wifi_only !== undefined
      ? (req.body.strict_wifi_only ? 1 : 0)
      : (current.strict_wifi_only ?? 0);

    let ipsList = [];
    if (Array.isArray(req.body.authorized_ips_list)) {
      ipsList = req.body.authorized_ips_list.map((s) => String(s).trim()).filter(Boolean);
    } else if (typeof req.body.authorized_ips === 'string') {
      ipsList = req.body.authorized_ips.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
    } else {
      try {
        ipsList = JSON.parse(current.authorized_ips || '[]');
      } catch {
        ipsList = [];
      }
    }

    const currencySymbol = String(req.body.currency_symbol ?? current.currency_symbol).trim() || '₹';
    const latePen = Math.max(0, Number(req.body.late_penalty_amount ?? current.late_penalty_amount));
    const helmetPen = Math.max(0, Number(req.body.helmet_penalty_amount ?? current.helmet_penalty_amount));
    const seatbeltPen = Math.max(0, Number(req.body.seatbelt_penalty_amount ?? current.seatbelt_penalty_amount));
    const repeatThreshold = Math.max(1, parseInt(req.body.repeat_violation_threshold ?? current.repeat_violation_threshold, 10) || 3);
    const emailEnabled = req.body.email_enabled !== undefined ? (req.body.email_enabled ? 1 : 0) : current.email_enabled;
    const whatsappEnabled = req.body.whatsapp_enabled !== undefined ? (req.body.whatsapp_enabled ? 1 : 0) : current.whatsapp_enabled;
    const webhookUrl = String(req.body.webhook_url ?? current.webhook_url).trim();

    const companyWaNumber = String(req.body.company_whatsapp_number ?? current.company_whatsapp_number ?? '9104630598').trim() || '9104630598';
    const autoWaiveFirst = req.body.auto_waive_first_penalty !== undefined
      ? (req.body.auto_waive_first_penalty ? 1 : 0)
      : (current.auto_waive_first_penalty ?? 1);
    const waOnSecond = req.body.whatsapp_on_second_penalty !== undefined
      ? (req.body.whatsapp_on_second_penalty ? 1 : 0)
      : (current.whatsapp_on_second_penalty ?? 1);
    const waOnThird = req.body.whatsapp_on_third_penalty !== undefined
      ? (req.body.whatsapp_on_third_penalty ? 1 : 0)
      : (current.whatsapp_on_third_penalty ?? 1);
    const autoMarkAbsent = req.body.auto_mark_absent_enabled !== undefined
      ? (req.body.auto_mark_absent_enabled ? 1 : 0)
      : (current.auto_mark_absent_enabled ?? 0);
    const autoMarkAbsentAfter = String(req.body.auto_mark_absent_after ?? current.auto_mark_absent_after ?? '12:00').trim();
    const autoCheckout = req.body.auto_checkout_enabled !== undefined
      ? (req.body.auto_checkout_enabled ? 1 : 0)
      : (current.auto_checkout_enabled ?? 0);
    const autoCheckoutTime = String(req.body.auto_checkout_time ?? current.auto_checkout_time ?? '19:30').trim();
    const workingDays = String(req.body.working_days ?? current.working_days ?? 'Mon,Tue,Wed,Thu,Fri,Sat').trim();

    const nowIso = new Date().toISOString();

    await run(
      `UPDATE office_settings SET
        company_name = ?, office_start_time = ?, office_end_time = ?, grace_period_minutes = ?,
        timezone = ?, office_wifi_label = ?, authorized_ips = ?, enforce_office_network = ?, strict_wifi_only = ?,
        currency_symbol = ?, late_penalty_amount = ?, helmet_penalty_amount = ?, seatbelt_penalty_amount = ?,
        repeat_violation_threshold = ?, email_enabled = ?, whatsapp_enabled = ?, webhook_url = ?,
        company_whatsapp_number = ?, auto_waive_first_penalty = ?, whatsapp_on_second_penalty = ?,
        whatsapp_on_third_penalty = ?, auto_mark_absent_enabled = ?, auto_mark_absent_after = ?,
        auto_checkout_enabled = ?, auto_checkout_time = ?, working_days = ?, updated_at = ?
       WHERE id = 1`,
      [
        companyName, officeStart, officeEnd, graceMin, timezone, wifiLabel,
        JSON.stringify(ipsList), enforceNet, strictWifiOnly, currencySymbol, latePen, helmetPen, seatbeltPen,
        repeatThreshold, emailEnabled, whatsappEnabled, webhookUrl,
        companyWaNumber, autoWaiveFirst, waOnSecond, waOnThird,
        autoMarkAbsent, autoMarkAbsentAfter, autoCheckout, autoCheckoutTime, workingDays, nowIso
      ]
    );

    await logAudit({
      req,
      action: 'SETTINGS_UPDATED',
      entityType: 'office_settings',
      entityId: 1,
      details: `Updated settings (${officeStart}-${officeEnd}, grace ${graceMin}m, WA=${companyWaNumber}, autoAbsent=${autoMarkAbsent})`
    });

    const updated = await get('SELECT * FROM office_settings WHERE id = 1');
    res.json({
      settings: {
        ...updated,
        authorized_ips_list: ipsList,
        enforce_office_network: Boolean(Number(updated.enforce_office_network)),
        strict_wifi_only: Boolean(Number(updated.strict_wifi_only ?? 0)),
        email_enabled: Boolean(Number(updated.email_enabled)),
        whatsapp_enabled: Boolean(Number(updated.whatsapp_enabled)),
        auto_waive_first_penalty: Boolean(Number(updated.auto_waive_first_penalty)),
        whatsapp_on_second_penalty: Boolean(Number(updated.whatsapp_on_second_penalty)),
        whatsapp_on_third_penalty: Boolean(Number(updated.whatsapp_on_third_penalty)),
        auto_mark_absent_enabled: Boolean(Number(updated.auto_mark_absent_enabled)),
        auto_checkout_enabled: Boolean(Number(updated.auto_checkout_enabled))
      }
    });
  } catch (err) {
    console.error('[Update Settings Error]', err);
    res.status(500).json({ error: 'Failed to update settings.' });
  }
});

router.post('/settings/authorize-current-ip', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const current = await get('SELECT * FROM office_settings WHERE id = 1');
    const clientIp = getClientIp(req);
    const mode = String(req.body.mode || 'exact').trim().toLowerCase() === 'subnet' ? 'subnet' : 'exact';
    const customRule = String(req.body.rule || '').trim();
    const rule = customRule || suggestAuthorizedRule(clientIp, mode);

    if (!rule) {
      return res.status(400).json({ error: 'Could not detect a valid IP address for this connection.' });
    }

    let ipsList = [];
    try {
      ipsList = JSON.parse(current.authorized_ips || '[]');
      if (!Array.isArray(ipsList)) ipsList = [];
    } catch {
      ipsList = [];
    }

    const addedRules = [];
    if (!ipsList.includes(rule)) {
      ipsList.push(rule);
      addedRules.push(rule);
    }

    const nowIso = new Date().toISOString();
    await run(
      'UPDATE office_settings SET authorized_ips = ?, updated_at = ? WHERE id = 1',
      [JSON.stringify(ipsList), nowIso]
    );

    const updated = await get('SELECT * FROM office_settings WHERE id = 1');
    const network = verifyOfficeNetwork(req, updated);

    await logAudit({
      req,
      action: 'OFFICE_WIFI_IP_AUTHORIZED',
      entityType: 'office_settings',
      entityId: 1,
      details: `Authorized office Wi-Fi rule "${rule}" (detected IP: ${clientIp})`
    });

    broadcastSyncEvent('settings', { action: 'authorize_ip', rule });
    res.json({ ok: true, rule, addedRules, authorized_ips_list: ipsList, network });
  } catch (err) {
    console.error('[Authorize Current IP Error]', err);
    res.status(500).json({ error: 'Failed to authorize current office Wi-Fi IP.' });
  }
});

// ==================== NOTIFICATIONS ====================
router.get('/notifications', authenticate, async (req, res) => {
  try {
    const items = await getNotificationsForUser(req.user, req.query.limit || 60);
    const unreadCount = items.filter((n) => Number(n.is_read) === 0).length;
    res.json({ notifications: items, unreadCount });
  } catch (err) {
    console.error('[Get Notifications Error]', err);
    res.status(500).json({ error: 'Failed to load notifications.' });
  }
});

router.get('/notifications/stream', authenticate, (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  });
  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
  const remove = addSseClient(res, req.user);
  const heartbeat = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {
      clearInterval(heartbeat);
      remove();
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    remove();
  });
});

router.post('/notifications/read-all', authenticate, async (req, res) => {
  try {
    if (['admin', 'super_admin', 'hr', 'manager'].includes(req.user.role)) {
      await run(`UPDATE notifications SET is_read = 1 WHERE target_role IN ('admin', 'super_admin', 'hr', 'manager') OR user_id = ?`, [req.user.id]);
    } else if (['employee', 'remote_employee'].includes(req.user.role)) {
      await run(`UPDATE notifications SET is_read = 1 WHERE user_id = ? OR employee_code = ?`, [req.user.id, req.user.employee_code || '__none__']);
    } else {
      await run(`UPDATE notifications SET is_read = 1 WHERE user_id = ? OR target_role = 'guard'`, [req.user.id]);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[Read All Notifications Error]', err);
    res.status(500).json({ error: 'Failed to mark notifications read.' });
  }
});

router.patch('/notifications/:id/read', authenticate, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    await run('UPDATE notifications SET is_read = 1 WHERE id = ?', [id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('[Read Notification Error]', err);
    res.status(500).json({ error: 'Failed to update notification.' });
  }
});

// ==================== AUDIT LOGS & BACKUPS ====================
router.get('/audit-logs', authenticate, requireRole('admin', 'super_admin', 'hr', 'manager'), async (req, res) => {
  try {
    const rows = await all('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200');
    res.json({ logs: rows });
  } catch (err) {
    console.error('[Audit Logs Error]', err);
    res.status(500).json({ error: 'Failed to load audit logs.' });
  }
});

function getBackupDir() {
  if (process.env.BACKUP_DIR) return process.env.BACKUP_DIR;
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    return path.join(os.tmpdir(), 'attendx-backups');
  }
  return path.join(__dirname, '..', 'backups');
}

async function createDatabaseBackup(actorUsername = 'system') {
  const backupDir = getBackupDir();
  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  const snapshot = {
    exported_at: new Date().toISOString(),
    exported_by: actorUsername,
    employees: await all('SELECT * FROM employees'),
    users: await all('SELECT id, username, email, role, full_name, employee_code, is_active, created_at FROM users'),
    office_settings: await all('SELECT * FROM office_settings'),
    attendance: await all('SELECT * FROM attendance'),
    vehicles: await all('SELECT * FROM vehicles'),
    safety_verifications: await all('SELECT id, employee_code, vehicle_id, vehicle_number, vehicle_type, check_type, compliant, status_label, verification_date, verification_time, guard_user_id, guard_name, remarks, created_at FROM safety_verifications'),
    penalties: await all('SELECT * FROM penalties'),
    notifications: await all('SELECT * FROM notifications ORDER BY id DESC LIMIT 500')
  };

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `attendx-backup-${stamp}.json`;
  const filePath = path.join(backupDir, filename);
  const content = JSON.stringify(snapshot, null, 2);
  fs.writeFileSync(filePath, content, 'utf8');

  const summary = `emp:${snapshot.employees.length}, att:${snapshot.attendance.length}, safety:${snapshot.safety_verifications.length}, pen:${snapshot.penalties.length}`;
  await insert(
    `INSERT INTO backups (filename, created_by, size_bytes, record_summary) VALUES (?, ?, ?, ?)`,
    [filename, actorUsername, Buffer.byteLength(content, 'utf8'), summary]
  );

  return { filename, size_bytes: Buffer.byteLength(content, 'utf8'), record_summary: summary, snapshot };
}

router.get('/backups', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const rows = await all('SELECT * FROM backups ORDER BY id DESC LIMIT 50');
    res.json({ backups: rows });
  } catch (err) {
    console.error('[List Backups Error]', err);
    res.status(500).json({ error: 'Failed to load backups.' });
  }
});

router.post('/backups', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const backup = await createDatabaseBackup(req.user.username);
    await logAudit({
      req,
      action: 'BACKUP_CREATED',
      entityType: 'backup',
      entityId: backup.filename,
      details: backup.record_summary
    });
    res.status(201).json({
      backup: {
        filename: backup.filename,
        size_bytes: backup.size_bytes,
        record_summary: backup.record_summary
      }
    });
  } catch (err) {
    console.error('[Create Backup Error]', err);
    res.status(500).json({ error: 'Failed to create backup.' });
  }
});

router.get('/backups/:filename/download', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const safeName = path.basename(req.params.filename);
    if (!/^attendx-backup-[\w-]+\.json$/.test(safeName)) {
      return res.status(400).json({ error: 'Invalid backup filename.' });
    }
    const backupDir = getBackupDir();
    const filePath = path.join(backupDir, safeName);
    if (!fs.existsSync(filePath)) {
      const live = await createDatabaseBackup(req.user.username);
      res.setHeader('Content-Disposition', `attachment; filename="${live.filename}"`);
      res.setHeader('Content-Type', 'application/json');
      return res.send(JSON.stringify(live.snapshot, null, 2));
    }
    return res.download(filePath, safeName);
  } catch (err) {
    console.error('[Download Backup Error]', err);
    res.status(500).json({ error: 'Failed to download backup.' });
  }
});

module.exports = {
  router,
  createDatabaseBackup
};
