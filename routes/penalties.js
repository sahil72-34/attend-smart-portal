const express = require('express');
const { get, all, run } = require('../db');
const { authenticate, requireRole, isEmployeeRole } = require('../middleware/auth');
const { createNotification, buildWhatsAppLink, broadcastSyncEvent } = require('../services/notifier');
const { recordTieredPenaltyAndNotify } = require('../services/penaltyEngine');
const { logAudit } = require('../services/audit');
const { getPartsInTimezone, isProtectedFromManualLate } = require('../utils/time');

const router = express.Router();

router.get('/', authenticate, async (req, res) => {
  try {
    const conditions = [];
    const params = [];

    if (isEmployeeRole(req.user.role)) {
      conditions.push('p.employee_code = ?');
      params.push(req.user.employee_code || '__none__');
    } else if (req.query.employee_code) {
      conditions.push('p.employee_code = ?');
      params.push(String(req.query.employee_code).trim());
    }

    if (req.query.status && ['pending', 'approved', 'waived', 'adjusted'].includes(req.query.status)) {
      conditions.push('p.status = ?');
      params.push(req.query.status);
    }
    if (req.query.category && ['late', 'helmet', 'seatbelt', 'other'].includes(req.query.category)) {
      conditions.push('p.category = ?');
      params.push(req.query.category);
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const [rows, settings] = await Promise.all([
      all(
        `SELECT p.*, e.name AS employee_name, e.department, e.phone AS employee_phone
         FROM penalties p
         LEFT JOIN employees e ON e.emp_code = p.employee_code
         ${whereClause}
         ORDER BY p.id DESC
         LIMIT 300`,
        params
      ),
      get('SELECT company_whatsapp_number, company_name, currency_symbol FROM office_settings WHERE id = 1')
    ]);

    const companyWa = settings?.company_whatsapp_number || '9104630598';
    const enriched = rows.map((r) => {
      const text = r.whatsapp_message ||
        `[${settings?.company_name || 'AttendX'} | Company WhatsApp: ${companyWa}] Hello ${r.employee_name || r.employee_code}, ${r.category.toUpperCase()} notice on ${r.violation_date}: ${r.reason}`;
      return {
        ...r,
        whatsapp_link: buildWhatsAppLink(r.employee_phone, companyWa, text)
      };
    });

    const summary = {
      total: enriched.length,
      pending: enriched.filter((r) => r.status === 'pending').length,
      approved: enriched.filter((r) => r.status === 'approved' || r.status === 'adjusted').length,
      waived: enriched.filter((r) => r.status === 'waived').length,
      repeatOffenders: new Set(enriched.filter((r) => Number(r.is_repeat_offender) === 1).map((r) => r.employee_code)).size,
      totalApprovedAmount: enriched
        .filter((r) => r.status === 'approved' || r.status === 'adjusted')
        .reduce((sum, r) => sum + Number(r.adjusted_amount !== null ? r.adjusted_amount : r.amount), 0)
    };

    res.json({
      penalties: enriched,
      summary,
      company_whatsapp_number: companyWa
    });
  } catch (err) {
    console.error('[List Penalties Error]', err);
    res.status(500).json({ error: 'Failed to load penalties.' });
  }
});

router.post('/', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const empCode = String(req.body.employee_code || '').trim();
    const category = String(req.body.category || 'other').trim();
    const amount = Math.max(0, Number(req.body.amount || 0));
    const reason = String(req.body.reason || '').trim();
    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const nowParts = getPartsInTimezone(new Date(), settings?.timezone);
    const violationDate = String(req.body.violation_date || nowParts.dateStr);

    if (!empCode || !reason) {
      return res.status(400).json({ error: 'Employee ID and reason are required.' });
    }
    const emp = await get('SELECT * FROM employees WHERE emp_code = ?', [empCode]);
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });

    if (
      category === 'late' &&
      isProtectedFromManualLate(emp, violationDate, nowParts, settings?.office_start_time, settings?.grace_period_minutes)
    ) {
      return res.status(400).json({ error: 'Late penalty cannot be applied before shift late cutoff.' });
    }

    const penalty = await recordTieredPenaltyAndNotify({
      employee: emp,
      category,
      referenceType: 'manual',
      referenceId: null,
      violationDate,
      baseAmount: amount,
      reason,
      settings
    });

    await logAudit({
      req,
      action: 'PENALTY_CREATED',
      entityType: 'penalty',
      entityId: penalty.id,
      details: `${empCode} - ${category} (${amount}) tier=${penalty.tier_action}`
    });

    res.status(201).json({ penalty });
  } catch (err) {
    console.error('[Create Penalty Error]', err);
    res.status(500).json({ error: 'Failed to create penalty.' });
  }
});

