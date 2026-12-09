const express = require('express');
const { get, all, run, insert } = require('../db');
const { authenticate, requireRole } = require('../middleware/auth');
const { createNotification } = require('../services/notifier');
const { logAudit } = require('../services/audit');
const { getPartsInTimezone } = require('../utils/time');

const router = express.Router();

router.get('/', authenticate, async (req, res) => {
  try {
    const conditions = [];
    const params = [];

    if (req.user.role === 'employee') {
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
    const rows = await all(
      `SELECT p.*, e.name AS employee_name, e.department
       FROM penalties p
       LEFT JOIN employees e ON e.emp_code = p.employee_code
       ${whereClause}
       ORDER BY p.id DESC
       LIMIT 300`,
      params
    );

    const summary = {
      total: rows.length,
      pending: rows.filter((r) => r.status === 'pending').length,
      approved: rows.filter((r) => r.status === 'approved' || r.status === 'adjusted').length,
      waived: rows.filter((r) => r.status === 'waived').length,
      repeatOffenders: new Set(rows.filter((r) => Number(r.is_repeat_offender) === 1).map((r) => r.employee_code)).size,
      totalApprovedAmount: rows
        .filter((r) => r.status === 'approved' || r.status === 'adjusted')
        .reduce((sum, r) => sum + Number(r.adjusted_amount !== null ? r.adjusted_amount : r.amount), 0)
    };

    res.json({ penalties: rows, summary });
  } catch (err) {
    console.error('[List Penalties Error]', err);
    res.status(500).json({ error: 'Failed to load penalties.' });
  }
});

router.post('/', authenticate, requireRole('admin', 'super_admin'), async (req, res) => {
  try {
    const empCode = String(req.body.employee_code || '').trim();
    const category = String(req.body.category || 'other').trim();
    const amount = Math.max(0, Number(req.body.amount || 0));
    const reason = String(req.body.reason || '').trim();
    const settings = await get('SELECT timezone, repeat_violation_threshold FROM office_settings WHERE id = 1');
    const violationDate = String(req.body.violation_date || getPartsInTimezone(new Date(), settings?.timezone).dateStr);

    if (!empCode || !reason) {
      return res.status(400).json({ error: 'Employee ID and reason are required.' });
    }
    const emp = await get('SELECT * FROM employees WHERE emp_code = ?', [empCode]);
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });

    const priorRow = await get('SELECT COUNT(*) AS cnt FROM penalties WHERE employee_code = ?', [empCode]);
    const repeatCount = Number(priorRow?.cnt || 0) + 1;
    const isRepeat = repeatCount >= Number(settings?.repeat_violation_threshold || 3) ? 1 : 0;

    const ins = await insert(
      `INSERT INTO penalties (
        employee_code, category, reference_type, violation_date, amount, status, repeat_count, is_repeat_offender, reason
      ) VALUES (?, ?, 'manual', ?, ?, 'pending', ?, ?, ?)`,
      [empCode, category, violationDate, amount, repeatCount, isRepeat, reason]
    );

    await createNotification({
      employeeCode: empCode,
      type: 'penalty_created',
      title: 'Penalty Logged (Pending Review)',
      message: `A ${category} penalty (${amount}) was logged on ${violationDate}: ${reason}`,
      severity: 'warning'
    });

    await logAudit({
      req,
      action: 'PENALTY_CREATED',
      entityType: 'penalty',
      entityId: ins.id,
      details: `${empCode} - ${category} (${amount})`
    });

    const penalty = await get('SELECT * FROM penalties WHERE id = ?', [ins.id]);
    res.status(201).json({ penalty });
  } catch (err) {
    console.error('[Create Penalty Error]', err);
    res.status(500).json({ error: 'Failed to create penalty.' });
  }
});

router.patch('/:id/review', authenticate, requireRole('admin', 'super_admin'), async (req, res) => {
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

    await createNotification({
      employeeCode: penalty.employee_code,
      type: 'penalty_reviewed',
      title: `Penalty ${newStatus.toUpperCase()}`,
      message: `Your ${penalty.category} penalty (${penalty.violation_date}) was ${newStatus} by ${req.user.full_name}. Final amount: ${adjustedAmount}.${adminNotes ? ' Note: ' + adminNotes : ''}`,
      severity: newStatus === 'waived' ? 'info' : 'warning'
    });

    await logAudit({
      req,
      action: `PENALTY_${newStatus.toUpperCase()}`,
      entityType: 'penalty',
      entityId: id,
      details: `Employee ${penalty.employee_code}: status=${newStatus}, amount=${adjustedAmount}`
    });

    const updated = await get(
      `SELECT p.*, e.name AS employee_name, e.department
       FROM penalties p LEFT JOIN employees e ON e.emp_code = p.employee_code
       WHERE p.id = ?`,
      [id]
    );
    res.json({ penalty: updated });
  } catch (err) {
    console.error('[Review Penalty Error]', err);
    res.status(500).json({ error: 'Failed to review penalty.' });
  }
});

module.exports = router;
