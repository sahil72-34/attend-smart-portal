const express = require('express');
const { get, all, run, insert } = require('../db');
const { authenticate, requireRole } = require('../middleware/auth');
const { verifyOfficeNetwork } = require('../utils/network');
const {
  getPartsInTimezone,
  evaluateCheckInStatus,
  calculateWorkingHours
} = require('../utils/time');
const { createNotification } = require('../services/notifier');
const { logAudit } = require('../services/audit');

const router = express.Router();

router.get('/network-status', authenticate, async (req, res) => {
  try {
    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const netStatus = verifyOfficeNetwork(req, settings || {});
    const nowParts = getPartsInTimezone(new Date(), settings?.timezone || 'Asia/Kolkata');
    res.json({ network: netStatus, server_time: nowParts });
  } catch (err) {
    console.error('[Network Status Error]', err);
    res.status(500).json({ error: 'Failed to inspect network status.' });
  }
});

router.get('/', authenticate, async (req, res) => {
  try {
    const settings = await get('SELECT timezone FROM office_settings WHERE id = 1');
    const today = getPartsInTimezone(new Date(), settings?.timezone || 'Asia/Kolkata').dateStr;
    const date = req.query.date || '';
    const from = req.query.from || '';
    const to = req.query.to || '';
    const status = req.query.status || '';
    const empCodeParam = req.query.employee_code || '';

    const conditions = [];
    const params = [];

    if (req.user.role === 'employee') {
      conditions.push('a.employee_code = ?');
      params.push(req.user.employee_code || '__none__');
    } else if (empCodeParam) {
      conditions.push('a.employee_code = ?');
      params.push(empCodeParam);
    }

    if (date) {
      conditions.push('a.date = ?');
      params.push(date);
    } else if (from && to) {
      conditions.push('a.date >= ? AND a.date <= ?');
      params.push(from, to);
    } else if (!req.query.all) {
      conditions.push('a.date = ?');
      params.push(today);
    }

    if (status && ['P', 'A', 'L'].includes(status)) {
      conditions.push('a.status = ?');
      params.push(status);
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await all(
      `SELECT a.*, e.name AS employee_name, e.department, e.designation
       FROM attendance a
       LEFT JOIN employees e ON e.emp_code = a.employee_code
       ${whereClause}
       ORDER BY a.date DESC, a.employee_code ASC
       LIMIT 500`,
      params
    );

    res.json({ records: rows, today });
  } catch (err) {
    console.error('[List Attendance Error]', err);
    res.status(500).json({ error: 'Failed to fetch attendance records.' });
  }
});

router.get('/summary', authenticate, async (req, res) => {
  try {
    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const tz = settings?.timezone || 'Asia/Kolkata';
    const selectedDate = req.query.date || getPartsInTimezone(new Date(), tz).dateStr;

    if (req.user.role === 'employee') {
      const code = req.user.employee_code || '__none__';
      const myRecords = await all(
        'SELECT * FROM attendance WHERE employee_code = ? ORDER BY date DESC LIMIT 90',
        [code]
      );
      const todayRec = myRecords.find((r) => r.date === selectedDate) || null;
      let present = 0, absent = 0, late = 0, totalHours = 0;
      for (const r of myRecords) {
        if (r.status === 'P') present++;
        else if (r.status === 'A') absent++;
        else if (r.status === 'L') late++;
        totalHours += Number(r.working_hours || 0);
      }
      const totalMarked = present + absent + late;
      const pct = totalMarked ? Math.round(((present + late * 0.5) / totalMarked) * 100) : 0;

      return res.json({
        date: selectedDate,
        todayRecord: todayRec,
        kpis: {
          present,
          absent,
          late,
          totalMarked,
          attendancePct: pct,
          totalWorkingHours: Math.round(totalHours * 100) / 100
        },
        history: myRecords
      });
    }

    // Admin / Super Admin summary
    const employees = await all('SELECT * FROM employees WHERE is_active = 1 ORDER BY emp_code ASC');
    const dayRows = await all('SELECT * FROM attendance WHERE date = ?', [selectedDate]);
    const dayMap = new Map(dayRows.map((r) => [r.employee_code, r]));

    const allRows = await all('SELECT employee_code, status, working_hours, date FROM attendance');
    const empStatsMap = new Map();
    for (const r of allRows) {
      if (!empStatsMap.has(r.employee_code)) {
        empStatsMap.set(r.employee_code, { present: 0, absent: 0, late: 0, hours: 0 });
      }
      const s = empStatsMap.get(r.employee_code);
      if (r.status === 'P') s.present++;
      else if (r.status === 'A') s.absent++;
      else if (r.status === 'L') s.late++;
      s.hours += Number(r.working_hours || 0);
    }

    let presentToday = 0, absentToday = 0, lateToday = 0;
    const register = employees.map((emp) => {
      const todayRec = dayMap.get(emp.emp_code) || null;
      if (todayRec) {
        if (todayRec.status === 'P') presentToday++;
        else if (todayRec.status === 'A') absentToday++;
        else if (todayRec.status === 'L') lateToday++;
      }
      const st = empStatsMap.get(emp.emp_code) || { present: 0, absent: 0, late: 0, hours: 0 };
      const total = st.present + st.absent + st.late;
      const pct = total ? Math.round(((st.present + st.late * 0.5) / total) * 100) : 0;
      return {
        ...emp,
        todayStatus: todayRec ? todayRec.status : '',
        todayRecord: todayRec,
        stats: {
          present: st.present,
          absent: st.absent,
          late: st.late,
          totalHours: Math.round(st.hours * 100) / 100,
          pct
        }
      };
    });

    // Build 7-day trend ending on selectedDate
    const trend = [];
    const [y, m, d] = selectedDate.split('-').map(Number);
    for (let offset = 6; offset >= 0; offset--) {
      const dt = new Date(Date.UTC(y, m - 1, d - offset));
      const dtStr = dt.toISOString().slice(0, 10);
      const dayEntries = allRows.filter((r) => r.date === dtStr);
      trend.push({
        date: dtStr,
        present: dayEntries.filter((r) => r.status === 'P').length,
        late: dayEntries.filter((r) => r.status === 'L').length,
        absent: dayEntries.filter((r) => r.status === 'A').length
      });
    }

    res.json({
      date: selectedDate,
      kpis: {
        totalMembers: employees.length,
        presentToday,
        absentToday,
        lateToday
      },
      register,
      trend
    });
  } catch (err) {
    console.error('[Attendance Summary Error]', err);
    res.status(500).json({ error: 'Failed to load attendance summary.' });
  }
});

router.post('/check-in', authenticate, requireRole('employee', 'admin', 'super_admin'), async (req, res) => {
  try {
    const employeeCode = req.user.role === 'employee'
      ? req.user.employee_code
      : String(req.body.employee_code || req.user.employee_code || '').trim();

    if (!employeeCode) {
      return res.status(400).json({ error: 'Employee profile is not linked to this account.' });
    }

    const emp = await get('SELECT * FROM employees WHERE emp_code = ? AND is_active = 1', [employeeCode]);
    if (!emp) {
      return res.status(404).json({ error: 'Active employee record not found.' });
    }

    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const netCheck = verifyOfficeNetwork(req, settings);

    if (!netCheck.allowed) {
      await logAudit({
        req,
        action: 'CHECKIN_BLOCKED_NETWORK',
        entityType: 'attendance',
        entityId: employeeCode,
        details: `Blocked from IP ${netCheck.clientIp}`
      });
      return res.status(403).json({
        error: `Check-in denied: Your connection (${netCheck.clientIp}) is outside the authorized company network (${netCheck.networkName}). Connect to office Wi-Fi and try again.`,
        network: netCheck
      });
    }

    const now = new Date();
    const nowParts = getPartsInTimezone(now, settings.timezone);

    // Prevent duplicate check-in
    const existing = await get(
      'SELECT * FROM attendance WHERE employee_code = ? AND date = ?',
      [employeeCode, nowParts.dateStr]
    );
    if (existing && existing.check_in_time) {
      return res.status(409).json({
        error: `Duplicate check-in prevented. Already checked in today at ${existing.check_in_hhmm}.`,
        record: existing
      });
    }

    const evalRes = evaluateCheckInStatus(
      nowParts.minutesOfDay,
      settings.office_start_time,
      settings.grace_period_minutes
    );
    const nowIso = now.toISOString();

    let attendanceId;
    if (existing) {
      await run(
        `UPDATE attendance
         SET check_in_time = ?, check_in_hhmm = ?, status = ?, late_minutes = ?,
             network_verified = ?, client_ip = ?, network_rule = ?, marked_by = 'self', updated_at = ?
         WHERE id = ?`,
        [
          nowIso,
          nowParts.hhmm,
          evalRes.status,
          evalRes.lateMinutes,
          netCheck.isAuthorizedNetwork ? 1 : 0,
          netCheck.clientIp,
          netCheck.matchedRule || 'bypassed',
          nowIso,
          existing.id
        ]
      );
      attendanceId = existing.id;
    } else {
      const ins = await insert(
        `INSERT INTO attendance (
          employee_code, date, check_in_time, check_in_hhmm, status, late_minutes,
          network_verified, client_ip, network_rule, marked_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'self', ?, ?)`,
        [
          employeeCode,
          nowParts.dateStr,
          nowIso,
          nowParts.hhmm,
          evalRes.status,
          evalRes.lateMinutes,
          netCheck.isAuthorizedNetwork ? 1 : 0,
          netCheck.clientIp,
          netCheck.matchedRule || 'bypassed',
          nowIso,
          nowIso
        ]
      );
      attendanceId = ins.id;
    }

    // Notifications & Late Penalty (pending Admin review)
    if (evalRes.status === 'L') {
      const priorLate = await get(
        `SELECT COUNT(*) AS cnt FROM penalties WHERE employee_code = ? AND category = 'late'`,
        [employeeCode]
      );
      const repeatCount = Number(priorLate?.cnt || 0) + 1;
      const isRepeat = repeatCount >= Number(settings.repeat_violation_threshold || 3) ? 1 : 0;

      await insert(
        `INSERT INTO penalties (
          employee_code, category, reference_type, reference_id, violation_date,
          amount, status, repeat_count, is_repeat_offender, reason
        ) VALUES (?, 'late', 'attendance', ?, ?, ?, 'pending', ?, ?, ?)`,
        [
          employeeCode,
          attendanceId,
          nowParts.dateStr,
          Number(settings.late_penalty_amount || 0),
          repeatCount,
          isRepeat,
          `Late check-in at ${nowParts.hhmm} (${evalRes.lateMinutes} min after ${settings.office_start_time})`
        ]
      );

      await createNotification({
        employeeCode,
        type: 'employee_late',
        title: 'Late Check-in Recorded',
        message: `You checked in at ${nowParts.hhmm} (${evalRes.lateMinutes} mins late). Marked as Late pending admin review.`,
        severity: 'warning'
      });

      await createNotification({
        targetRole: 'admin',
        employeeCode,
        type: 'admin_late_alert',
        title: `Late Arrival: ${emp.name} (${employeeCode})`,
        message: `${emp.name} checked in late at ${nowParts.hhmm} (+${evalRes.lateMinutes} mins).`,
        severity: 'warning'
      });
    } else {
      await createNotification({
        employeeCode,
        type: 'checkin_confirmed',
        title: 'Check-in Confirmed',
        message: `Checked in on time at ${nowParts.hhmm} via ${netCheck.networkName}.`,
        severity: 'success'
      });
    }

    await logAudit({
      req,
      action: 'ATTENDANCE_CHECK_IN',
      entityType: 'attendance',
      entityId: attendanceId,
      details: `${employeeCode} checked in at ${nowParts.hhmm} (${evalRes.status})`
    });

    const record = await get('SELECT * FROM attendance WHERE id = ?', [attendanceId]);
    res.status(201).json({ record, network: netCheck });
  } catch (err) {
    console.error('[Check-In Error]', err);
    res.status(500).json({ error: 'Check-in failed.' });
  }
});

router.post('/check-out', authenticate, requireRole('employee', 'admin', 'super_admin'), async (req, res) => {
  try {
    const employeeCode = req.user.role === 'employee'
      ? req.user.employee_code
      : String(req.body.employee_code || req.user.employee_code || '').trim();

    if (!employeeCode) {
      return res.status(400).json({ error: 'Employee profile is not linked to this account.' });
    }

    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const netCheck = verifyOfficeNetwork(req, settings);
    if (!netCheck.allowed) {
      return res.status(403).json({
        error: `Check-out denied: Your IP (${netCheck.clientIp}) is not on the authorized company network.`,
        network: netCheck
      });
    }

    const now = new Date();
    const nowParts = getPartsInTimezone(now, settings.timezone);
    const existing = await get(
      'SELECT * FROM attendance WHERE employee_code = ? AND date = ?',
      [employeeCode, nowParts.dateStr]
    );

    if (!existing || !existing.check_in_time) {
      return res.status(400).json({ error: 'No check-in found for today. Please check in first.' });
    }
    if (existing.check_out_time) {
      return res.status(409).json({
        error: `Already checked out today at ${existing.check_out_hhmm}.`,
        record: existing
      });
    }

    const nowIso = now.toISOString();
    const workingHours = calculateWorkingHours(existing.check_in_time, nowIso);

    await run(
      `UPDATE attendance
       SET check_out_time = ?, check_out_hhmm = ?, working_hours = ?, updated_at = ?
       WHERE id = ?`,
      [nowIso, nowParts.hhmm, workingHours, nowIso, existing.id]
    );

    await createNotification({
      employeeCode,
      type: 'checkout_confirmed',
      title: 'Check-out Confirmed',
      message: `Checked out at ${nowParts.hhmm}. Total working hours today: ${workingHours} hrs.`,
      severity: 'info'
    });

    await logAudit({
      req,
      action: 'ATTENDANCE_CHECK_OUT',
      entityType: 'attendance',
      entityId: existing.id,
      details: `${employeeCode} checked out at ${nowParts.hhmm} (${workingHours} hrs)`
    });

    const record = await get('SELECT * FROM attendance WHERE id = ?', [existing.id]);
    res.json({ record });
  } catch (err) {
    console.error('[Check-Out Error]', err);
    res.status(500).json({ error: 'Check-out failed.' });
  }
});

// Admin manual status marking (preserves existing Mark P/A/L, Mark All Present, Reset Date + Finalize Absences)
router.post('/manual', authenticate, requireRole('admin', 'super_admin'), async (req, res) => {
  try {
    const action = String(req.body.action || 'single');
    const settings = await get('SELECT timezone FROM office_settings WHERE id = 1');
    const date = String(req.body.date || getPartsInTimezone(new Date(), settings?.timezone || 'Asia/Kolkata').dateStr);
    const nowIso = new Date().toISOString();

    if (action === 'mark_all_present') {
      const employees = await all('SELECT emp_code FROM employees WHERE is_active = 1');
      for (const e of employees) {
        const existing = await get('SELECT id FROM attendance WHERE employee_code = ? AND date = ?', [e.emp_code, date]);
        if (existing) {
          await run(
            `UPDATE attendance SET status = 'P', marked_by = ?, updated_at = ? WHERE id = ?`,
            [req.user.username, nowIso, existing.id]
          );
        } else {
          await insert(
            `INSERT INTO attendance (employee_code, date, status, marked_by, created_at, updated_at)
             VALUES (?, ?, 'P', ?, ?, ?)`,
            [e.emp_code, date, req.user.username, nowIso, nowIso]
          );
        }
      }
      await logAudit({ req, action: 'ATTENDANCE_MARK_ALL_PRESENT', entityType: 'attendance', entityId: date, details: `Marked all present for ${date}` });
      return res.json({ ok: true, message: `All employees marked Present for ${date}` });
    }

    if (action === 'finalize_absent') {
      const employees = await all('SELECT emp_code FROM employees WHERE is_active = 1');
      let markedCount = 0;
      for (const e of employees) {
        const existing = await get('SELECT id FROM attendance WHERE employee_code = ? AND date = ?', [e.emp_code, date]);
        if (!existing) {
          await insert(
            `INSERT INTO attendance (employee_code, date, status, marked_by, notes, created_at, updated_at)
             VALUES (?, ?, 'A', ?, 'Auto-marked absent (no check-in)', ?, ?)`,
            [e.emp_code, date, req.user.username, nowIso, nowIso]
          );
          markedCount++;
        }
      }
      await logAudit({ req, action: 'ATTENDANCE_FINALIZE_ABSENT', entityType: 'attendance', entityId: date, details: `Marked ${markedCount} unmarked employees absent` });
      return res.json({ ok: true, markedCount, message: `Marked ${markedCount} unmarked employees as Absent for ${date}` });
    }

    if (action === 'reset_date') {
      await run('DELETE FROM attendance WHERE date = ?', [date]);
      await logAudit({ req, action: 'ATTENDANCE_RESET_DATE', entityType: 'attendance', entityId: date, details: `Cleared records for ${date}` });
      return res.json({ ok: true, message: `Cleared attendance for ${date}` });
    }

    // Single employee status update
    const employeeCode = String(req.body.employee_code || '').trim();
    const status = String(req.body.status || '').trim();
    if (!employeeCode || !['P', 'A', 'L'].includes(status)) {
      return res.status(400).json({ error: 'Valid employee_code and status (P, A, L) are required.' });
    }

    const existing = await get('SELECT id FROM attendance WHERE employee_code = ? AND date = ?', [employeeCode, date]);
    if (existing) {
      await run(
        `UPDATE attendance SET status = ?, marked_by = ?, updated_at = ? WHERE id = ?`,
        [status, req.user.username, nowIso, existing.id]
      );
    } else {
      await insert(
        `INSERT INTO attendance (employee_code, date, status, marked_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [employeeCode, date, status, req.user.username, nowIso, nowIso]
      );
    }

    await logAudit({
      req,
      action: 'ATTENDANCE_MANUAL_UPDATE',
      entityType: 'attendance',
      entityId: `${employeeCode}:${date}`,
      details: `Marked ${employeeCode} as ${status} on ${date}`
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('[Manual Attendance Error]', err);
    res.status(500).json({ error: 'Failed to update attendance.' });
  }
});

module.exports = router;
