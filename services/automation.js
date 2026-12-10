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

  return {
    date: nowParts.dateStr,
    weekday,
    isWorkingDay: true,
    autoMarkedAbsent,
    autoCheckedOut
  };
}

module.exports = { runAttendanceAutomation, getWeekdayShortInTz };
