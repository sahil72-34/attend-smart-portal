const express = require('express');
const { get, all, run, insert } = require('../db');
const { authenticate, requireRole, isEmployeeRole } = require('../middleware/auth');
const { createNotification, broadcastSyncEvent } = require('../services/notifier');
const { logAudit } = require('../services/audit');

const router = express.Router();

router.get('/', authenticate, async (req, res) => {
  try {
    const status = String(req.query.status || '').trim();
    const rows = isEmployeeRole(req.user.role)
      ? await all(
          `SELECT l.*, e.name AS employee_name, e.department
           FROM leave_requests l
           LEFT JOIN employees e ON e.emp_code = l.employee_code
           WHERE l.employee_code = ?
           ORDER BY l.id DESC LIMIT 100`,
          [req.user.employee_code || '__none__']
        )
      : await all(
          `SELECT l.*, e.name AS employee_name, e.department
           FROM leave_requests l
           LEFT JOIN employees e ON e.emp_code = l.employee_code
           ORDER BY CASE WHEN l.status = 'pending' THEN 0 ELSE 1 END, l.id DESC LIMIT 200`
        );

    const filtered = status ? rows.filter((r) => r.status === status) : rows;
    res.json({ leaves: filtered });
  } catch (err) {
    console.error('[List Leaves Error]', err);
    res.status(500).json({ error: 'Failed to fetch leave requests.' });
  }
});

router.post('/', authenticate, async (req, res) => {
  try {
    const empCode = isEmployeeRole(req.user.role)
      ? req.user.employee_code
      : String(req.body.employee_code || req.user.employee_code || '').trim();
    const leaveDate = String(req.body.leave_date || '').trim();
    const leaveType = ['casual', 'sick', 'earned', 'remote'].includes(req.body.leave_type) ? req.body.leave_type : 'casual';
    const reason = String(req.body.reason || '').trim();

    if (!empCode || !leaveDate || !reason) {
      return res.status(400).json({ error: 'Employee, leave_date, and reason are required.' });
    }

    const emp = await get('SELECT name FROM employees WHERE emp_code = ?', [empCode]);
    const ins = await insert(
      `INSERT INTO leave_requests (employee_code, leave_date, leave_type, reason, status, created_at)
       VALUES (?, ?, ?, ?, 'pending', ?)`,
      [empCode, leaveDate, leaveType, reason, new Date().toISOString()]
    );

    await createNotification({
      targetRole: 'hr',
      employeeCode: empCode,
      type: 'leave_requested',
      title: `Leave Request: ${emp?.name || empCode}`,
      message: `${emp?.name || empCode} requested ${leaveType} leave for ${leaveDate}: ${reason}`,
      severity: 'info'
    });

    await logAudit({
      req,
      action: 'LEAVE_REQUEST_CREATED',
      entityType: 'leave_request',
      entityId: ins.id,
      details: { empCode, leaveDate, leaveType }
    });
    broadcastSyncEvent('leaves', { employee_code: empCode });

    const created = await get('SELECT * FROM leave_requests WHERE id = ?', [ins.id]);
    res.status(201).json({ leave: created });
  } catch (err) {
    console.error('[Create Leave Error]', err);
    res.status(500).json({ error: 'Failed to submit leave request.' });
  }
});

router.patch('/:id/review', authenticate, requireRole('admin', 'super_admin', 'hr', 'manager'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const decision = req.body.decision === 'rejected' ? 'rejected' : 'approved';
    const notes = String(req.body.review_notes || '').trim();

    const leave = await get('SELECT * FROM leave_requests WHERE id = ?', [id]);
    if (!leave) return res.status(404).json({ error: 'Leave request not found.' });

    const nowIso = new Date().toISOString();
    await run(
      `UPDATE leave_requests SET status = ?, reviewed_by = ?, review_notes = ?, reviewed_at = ? WHERE id = ?`,
      [decision, req.user.username, notes, nowIso, id]
    );

    if (decision === 'approved') {
      const existingAtt = await get('SELECT id FROM attendance WHERE employee_code = ? AND date = ?', [leave.employee_code, leave.leave_date]);
      if (!existingAtt) {
        await insert(
          `INSERT INTO attendance (employee_code, date, status, marked_time, notes, marked_by, created_at, updated_at)
           VALUES (?, ?, 'OL', '09:00', ?, ?, ?, ?)`,
          [leave.employee_code, leave.leave_date, `Approved Leave (${leave.leave_type})`, req.user.username, nowIso, nowIso]
        );
      }
    }

    await createNotification({
      employeeCode: leave.employee_code,
      type: `leave_${decision}`,
      title: `Leave Request ${decision.toUpperCase()}`,
      message: `Your ${leave.leave_type} leave for ${leave.leave_date} was ${decision} by ${req.user.username}.${notes ? ` Note: ${notes}` : ''}`,
      severity: decision === 'approved' ? 'success' : 'warning'
    });

    await logAudit({
      req,
      action: `LEAVE_${decision.toUpperCase()}`,
      entityType: 'leave_request',
      entityId: id,
      details: { employee_code: leave.employee_code, leave_date: leave.leave_date }
    });

    const updated = await get('SELECT * FROM leave_requests WHERE id = ?', [id]);
    res.json({ leave: updated });
  } catch (err) {
    console.error('[Review Leave Error]', err);
    res.status(500).json({ error: 'Failed to review leave request.' });
  }
});

module.exports = router;
