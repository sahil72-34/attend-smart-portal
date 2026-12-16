const express = require('express');
const { get, all } = require('../db');
const { authenticate, requireRole, isEmployeeRole } = require('../middleware/auth');
const { getPartsInTimezone, getDateRangeBounds } = require('../utils/time');

const router = express.Router();
const VALID_STATUSES = ['P', 'A', 'L', 'HD', 'WFH', 'OL'];

router.get('/attendance', authenticate, async (req, res) => {
  try {
    const settings = await get('SELECT timezone FROM office_settings WHERE id = 1');
    const tz = settings?.timezone || 'Asia/Kolkata';
    const today = getPartsInTimezone(new Date(), tz).dateStr;

    const period = String(req.query.period || 'monthly');
    const baseDate = req.query.date || today;
    const bounds = getDateRangeBounds(period, baseDate, tz);
    const from = req.query.from || bounds.from;
    const to = req.query.to || bounds.to;
    const status = req.query.status || '';
    const q = String(req.query.q || '').trim().toLowerCase();

    const isEmp = isEmployeeRole(req.user.role);
    const empCondition = isEmp ? 'AND e.emp_code = ?' : '';
    const empParams = isEmp ? [req.user.employee_code || '__none__'] : [];

    const employees = await all(
      `SELECT * FROM employees e WHERE e.is_active = 1 ${empCondition} ORDER BY e.emp_code ASC`,
      empParams
    );

    const conditions = ['a.date >= ?', 'a.date <= ?'];
    const params = [from, to];
    if (isEmp) {
      conditions.push('a.employee_code = ?');
      params.push(req.user.employee_code || '__none__');
    }
    if (status && VALID_STATUSES.includes(status)) {
      conditions.push('a.status = ?');
      params.push(status);
    }

    let records = await all(
      `SELECT a.*, e.name AS employee_name, e.department
       FROM attendance a
       LEFT JOIN employees e ON e.emp_code = a.employee_code
       WHERE ${conditions.join(' AND ')}
       ORDER BY a.date DESC, a.employee_code ASC`,
      params
    );

    if (q) {
      records = records.filter(
        (r) =>
          r.employee_code.toLowerCase().includes(q) ||
          (r.employee_name || '').toLowerCase().includes(q) ||
          (r.department || '').toLowerCase().includes(q)
      );
    }

    const filteredEmps = q
      ? employees.filter(
          (e) =>
            e.emp_code.toLowerCase().includes(q) ||
            e.name.toLowerCase().includes(q) ||
            e.department.toLowerCase().includes(q)
        )
      : employees;

    const employeeSummary = filteredEmps.map((emp) => {
      const empRows = records.filter((r) => r.employee_code === emp.emp_code);
      const present = empRows.filter((r) => r.status === 'P').length;
      const wfh = empRows.filter((r) => r.status === 'WFH').length;
      const absent = empRows.filter((r) => r.status === 'A').length;
      const late = empRows.filter((r) => r.status === 'L').length;
      const halfDay = empRows.filter((r) => r.status === 'HD').length;
      const onLeave = empRows.filter((r) => r.status === 'OL').length;
      const hours = Math.round(empRows.reduce((s, r) => s + Number(r.working_hours || 0), 0) * 100) / 100;
      const total = present + wfh + absent + late + halfDay;
      const pct = total ? Math.round(((present + wfh + (late + halfDay) * 0.5) / total) * 100) : 0;
      const lastRec = empRows[0] || null;
      return {
        emp_code: emp.emp_code,
        name: emp.name,
        department: emp.department,
        present: present + wfh,
        absent,
        late,
        half_day: halfDay,
        on_leave: onLeave,
        last_marked_time: lastRec ? (lastRec.check_in_hhmm || lastRec.marked_time || '-') : '-',
        total_hours: hours,
        attendance_pct: pct
      };
    });

    res.json({
      period,
      from,
      to,
      records,
      employeeSummary
    });
  } catch (err) {
    console.error('[Attendance Report Error]', err);
    res.status(500).json({ error: 'Failed to generate attendance report.' });
  }
});

router.get('/safety', authenticate, requireRole('admin', 'super_admin', 'hr', 'manager', 'guard', 'employee', 'remote_employee'), async (req, res) => {
  try {
    const settings = await get('SELECT timezone FROM office_settings WHERE id = 1');
    const tz = settings?.timezone || 'Asia/Kolkata';
    const today = getPartsInTimezone(new Date(), tz).dateStr;
    const bounds = getDateRangeBounds(String(req.query.period || 'monthly'), req.query.date || today, tz);
    const from = req.query.from || bounds.from;
    const to = req.query.to || bounds.to;
    const checkType = req.query.check_type || '';
    const compliant = req.query.compliant;
    const q = String(req.query.q || '').trim().toLowerCase();

    const conditions = ['sv.verification_date >= ?', 'sv.verification_date <= ?'];
    const params = [from, to];
    const isEmp = isEmployeeRole(req.user.role);

    if (isEmp) {
      conditions.push('sv.employee_code = ?');
      params.push(req.user.employee_code || '__none__');
    }
    if (checkType && ['helmet', 'seatbelt', 'general'].includes(checkType)) {
      conditions.push('sv.check_type = ?');
      params.push(checkType);
    }
    if (compliant === '0' || compliant === '1') {
      conditions.push('sv.compliant = ?');
      params.push(Number(compliant));
    }

    let verifications = await all(
      `SELECT sv.*, e.name AS employee_name, e.department
       FROM safety_verifications sv
       LEFT JOIN employees e ON e.emp_code = sv.employee_code
       WHERE ${conditions.join(' AND ')}
       ORDER BY sv.id DESC`,
      params
    );

    if (q) {
      verifications = verifications.filter(
        (v) =>
          v.employee_code.toLowerCase().includes(q) ||
          (v.employee_name || '').toLowerCase().includes(q) ||
          (v.vehicle_number || '').toLowerCase().includes(q) ||
          (v.guard_name || '').toLowerCase().includes(q)
      );
    }

    const vehicles = await all(
      isEmp
        ? `SELECT v.*, e.name AS employee_name, e.department FROM vehicles v LEFT JOIN employees e ON e.emp_code = v.employee_code WHERE v.is_active = 1 AND v.employee_code = ?`
        : `SELECT v.*, e.name AS employee_name, e.department FROM vehicles v LEFT JOIN employees e ON e.emp_code = v.employee_code WHERE v.is_active = 1`,
      isEmp ? [req.user.employee_code || '__none__'] : []
    );

    const empMap = new Map();
    for (const v of verifications) {
      if (!empMap.has(v.employee_code)) {
        empMap.set(v.employee_code, {
          emp_code: v.employee_code,
          name: v.employee_name || v.employee_code,
          department: v.department || '-',
          total_checks: 0,
          helmet_violations: 0,
          seatbelt_violations: 0,
          compliant_checks: 0
        });
      }
      const row = empMap.get(v.employee_code);
      row.total_checks++;
      if (Number(v.compliant) === 1) {
        row.compliant_checks++;
      } else {
        if (v.check_type === 'helmet') row.helmet_violations++;
        if (v.check_type === 'seatbelt') row.seatbelt_violations++;
      }
    }

    res.json({
      from,
      to,
      verifications,
      vehicles,
      employeeSafetySummary: Array.from(empMap.values())
    });
  } catch (err) {
    console.error('[Safety Report Error]', err);
    res.status(500).json({ error: 'Failed to generate safety report.' });
  }
});

module.exports = router;
