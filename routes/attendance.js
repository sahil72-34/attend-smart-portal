const express = require('express');
const { get, all, run, insert } = require('../db');
const { authenticate, requireRole, isEmployeeRole } = require('../middleware/auth');
const { verifyOfficeNetwork } = require('../utils/network');
const { isValidCoordinates, calculateDistanceMeters, formatDistance } = require('../utils/geo');
const {
  getPartsInTimezone,
  evaluateCheckInStatus,
  evaluateEmployeeCheckIn,
  isExtendedMorningEmployee,
  isProtectedFromManualLate,
  calculateWorkingHours
} = require('../utils/time');
const { createNotification, broadcastSyncEvent } = require('../services/notifier');
const { recordTieredPenaltyAndNotify } = require('../services/penaltyEngine');
const { runAttendanceAutomation } = require('../services/automation');
const { logAudit } = require('../services/audit');

const router = express.Router();
const VALID_STATUSES = ['P', 'A', 'L', 'HD', 'WFH', 'OL'];

function calcPctFromCounts(s) {
  const total = s.present + s.absent + s.late + (s.halfDay || 0) + (s.wfh || 0);
  if (!total) return 0;
  const weighted = s.present + (s.wfh || 0) + (s.late + (s.halfDay || 0)) * 0.5;
  return Math.round((weighted / total) * 100);
}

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

    if (isEmployeeRole(req.user.role)) {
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

    if (status && VALID_STATUSES.includes(status)) {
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
    // Run regular schedule automation passively if enabled (throttled)
    await runAttendanceAutomation('auto-scheduler', { passive: true }).catch(() => {});

    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const tz = settings?.timezone || 'Asia/Kolkata';
    const selectedDate = req.query.date || getPartsInTimezone(new Date(), tz).dateStr;

    if (isEmployeeRole(req.user.role)) {
      const code = req.user.employee_code || '__none__';
      const myRecords = await all(
        'SELECT * FROM attendance WHERE employee_code = ? ORDER BY date DESC LIMIT 90',
        [code]
      );
      const todayRec = myRecords.find((r) => r.date === selectedDate) || null;
      let present = 0, absent = 0, late = 0, halfDay = 0, wfh = 0, onLeave = 0, totalHours = 0;
      for (const r of myRecords) {
        if (r.status === 'P') present++;
        else if (r.status === 'A') absent++;
        else if (r.status === 'L') late++;
        else if (r.status === 'HD') halfDay++;
        else if (r.status === 'WFH') wfh++;
        else if (r.status === 'OL') onLeave++;
        totalHours += Number(r.working_hours || 0);
      }
      const totalMarked = present + absent + late + halfDay + wfh + onLeave;
      const pct = calcPctFromCounts({ present, absent, late, halfDay, wfh });

      return res.json({
        date: selectedDate,
        todayRecord: todayRec,
        kpis: {
          present,
          absent,
          late,
          halfDay,
          wfh,
          onLeave,
          totalMarked,
          attendancePct: pct,
          totalWorkingHours: Math.round(totalHours * 100) / 100
        },
        history: myRecords
      });
    }

    // Admin / Super Admin / HR summary (run queries concurrently for speed)
    const [employees, dayRows, allRows] = await Promise.all([
      all('SELECT * FROM employees WHERE is_active = 1 ORDER BY emp_code ASC'),
      all('SELECT * FROM attendance WHERE date = ?', [selectedDate]),
      all('SELECT employee_code, status, working_hours, date FROM attendance')
    ]);
    const dayMap = new Map(dayRows.map((r) => [r.employee_code, r]));
    const empStatsMap = new Map();
    for (const r of allRows) {
      if (!empStatsMap.has(r.employee_code)) {
        empStatsMap.set(r.employee_code, { present: 0, absent: 0, late: 0, halfDay: 0, wfh: 0, onLeave: 0, hours: 0 });
      }
      const s = empStatsMap.get(r.employee_code);
      if (r.status === 'P') s.present++;
      else if (r.status === 'A') s.absent++;
      else if (r.status === 'L') s.late++;
      else if (r.status === 'HD') s.halfDay++;
      else if (r.status === 'WFH') s.wfh++;
      else if (r.status === 'OL') s.onLeave++;
      s.hours += Number(r.working_hours || 0);
    }

    let presentToday = 0, absentToday = 0, lateToday = 0, otherToday = 0;
    let onlineToday = 0, offlineToday = 0, locationAlertsToday = 0;
    const register = employees.map((emp) => {
      const todayRec = dayMap.get(emp.emp_code) || null;
      if (todayRec) {
        if (todayRec.status === 'P' || todayRec.status === 'WFH') presentToday++;
        else if (todayRec.status === 'A') absentToday++;
        else if (todayRec.status === 'L') lateToday++;
        else otherToday++;

        if (todayRec.attendance_mode === 'online') onlineToday++;
        else offlineToday++;

        if (Number(todayRec.location_is_different) === 1) locationAlertsToday++;
      }
      const st = empStatsMap.get(emp.emp_code) || { present: 0, absent: 0, late: 0, halfDay: 0, wfh: 0, onLeave: 0, hours: 0 };
      const pct = calcPctFromCounts(st);
      return {
        ...emp,
        todayStatus: todayRec ? todayRec.status : '',
        todayRecord: todayRec,
        stats: {
          present: st.present,
          absent: st.absent,
          late: st.late,
          halfDay: st.halfDay,
          wfh: st.wfh,
          onLeave: st.onLeave,
          totalHours: Math.round(st.hours * 100) / 100,
          pct
        }
      };
    });

    const trend = [];
    const [y, m, d] = selectedDate.split('-').map(Number);
    for (let offset = 6; offset >= 0; offset--) {
      const dt = new Date(Date.UTC(y, m - 1, d - offset));
      const dtStr = dt.toISOString().slice(0, 10);
      const dayEntries = allRows.filter((r) => r.date === dtStr);
      trend.push({
        date: dtStr,
        present: dayEntries.filter((r) => r.status === 'P' || r.status === 'WFH').length,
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
        lateToday,
        otherToday,
        onlineToday,
        offlineToday,
        locationAlertsToday
      },
      register,
      trend
    });
  } catch (err) {
    console.error('[Attendance Summary Error]', err);
    res.status(500).json({ error: 'Failed to load attendance summary.' });
  }
});