router.patch('/:id/review', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const penalty = await get('SELECT * FROM penalties WHERE id = ?', [id]);
    if (!penalty) return res.status(404).json({ error: 'Penalty record not found.' });

    const decision = String(req.body.decision || '').trim(); // approve | adjust | waive
    if (!['approve', 'adjust', 'waive'].includes(decision)) {
      return res.status(400).json({ error: 'Decision must be approve, adjust, or waive.' });
    }

    const adminNotes = String(req.body.admin_notes || '').trim();
    const nowIso = new Date().toISOString();
    let newStatus = 'approved';
    let adjustedAmount = penalty.adjusted_amount;

    if (decision === 'approve') {
      newStatus = 'approved';
      adjustedAmount = penalty.amount;
    } else if (decision === 'adjust') {
      const val = Number(req.body.adjusted_amount);
      if (Number.isNaN(val) || val < 0) {
        return res.status(400).json({ error: 'Valid non-negative adjusted_amount is required.' });
      }
      newStatus = 'adjusted';
      adjustedAmount = val;
    } else if (decision === 'waive') {
      newStatus = 'waived';
      adjustedAmount = 0;
    }

    await run(
      `UPDATE penalties
       SET status = ?, adjusted_amount = ?, admin_notes = ?, reviewed_by = ?, reviewed_at = ?
       WHERE id = ?`,
      [newStatus, adjustedAmount, adminNotes, req.user.username, nowIso, id]
    );

    const emp = await get('SELECT * FROM employees WHERE emp_code = ?', [penalty.employee_code]);
    const settings = await get('SELECT company_whatsapp_number, currency_symbol FROM office_settings WHERE id = 1');
    const currency = settings?.currency_symbol || '₹';

    await createNotification({
      employeeCode: penalty.employee_code,
      type: 'penalty_reviewed',
      title: `Penalty ${newStatus.toUpperCase()}`,
      message: `Your ${penalty.category} penalty (${penalty.violation_date}) was ${newStatus} by ${req.user.full_name}. Final amount: ${currency}${adjustedAmount}.${adminNotes ? ' Note: ' + adminNotes : ''}`,
      severity: newStatus === 'waived' ? 'info' : 'warning',
      sendWhatsApp: newStatus === 'approved' || newStatus === 'adjusted',
      recipientPhone: emp?.phone || '',
      whatsappText: `Penalty Update from ${settings?.company_whatsapp_number || '9104630598'}: ${penalty.category.toUpperCase()} (${penalty.violation_date}) ${newStatus.toUpperCase()}. Payable: ${currency}${adjustedAmount}.`
    });

    await logAudit({
      req,
      action: `PENALTY_${newStatus.toUpperCase()}`,
      entityType: 'penalty',
      entityId: id,
      details: `Employee ${penalty.employee_code}: status=${newStatus}, amount=${adjustedAmount}`
    });

    const updated = await get(
      `SELECT p.*, e.name AS employee_name, e.department, e.phone AS employee_phone
       FROM penalties p LEFT JOIN employees e ON e.emp_code = p.employee_code
       WHERE p.id = ?`,
      [id]
    );
    broadcastSyncEvent('penalties', { id });
    res.json({ penalty: updated });
  } catch (err) {
    console.error('[Review Penalty Error]', err);
    res.status(500).json({ error: 'Failed to review penalty.' });
  }
});

router.post('/:id/whatsapp-send', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const penalty = await get(
      `SELECT p.*, e.name AS employee_name, e.phone AS employee_phone
       FROM penalties p LEFT JOIN employees e ON e.emp_code = p.employee_code
       WHERE p.id = ?`,
      [id]
    );
    if (!penalty) return res.status(404).json({ error: 'Penalty not found.' });

    const settings = await get('SELECT company_whatsapp_number, company_name, currency_symbol FROM office_settings WHERE id = 1');
    const companyWa = settings?.company_whatsapp_number || '9104630598';
    const currency = settings?.currency_symbol || '₹';
    const msg = penalty.whatsapp_message ||
      `[${settings?.company_name || 'AttendX'} | Company WhatsApp: ${companyWa}] Hello ${penalty.employee_name || penalty.employee_code}, ${penalty.category.toUpperCase()} (${penalty.violation_date}): ${penalty.reason}. Amount: ${currency}${penalty.adjusted_amount ?? penalty.amount}.`;

    await run('UPDATE penalties SET whatsapp_dispatched = 1, whatsapp_message = ? WHERE id = ?', [msg, id]);
    await createNotification({
      employeeCode: penalty.employee_code,
      type: 'whatsapp_notice_sent',
      title: `WhatsApp Notice Sent (${companyWa})`,
      message: msg,
      severity: 'warning',
      sendWhatsApp: true,
      recipientPhone: penalty.employee_phone || '',
      whatsappText: msg
    });

    await logAudit({
      req,
      action: 'PENALTY_WHATSAPP_SENT',
      entityType: 'penalty',
      entityId: id,
      details: `Dispatched WhatsApp notice from ${companyWa} to ${penalty.employee_code}`
    });

    const waLink = buildWhatsAppLink(penalty.employee_phone, companyWa, msg);

    res.json({ ok: true, whatsapp_link: waLink, message: msg });
  } catch (err) {
    console.error('[WhatsApp Send Error]', err);
    res.status(500).json({ error: 'Failed to trigger WhatsApp message.' });
  }
});

