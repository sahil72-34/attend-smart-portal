const { get, all, run, insert } = require('../db');
const { getPartsInTimezone, calculateWorkingHours, parseHHMMToMinutes } = require('../utils/time');
const { createNotification } = require('./notifier');

function getWeekdayShortInTz(date, timeZone) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timeZone || 'Asia/Kolkata',
    weekday: 'short'
  }).format(date);
}

/**
 * Runs scheduled/regular attendance automations:
 *  1. Auto-Mark Absent after cutoff time on configured working days.
 *  2. Auto-Check-Out at configured end-of-day time for open shifts.
 */
let lastPassiveRunMs = 0;

async function runAttendanceAutomation(actor = 'auto-scheduler', { passive = false } = {}) {
  const nowMs = Date.now();
  if (passive && nowMs - lastPassiveRunMs < 60000) {
    return { skipped: true, reason: 'throttled' };
  }
  const settings = await get('SELECT * FROM office_settings WHERE id = 1');
  if (!settings) return { skipped: true, reason: 'No settings' };
  if (passive) lastPassiveRunMs = nowMs;

  if (!Number(settings.auto_mark_absent_enabled) && !Number(settings.auto_checkout_enabled)) {
    return { skipped: true, reason: 'Automation disabled' };
  }

  const tz = settings.timezone || 'Asia/Kolkata';
  const now = new Date();
  const nowParts = getPartsInTimezone(now, tz);
  const weekday = getWeekdayShortInTz(now, tz); // Mon, Tue, ...
  const workingDays = String(settings.working_days || 'Mon,Tue,Wed,Thu,Fri,Sat')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);

  if (workingDays.length && !workingDays.includes(weekday.toLowerCase())) {
    return {
      date: nowParts.dateStr,
      weekday,
      isWorkingDay: false,
      autoMarkedAbsent: 0,
      autoCheckedOut: 0
    };
  }

  let autoMarkedAbsent = 0;
  let autoCheckedOut = 0;
  const nowIso = now.toISOString();

  // 1. Auto-Mark Absent after configured cutoff time
  if (Number(settings.auto_mark_absent_enabled)) {
    const cutoffMin = parseHHMMToMinutes(settings.auto_mark_absent_after || '12:00');
    if (nowParts.minutesOfDay >= cutoffMin) {
      const employees = await all('SELECT emp_code FROM employees WHERE is_active = 1');
      const existingRows = await all('SELECT employee_code FROM attendance WHERE date = ?', [nowParts.dateStr]);
      const markedSet = new Set(existingRows.map((r) => r.employee_code));

      for (const e of employees) {
        if (!markedSet.has(e.emp_code)) {
          await insert(
            `INSERT INTO attendance (employee_code, date, marked_time, status, marked_by, notes, created_at, updated_at)
             VALUES (?, ?, ?, 'A', ?, ?, ?, ?)
             ON CONFLICT (employee_code, date) DO NOTHING`,
            [
              e.emp_code,
              nowParts.dateStr,
              nowParts.hhmm,
              actor,
              `Auto-marked Absent after ${settings.auto_mark_absent_after}`,
              nowIso,
              nowIso
            ]
          );
          autoMarkedAbsent++;
        }
      }
    }
  }

  // 2. Auto Check-Out at configured end-of-day time
  if (Number(settings.auto_checkout_enabled)) {
    const outMin = parseHHMMToMinutes(settings.auto_checkout_time || '19:30');
    if (nowParts.minutesOfDay >= outMin) {
      const openShifts = await all(
        `SELECT * FROM attendance
         WHERE date = ? AND check_in_time IS NOT NULL AND check_out_time IS NULL`,
        [nowParts.dateStr]
      );

      for (const rec of openShifts) {
        const hrs = calculateWorkingHours(rec.check_in_time, nowIso);
        await run(
          `UPDATE attendance
           SET check_out_time = ?, check_out_hhmm = ?, working_hours = ?,
               notes = ?, updated_at = ?
           WHERE id = ?`,
          [
            nowIso,
            nowParts.hhmm,
            hrs,
            rec.notes ? `${rec.notes} | Auto check-out` : `Auto check-out at ${nowParts.hhmm}`,
            nowIso,
            rec.id
          ]
        );
        await createNotification({
          employeeCode: rec.employee_code,
          type: 'auto_checkout',
          title: 'Auto Check-Out Completed',
          message: `You were automatically checked out at ${nowParts.hhmm}. Worked: ${hrs} hrs.`,
          severity: 'info'
        });
        autoCheckedOut++;
      }
    }
  }

  let delayedTasksFlagged = 0;

  // Smart Task Time Monitoring: flag overdue active tasks once and alert Employee + Manager (never auto-reject quality work)
  try {
    const overdueTasks = await all(
      `SELECT t.id, t.task_code, t.title, t.assigned_to_code, t.assigned_to_name,
              t.deadline_at, t.is_delayed, t.upload_expires_at, t.upload_window_hours,
              t.is_upload_locked, t.unlocked_at, e.late_task_strikes, e.email AS emp_email
       FROM tasks t
       LEFT JOIN employees e ON e.emp_code = t.assigned_to_code
       WHERE t.actual_completed_at IS NULL AND t.status IN ('pending', 'in_progress', 'needs_revision')`
    );
    for (const t of overdueTasks) {
      const deadlineMs = Date.parse(t.deadline_at || '');
      const expMs = Date.parse(t.upload_expires_at || '');
      const unlockedAfterExp = t.unlocked_at && Number.isFinite(expMs) && Date.parse(t.unlocked_at) > expMs;
      const strikes = Number(t.late_task_strikes || 0);
      if (Number.isFinite(expMs) && nowMs > expMs && !unlockedAfterExp && strikes >= 2 && Number(t.is_upload_locked) === 0) {
        await run(
          "UPDATE tasks SET is_upload_locked = 1, upload_locked_reason = 'Upload window expired & 2 late chances exhausted', updated_at = ? WHERE id = ?",
          [nowIso, t.id]
        );
        await createNotification({
          employeeCode: t.assigned_to_code,
          type: 'task_upload_locked',
          title: `Task Upload Locked: ${t.title}`,
          message: `Your ${t.upload_window_hours || 24}h upload window expired and 2 late chances were already used. Upload is locked; contact Admin.`,
          severity: 'danger',
          sendEmail: true,
          recipientEmail: t.emp_email || ''
        });
      }
      if (Number.isFinite(deadlineMs) && nowMs > deadlineMs && Number(t.is_delayed || 0) === 0) {
        await run('UPDATE tasks SET is_delayed = 1, updated_at = ? WHERE id = ?', [nowIso, t.id]);
        await createNotification({
          employeeCode: t.assigned_to_code,
          type: 'task_delayed',
          title: `Task Overdue: ${t.title}`,
          message: `Task ${t.task_code} passed its deadline. Max 2 late submission chances allowed; 3rd late attempt locks upload.`,
          severity: 'warning',
          sendEmail: true,
          recipientEmail: t.emp_email || ''
        });
        await createNotification({
          targetRole: 'manager',
          employeeCode: t.assigned_to_code,
          type: 'task_delayed_alert',
          title: `Manager Alert: Overdue Task (${t.assigned_to_name})`,
          message: `${t.assigned_to_name} (${t.assigned_to_code}) has not yet submitted "${t.title}" past its deadline.`,
          severity: 'warning',
          sendEmail: true
        });
        delayedTasksFlagged++;
      }
    }
  } catch (err) {
    console.warn('[Overdue Task Check Warn]', err.message);
  }

  return {
    date: nowParts.dateStr,
    weekday,
    isWorkingDay: true,
    autoMarkedAbsent,
    autoCheckedOut,
    delayedTasksFlagged
  };
}

module.exports = { runAttendanceAutomation, getWeekdayShortInTz };