router.post('/check-in', authenticate, requireRole('employee', 'remote_employee', 'admin', 'super_admin', 'hr', 'manager'), async (req, res) => {
  try {
    const employeeCode = isEmployeeRole(req.user.role)
      ? req.user.employee_code
      : String(req.body.employee_code || req.user.employee_code || '').trim();

    if (!employeeCode) {
      return res.status(400).json({ error: 'Employee profile is not linked to this account.' });
    }

    const emp = await get('SELECT * FROM employees WHERE emp_code = ? AND is_active = 1', [employeeCode]);
    if (!emp) {
      return res.status(404).json({ error: 'Active employee record not found.' });
    }

    const mode = String(req.body.mode || 'offline').trim().toLowerCase() === 'online' ? 'online' : 'offline';
    const lat = req.body.latitude !== undefined && req.body.latitude !== null ? Number(req.body.latitude) : null;
    const lng = req.body.longitude !== undefined && req.body.longitude !== null ? Number(req.body.longitude) : null;
    const accuracy = req.body.accuracy !== undefined && req.body.accuracy !== null ? Number(req.body.accuracy) : null;
    const locationLabel = String(req.body.location_label || '').trim();

    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const netCheck = verifyOfficeNetwork(req, settings);
    const strictWifiOnly = Boolean(Number(settings?.strict_wifi_only ?? 0));
    const empWorkMode = emp.work_mode || 'both';

    if ((strictWifiOnly || empWorkMode === 'office') && mode === 'online' && !netCheck.isAuthorizedNetwork) {
      await logAudit({
        req,
        action: 'CHECKIN_BLOCKED_STRICT_WIFI',
        entityType: 'attendance',
        entityId: employeeCode,
        details: `Blocked remote online check-in (strict=${strictWifiOnly}, workMode=${empWorkMode}) from IP ${netCheck.clientIp}`
      });
      return res.status(403).json({
        error: `Company Wi-Fi required! Connect to ${netCheck.networkName} (${netCheck.clientIp} is not authorized) to mark Present.`,
        network: netCheck
      });
    }

    if (strictWifiOnly && !netCheck.isAuthorizedNetwork) {
      await logAudit({
        req,
        action: 'CHECKIN_BLOCKED_STRICT_WIFI',
        entityType: 'attendance',
        entityId: employeeCode,
        details: `Strict Wi-Fi Only blocked IP ${netCheck.clientIp}`
      });
      return res.status(403).json({
        error: `Company Wi-Fi required! Connect to ${netCheck.networkName} (${netCheck.clientIp} is not authorized) to mark Present.`,
        network: netCheck
      });
    }

    if (mode === 'offline' && !netCheck.allowed) {
      await logAudit({
        req,
        action: 'CHECKIN_BLOCKED_NETWORK',
        entityType: 'attendance',
        entityId: employeeCode,
        details: `Blocked from IP ${netCheck.clientIp}`
      });
      return res.status(403).json({
        error: `Offline Check-in denied: Your connection (${netCheck.clientIp}) is outside the authorized company network (${netCheck.networkName}). Connect to office Wi-Fi or use Online Attendance.`,
        network: netCheck
      });
    }

    if (mode === 'online' && !isValidCoordinates(lat, lng)) {
      return res.status(400).json({
        error: 'Live GPS location permission is required for Online Attendance. Please allow location access and try again.'
      });
    }

    // Compare against employee's regular online location if GPS coordinates provided
    let locationIsDifferent = 0;
    let locationDistanceM = null;
    if (isValidCoordinates(lat, lng)) {
      if (mode === 'offline' && !netCheck.isAuthorizedNetwork) {
        locationIsDifferent = 1;
      }
      if (emp.usual_lat === null || emp.usual_lng === null) {
        if (mode === 'online') {
          await run(
            `UPDATE employees SET usual_lat = ?, usual_lng = ?, usual_location_label = ? WHERE emp_code = ?`,
            [lat, lng, locationLabel || 'Regular Online Location', employeeCode]
          );
          locationDistanceM = 0;
        }
      } else {
        locationDistanceM = calculateDistanceMeters(Number(emp.usual_lat), Number(emp.usual_lng), lat, lng);
        const radius = Number(emp.usual_radius_meters || 500);
        if (locationDistanceM > radius) {
          locationIsDifferent = 1;
        }
      }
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

    const evalRes = evaluateEmployeeCheckIn(
      emp,
      nowParts.minutesOfDay,
      settings.office_start_time,
      settings.grace_period_minutes
    );
    const nowIso = now.toISOString();

    let attendanceId;
    if (existing) {
      await run(
        `UPDATE attendance
         SET check_in_time = ?, check_in_hhmm = ?, marked_time = ?, status = ?, late_minutes = ?,
             attendance_mode = ?, location_lat = ?, location_lng = ?, location_accuracy = ?,
             location_label = ?, location_is_different = ?, location_distance_m = ?,
             network_verified = ?, client_ip = ?, network_rule = ?, marked_by = 'self', updated_at = ?
         WHERE id = ?`,
        [
          nowIso,
          nowParts.hhmm,
          nowParts.hhmm,
          evalRes.status,
          evalRes.lateMinutes,
          mode,
          isValidCoordinates(lat, lng) ? lat : null,
          isValidCoordinates(lat, lng) ? lng : null,
          Number.isFinite(accuracy) ? accuracy : null,
          locationLabel,
          locationIsDifferent,
          locationDistanceM,
          netCheck.isAuthorizedNetwork ? 1 : 0,
          netCheck.clientIp,
          mode === 'online' ? 'online-gps' : (netCheck.matchedRule || 'bypassed'),
          nowIso,
          existing.id
        ]
      );
      attendanceId = existing.id;
    } else {
      const ins = await insert(
        `INSERT INTO attendance (
          employee_code, date, check_in_time, check_in_hhmm, marked_time, status, late_minutes,
          attendance_mode, location_lat, location_lng, location_accuracy, location_label,
          location_is_different, location_distance_m,
          network_verified, client_ip, network_rule, marked_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'self', ?, ?)`,
        [
          employeeCode,
          nowParts.dateStr,
          nowIso,
          nowParts.hhmm,
          nowParts.hhmm,
          evalRes.status,
          evalRes.lateMinutes,
          mode,
          isValidCoordinates(lat, lng) ? lat : null,
          isValidCoordinates(lat, lng) ? lng : null,
          Number.isFinite(accuracy) ? accuracy : null,
          locationLabel,
          locationIsDifferent,
          locationDistanceM,
          netCheck.isAuthorizedNetwork ? 1 : 0,
          netCheck.clientIp,
          mode === 'online' ? 'online-gps' : (netCheck.matchedRule || 'bypassed'),
          nowIso,
          nowIso
        ]
      );
      attendanceId = ins.id;
    }

    // Update live coordinates on employee record when GPS coordinates are provided
    if (isValidCoordinates(lat, lng)) {
      await run(
        `UPDATE employees
         SET live_lat = ?, live_lng = ?, live_accuracy = ?, live_location_label = ?,
             live_location_is_different = ?, live_location_distance_m = ?, live_updated_at = ?
         WHERE emp_code = ?`,
        [
          lat,
          lng,
          Number.isFinite(accuracy) ? accuracy : null,
          locationLabel || (mode === 'online' ? 'Online Check-In' : 'Office Check-In'),
          locationIsDifferent,
          locationDistanceM,
          nowIso,
          employeeCode
        ]
      );
    }

    // Location difference alert for Admin / HR
    if (locationIsDifferent === 1 && isValidCoordinates(lat, lng)) {
      const distNote = locationDistanceM !== null ? `${formatDistance(locationDistanceM)} away from regular location` : `off-company location (${lat.toFixed(4)}, ${lng.toFixed(4)})`;
      await createNotification({
        targetRole: 'hr',
        employeeCode,
        type: 'online_location_alert',
        title: `Off-Location Check-In: ${emp.name} (${employeeCode})`,
        message: `${emp.name} checked in (${mode}) from ${distNote} at ${nowParts.hhmm}.`,
        severity: 'danger'
      });
    }

    // Notifications & 3-Tier Progressive Penalty
    let createdPenalty = null;
    if (evalRes.status === 'L') {
      const lateReason = isExtendedMorningEmployee(emp)
        ? `Late ${mode} check-in at ${nowParts.hhmm}`
        : `Late ${mode} check-in at ${nowParts.hhmm} (${evalRes.lateMinutes} min after ${settings.office_start_time})`;
      createdPenalty = await recordTieredPenaltyAndNotify({
        employee: emp,
        category: 'late',
        referenceType: 'attendance',
        referenceId: attendanceId,
        violationDate: nowParts.dateStr,
        baseAmount: Number(settings.late_penalty_amount || 0),
        reason: lateReason,
        settings
      });
    } else {
      await createNotification({
        employeeCode,
        type: 'checkin_confirmed',
        title: `${mode === 'online' ? 'Online' : 'Offline'} Check-in Confirmed`,
        message: `Checked in on time at ${nowParts.hhmm} (${mode === 'online' ? 'GPS Location Recorded' : netCheck.networkName}).`,
        severity: 'success'
      });
    }

    await logAudit({
      req,
      action: 'ATTENDANCE_CHECK_IN',
      entityType: 'attendance',
      entityId: attendanceId,
      details: `${employeeCode} ${mode} check-in at ${nowParts.hhmm} (${evalRes.status})${locationIsDifferent ? ' [LOCATION DIFFERENT]' : ''}`
    });

    const record = await get('SELECT * FROM attendance WHERE id = ?', [attendanceId]);
    broadcastSyncEvent('attendance', { employee_code: employeeCode, action: 'check-in', status: record?.status });
    res.status(201).json({ record, penalty: createdPenalty, network: netCheck });
  } catch (err) {
    console.error('[Check-In Error]', err);
    res.status(500).json({ error: 'Check-in failed.' });
  }
});

router.post('/check-out', authenticate, requireRole('employee', 'remote_employee', 'admin', 'super_admin', 'hr', 'manager'), async (req, res) => {
  try {
    const employeeCode = isEmployeeRole(req.user.role)
      ? req.user.employee_code
      : String(req.body.employee_code || req.user.employee_code || '').trim();

    if (!employeeCode) {
      return res.status(400).json({ error: 'Employee profile is not linked to this account.' });
    }

    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const netCheck = verifyOfficeNetwork(req, settings);

    const now = new Date();
    const nowParts = getPartsInTimezone(now, settings.timezone);
    const existing = await get(
      'SELECT * FROM attendance WHERE employee_code = ? AND date = ?',
      [employeeCode, nowParts.dateStr]
    );

    if (!existing || !existing.check_in_time) {
      return res.status(400).json({ error: 'No check-in found for today. Please check in first.' });
    }
    if (existing.attendance_mode !== 'online' && !netCheck.allowed) {
      return res.status(403).json({
        error: `Check-out denied: Your IP (${netCheck.clientIp}) is not on the authorized company network.`,
        network: netCheck
      });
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
    broadcastSyncEvent('attendance', { employee_code: employeeCode, action: 'check-out' });
    res.json({ record });
  } catch (err) {
    console.error('[Check-Out Error]', err);
    res.status(500).json({ error: 'Check-out failed.' });
  }
});

// Admin / HR manual status marking (records exact marked_time & supports P, A, L, HD, WFH, OL)
router.post('/manual', authenticate, requireRole('admin', 'super_admin', 'hr', 'manager'), async (req, res) => {
  try {
    const action = String(req.body.action || 'single');
    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const tz = settings?.timezone || 'Asia/Kolkata';
    const now = new Date();
    const nowParts = getPartsInTimezone(now, tz);
    const date = String(req.body.date || nowParts.dateStr);
    const nowIso = now.toISOString();

    if (action === 'mark_all_present') {
      const employees = await all('SELECT emp_code FROM employees WHERE is_active = 1');
      for (const e of employees) {
        const existing = await get('SELECT * FROM attendance WHERE employee_code = ? AND date = ?', [e.emp_code, date]);
        if (existing) {
          await run(
            `UPDATE attendance
             SET status = 'P', marked_time = ?, check_in_hhmm = COALESCE(check_in_hhmm, ?),
                 check_in_time = COALESCE(check_in_time, ?), marked_by = ?, updated_at = ?
             WHERE id = ?`,
            [nowParts.hhmm, nowParts.hhmm, nowIso, req.user.username, nowIso, existing.id]
          );
        } else {
          await insert(
            `INSERT INTO attendance (employee_code, date, check_in_time, check_in_hhmm, marked_time, status, marked_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'P', ?, ?, ?)`,
            [e.emp_code, date, nowIso, nowParts.hhmm, nowParts.hhmm, req.user.username, nowIso, nowIso]
          );
        }
      }
      await logAudit({ req, action: 'ATTENDANCE_MARK_ALL_PRESENT', entityType: 'attendance', entityId: date, details: `Marked all present at ${nowParts.hhmm} for ${date}` });
      broadcastSyncEvent('attendance', { date, action: 'mark_all_present' });
      return res.json({ ok: true, message: `All employees marked Present at ${nowParts.hhmm} for ${date}` });
    }

    if (action === 'finalize_absent') {
      const employees = await all('SELECT emp_code FROM employees WHERE is_active = 1');
      let markedCount = 0;
      for (const e of employees) {
        const existing = await get('SELECT id FROM attendance WHERE employee_code = ? AND date = ?', [e.emp_code, date]);
        if (!existing) {
          await insert(
            `INSERT INTO attendance (employee_code, date, marked_time, status, marked_by, notes, created_at, updated_at)
             VALUES (?, ?, ?, 'A', ?, 'Auto-marked absent (no check-in)', ?, ?)`,
            [e.emp_code, date, nowParts.hhmm, req.user.username, nowIso, nowIso]
          );
          markedCount++;
        }
      }
      await logAudit({ req, action: 'ATTENDANCE_FINALIZE_ABSENT', entityType: 'attendance', entityId: date, details: `Marked ${markedCount} unmarked employees absent` });
      broadcastSyncEvent('attendance', { date, action: 'finalize_absent' });
      return res.json({ ok: true, markedCount, message: `Marked ${markedCount} unmarked employees as Absent at ${nowParts.hhmm}` });
    }

    if (action === 'reset_date') {
      await run('DELETE FROM attendance WHERE date = ?', [date]);
      await logAudit({ req, action: 'ATTENDANCE_RESET_DATE', entityType: 'attendance', entityId: date, details: `Cleared records for ${date}` });
      broadcastSyncEvent('attendance', { date, action: 'reset_date' });
      return res.json({ ok: true, message: `Cleared attendance for ${date}` });
    }

    // Single employee status update (always captures exact timestamp)
    const employeeCode = String(req.body.employee_code || '').trim();
    const status = String(req.body.status || '').trim();
    const modeParam = req.body.mode ? (String(req.body.mode).trim().toLowerCase() === 'online' ? 'online' : 'offline') : null;
    const notes = String(req.body.notes || '').trim();
    if (!employeeCode || !VALID_STATUSES.includes(status)) {
      return res.status(400).json({ error: `Valid employee_code and status (${VALID_STATUSES.join(', ')}) are required.` });
    }

    const emp = await get('SELECT * FROM employees WHERE emp_code = ? AND is_active = 1', [employeeCode]);
    if (!emp) return res.status(404).json({ error: 'Employee not found.' });

    const isCheckInStatus = ['P', 'L', 'HD', 'WFH'].includes(status);
    const skipLatePenalty = isProtectedFromManualLate(
      emp,
      date,
      nowParts,
      settings.office_start_time,
      settings.grace_period_minutes
    );
    const evalLate = status === 'L'
      ? evaluateEmployeeCheckIn(emp, nowParts.minutesOfDay, settings.office_start_time, settings.grace_period_minutes)
      : { lateMinutes: 0 };

    const existing = await get('SELECT * FROM attendance WHERE employee_code = ? AND date = ?', [employeeCode, date]);
    let attendanceId;
    if (existing) {
      const nextCheckInHhmm = isCheckInStatus ? (existing.check_in_hhmm || nowParts.hhmm) : existing.check_in_hhmm;
      const nextCheckInTime = isCheckInStatus ? (existing.check_in_time || nowIso) : existing.check_in_time;
      const nextNotes = notes || existing.notes || '';
      const nextMode = modeParam || existing.attendance_mode || 'offline';
      await run(
        `UPDATE attendance
         SET status = ?, marked_time = ?, check_in_hhmm = ?, check_in_time = ?,
             attendance_mode = ?, late_minutes = ?, marked_by = ?, notes = ?, updated_at = ?
         WHERE id = ?`,
        [
          status,
          nowParts.hhmm,
          nextCheckInHhmm,
          nextCheckInTime,
          nextMode,
          evalLate.lateMinutes,
          req.user.username,
          nextNotes,
          nowIso,
          existing.id
        ]
      );
      attendanceId = existing.id;
    } else {
      const ins = await insert(
        `INSERT INTO attendance (
          employee_code, date, check_in_time, check_in_hhmm, marked_time,
          attendance_mode, status, late_minutes, marked_by, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          employeeCode,
          date,
          isCheckInStatus ? nowIso : null,
          isCheckInStatus ? nowParts.hhmm : null,
          nowParts.hhmm,
          modeParam || 'offline',
          status,
          evalLate.lateMinutes,
          req.user.username,
          notes,
          nowIso,
          nowIso
        ]
      );
      attendanceId = ins.id;
    }

    // If marked Late manually and no late penalty exists yet for this date, trigger 3-tier penalty policy
    let penalty = null;
    if (status === 'L' && !skipLatePenalty) {
      const alreadyPenalized = await get(
        `SELECT id FROM penalties WHERE employee_code = ? AND category = 'late' AND violation_date = ?`,
        [employeeCode, date]
      );
      if (!alreadyPenalized) {
        penalty = await recordTieredPenaltyAndNotify({
          employee: emp,
          category: 'late',
          referenceType: 'attendance',
          referenceId: attendanceId,
          violationDate: date,
          baseAmount: Number(settings.late_penalty_amount || 0),
          reason: `Marked Late at ${nowParts.hhmm} by ${req.user.full_name}`,
          settings
        });
      }
    }

    await logAudit({
      req,
      action: 'ATTENDANCE_MANUAL_UPDATE',
      entityType: 'attendance',
      entityId: `${employeeCode}:${date}`,
      details: `Marked ${employeeCode} as ${status} at ${nowParts.hhmm} on ${date}`
    });

    const record = await get('SELECT * FROM attendance WHERE id = ?', [attendanceId]);
    broadcastSyncEvent('attendance', { employee_code: employeeCode, date, action: 'manual', status });
    res.json({ ok: true, record, penalty, marked_time: nowParts.hhmm });
  } catch (err) {
    console.error('[Manual Attendance Error]', err);
    res.status(500).json({ error: 'Failed to update attendance.' });
  }
});

router.post('/location-ping', authenticate, requireRole('employee', 'remote_employee', 'admin', 'super_admin', 'hr', 'manager'), async (req, res) => {
  try {
    const employeeCode = isEmployeeRole(req.user.role)
      ? req.user.employee_code
      : String(req.body.employee_code || req.user.employee_code || '').trim();

    if (!employeeCode) {
      return res.status(400).json({ error: 'Employee profile is not linked to this account.' });
    }

    const lat = Number(req.body.latitude);
    const lng = Number(req.body.longitude);
    const accuracy = req.body.accuracy !== undefined && req.body.accuracy !== null ? Number(req.body.accuracy) : null;
    const source = String(req.body.source || 'live').trim();

    if (!isValidCoordinates(lat, lng)) {
      return res.status(400).json({ error: 'Valid GPS latitude and longitude are required.' });
    }

    const [emp, settings] = await Promise.all([
      get('SELECT * FROM employees WHERE emp_code = ? AND is_active = 1', [employeeCode]),
      get('SELECT * FROM office_settings WHERE id = 1')
    ]);
    if (!emp) {
      return res.status(404).json({ error: 'Active employee record not found.' });
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const nowParts = getPartsInTimezone(now, settings?.timezone || 'Asia/Kolkata');
    const netCheck = verifyOfficeNetwork(req, settings || {});
    const todayRec = await get(
      'SELECT * FROM attendance WHERE employee_code = ? AND date = ?',
      [employeeCode, nowParts.dateStr]
    );

    const prevLat = emp.live_lat !== null && emp.live_lat !== undefined ? Number(emp.live_lat) : null;
    const prevLng = emp.live_lng !== null && emp.live_lng !== undefined ? Number(emp.live_lng) : null;
    const movedMeters = isValidCoordinates(prevLat, prevLng)
      ? calculateDistanceMeters(prevLat, prevLng, lat, lng)
      : 0;

    let locationIsDifferent = 0;
    let locationDistanceM = null;
    const radius = Number(emp.usual_radius_meters || 500);

    if (emp.usual_lat !== null && emp.usual_lng !== null) {
      locationDistanceM = calculateDistanceMeters(Number(emp.usual_lat), Number(emp.usual_lng), lat, lng);
      locationIsDifferent = locationDistanceM > radius ? 1 : 0;
    } else if (todayRec && todayRec.attendance_mode === 'online' && isValidCoordinates(Number(todayRec.location_lat), Number(todayRec.location_lng))) {
      locationDistanceM = calculateDistanceMeters(Number(todayRec.location_lat), Number(todayRec.location_lng), lat, lng);
      locationIsDifferent = locationDistanceM > radius ? 1 : 0;
    }

    const locationLabel = source === 'off_wifi_attempt'
      ? `Tried Present Off-WiFi (${netCheck.clientIp})`
      : source === 'off_wifi'
        ? `Off-WiFi Live (${netCheck.clientIp})`
        : (todayRec?.attendance_mode === 'online' ? 'Online Live GPS' : 'Live GPS');

    const wasDifferent = Number(emp.live_location_is_different) === 1;
    const isOffWifiAttempt = source === 'off_wifi_attempt';
    const effectiveDifferent = (locationIsDifferent === 1 || isOffWifiAttempt) ? 1 : 0;
    const changedSignificantly = (locationIsDifferent === 1 && (!wasDifferent || movedMeters > 150)) || movedMeters > 250;

    await run(
      `UPDATE employees
       SET live_lat = ?, live_lng = ?, live_accuracy = ?, live_location_label = ?,
           live_location_is_different = ?, live_location_distance_m = ?, live_updated_at = ?
       WHERE emp_code = ?`,
      [
        lat,
        lng,
        Number.isFinite(accuracy) ? accuracy : null,
        locationLabel,
        effectiveDifferent,
        locationDistanceM,
        nowIso,
        employeeCode
      ]
    );

    if (todayRec && todayRec.attendance_mode === 'online') {
      await run(
        `UPDATE attendance
         SET location_lat = ?, location_lng = ?, location_accuracy = ?,
             location_is_different = ?, location_distance_m = ?, updated_at = ?
         WHERE id = ?`,
        [
          lat,
          lng,
          Number.isFinite(accuracy) ? accuracy : null,
          locationIsDifferent,
          locationDistanceM,
          nowIso,
          todayRec.id
        ]
      );
    }

    if (isOffWifiAttempt) {
      await createNotification({
        targetRole: 'hr',
        employeeCode,
        type: 'off_wifi_location_shared',
        title: `Off-WiFi Present Blocked: ${emp.name} (${employeeCode})`,
        message: `${emp.name} (${employeeCode}) tried marking Present outside company Wi-Fi (${netCheck.clientIp}) at ${nowParts.hhmm}. Current GPS: ${lat.toFixed(5)}, ${lng.toFixed(5)}.`,
        severity: 'danger'
      });
    } else if (changedSignificantly) {
      const distLabel = locationDistanceM !== null
        ? `${formatDistance(locationDistanceM)} from regular location`
        : `${formatDistance(movedMeters)} moved`;
      await createNotification({
        targetRole: 'hr',
        employeeCode,
        type: 'live_location_changed',
        title: `Location Changed: ${emp.name} (${employeeCode})`,
        message: `${emp.name} (${employeeCode}) live location updated (${distLabel}) at ${nowParts.hhmm} — ${lat.toFixed(5)}, ${lng.toFixed(5)}.`,
        severity: 'danger'
      });
    } else if (source === 'off_wifi' && prevLat === null) {
      await createNotification({
        targetRole: 'hr',
        employeeCode,
        type: 'off_wifi_location_shared',
        title: `Off-WiFi Location Shared: ${emp.name} (${employeeCode})`,
        message: `${emp.name} is outside company Wi-Fi (${netCheck.clientIp}) and shared live location at ${nowParts.hhmm}.`,
        severity: 'warning'
      });
    }

    broadcastSyncEvent('attendance', { employee_code: employeeCode, action: 'location_ping' });
    res.json({
      ok: true,
      location_changed: changedSignificantly,
      live_location: {
        employee_code: employeeCode,
        latitude: lat,
        longitude: lng,
        accuracy,
        location_label: locationLabel,
        location_is_different: locationIsDifferent,
        location_distance_m: locationDistanceM,
        moved_meters: Math.round(movedMeters),
        updated_at: nowIso
      }
    });
  } catch (err) {
    console.error('[Location Ping Error]', err);
    res.status(500).json({ error: 'Failed to update live location.' });
  }
});

router.post('/set-regular-location', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const empCode = String(req.body.employee_code || '').trim();
    const date = String(req.body.date || '').trim();
    const lat = Number(req.body.latitude);
    const lng = Number(req.body.longitude);
    const label = String(req.body.label || 'Regular Online Location').trim();

    if (!empCode || !isValidCoordinates(lat, lng)) {
      return res.status(400).json({ error: 'Valid employee_code and coordinates are required.' });
    }

    await run(
      `UPDATE employees
       SET usual_lat = ?, usual_lng = ?, usual_location_label = ?,
           live_location_is_different = 0, live_location_distance_m = 0
       WHERE emp_code = ?`,
      [lat, lng, label, empCode]
    );

    if (date) {
      await run(
        `UPDATE attendance SET location_is_different = 0, location_distance_m = 0 WHERE employee_code = ? AND date = ?`,
        [empCode, date]
      );
    }

    await logAudit({
      req,
      action: 'EMPLOYEE_REGULAR_LOCATION_SET',
      entityType: 'employee',
      entityId: empCode,
      details: `Set regular location (${lat.toFixed(5)}, ${lng.toFixed(5)})`
    });

    res.json({ ok: true, message: `Regular location updated for employee ${empCode}.` });
  } catch (err) {
    console.error('[Set Regular Location Error]', err);
    res.status(500).json({ error: 'Failed to update regular location.' });
  }
});

router.post('/run-automation', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const result = await runAttendanceAutomation(req.user.username);
    await logAudit({
      req,
      action: 'ATTENDANCE_AUTOMATION_RUN',
      entityType: 'attendance',
      entityId: result.date || '',
      details: JSON.stringify(result)
    });
    res.json({ ok: true, result });
  } catch (err) {
    console.error('[Run Automation Error]', err);
    res.status(500).json({ error: 'Failed to run attendance automation.' });
  }
});

module.exports = router;