router.get('/employee-strikes/:empCode', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const empCode = String(req.params.empCode || '').trim();
    const emp = await get('SELECT emp_code, name, department, phone FROM employees WHERE emp_code = ?', [empCode]);
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });

    const [rows, settings] = await Promise.all([
      all('SELECT category, COUNT(*) AS cnt FROM penalties WHERE employee_code = ? GROUP BY category', [empCode]),
      get('SELECT late_penalty_amount, helmet_penalty_amount, seatbelt_penalty_amount, currency_symbol, company_whatsapp_number FROM office_settings WHERE id = 1')
    ]);

    const counts = { late: 0, helmet: 0, seatbelt: 0, other: 0 };
    for (const r of rows) {
      if (counts[r.category] !== undefined) counts[r.category] = Number(r.cnt || 0);
      else counts.other += Number(r.cnt || 0);
    }
    const total = counts.late + counts.helmet + counts.seatbelt + counts.other;
    res.json({
      employee: emp,
      counts,
      total,
      defaults: {
        late: Number(settings?.late_penalty_amount || 200),
        helmet: Number(settings?.helmet_penalty_amount || 500),
        seatbelt: Number(settings?.seatbelt_penalty_amount || 500),
        other: 200
      },
      currency: settings?.currency_symbol || '₹',
      company_whatsapp_number: settings?.company_whatsapp_number || '9104630598'
    });
  } catch (err) {
    console.error('[Employee Strikes Error]', err);
    res.status(500).json({ error: 'Failed to fetch employee strike history.' });
  }
});

router.post('/quick-whatsapp', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const empCode = String(req.body.employee_code || '').trim();
    const category = ['late', 'helmet', 'seatbelt', 'other'].includes(req.body.category)
      ? req.body.category
      : 'late';
    const forcePenalty = req.body.mode === 'force_penalty';
    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const nowParts = getPartsInTimezone(new Date(), settings?.timezone);
    const violationDate = String(req.body.violation_date || nowParts.dateStr);

    if (!empCode) {
      return res.status(400).json({ error: 'Please select an employee first.' });
    }
    const emp = await get('SELECT * FROM employees WHERE emp_code = ? AND is_active = 1', [empCode]);
    if (!emp) return res.status(404).json({ error: 'Active employee not found.' });

    if (
      category === 'late' &&
      isProtectedFromManualLate(emp, violationDate, nowParts, settings?.office_start_time, settings?.grace_period_minutes)
    ) {
      return res.status(400).json({ error: 'Late notice cannot be sent before shift late cutoff.' });
    }

    const defaultAmt = category === 'late'
      ? Number(settings?.late_penalty_amount || 200)
      : category === 'helmet'
        ? Number(settings?.helmet_penalty_amount || 500)
        : category === 'seatbelt'
          ? Number(settings?.seatbelt_penalty_amount || 500)
          : 200;
    const amount = req.body.amount !== undefined && req.body.amount !== '' && Number(req.body.amount) >= 0
      ? Number(req.body.amount)
      : defaultAmt;
    const reason = String(req.body.reason || '').trim() || `HR/Admin ${category.toUpperCase()} notice on ${violationDate}`;

    const penalty = await recordTieredPenaltyAndNotify({
      employee: emp,
      category,
      referenceType: 'quick_whatsapp',
      referenceId: null,
      violationDate,
      baseAmount: amount,
      reason,
      settings,
      forcePenalty
    });

    const companyWa = settings?.company_whatsapp_number || '9104630598';
    const waLink = buildWhatsAppLink(emp.phone, companyWa, penalty.whatsapp_message);

    await logAudit({
      req,
      action: 'PENALTY_QUICK_WHATSAPP',
      entityType: 'penalty',
      entityId: penalty.id,
      details: `${emp.name} (${empCode}) ${category} tier=${penalty.tier_action} force=${forcePenalty}`
    });

    res.status(201).json({
      ok: true,
      penalty,
      whatsapp_link: waLink,
      message: penalty.whatsapp_message,
      tier_action: penalty.tier_action,
      repeat_count: penalty.repeat_count
    });
  } catch (err) {
    console.error('[Quick WhatsApp Error]', err);
    res.status(500).json({ error: 'Failed to send WhatsApp notice.' });
  }
});

module.exports = router;
