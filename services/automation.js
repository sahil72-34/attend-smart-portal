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

  let autoTasksDispatched = 0;
  try {
    const startMin = parseHHMMToMinutes(settings.office_start_time || '10:45');
    const allowFallback = Boolean(Number(settings.auto_fallback_task_enabled ?? 1)) && nowParts.minutesOfDay >= (startMin + 15);
    autoTasksDispatched = await dispatchAutoTaskRules(nowParts.dateStr, now, null, { includeFallback: allowFallback });
  } catch (err) {
    console.warn('[Auto Task Rule Warn]', err.message);
  }

  return {
    date: nowParts.dateStr,
    weekday,
    isWorkingDay: true,
    autoMarkedAbsent,
    autoCheckedOut,
    delayedTasksFlagged,
    autoTasksDispatched
  };
}

async function dispatchAutoTaskRules(todayStr, now = new Date(), specificRuleId = null, { includeFallback = false } = {}) {
  const rules = specificRuleId
    ? await all('SELECT * FROM auto_task_rules WHERE id = ? AND is_active = 1', [specificRuleId])
    : await all("SELECT * FROM auto_task_rules WHERE is_active = 1 AND (last_dispatched_date IS NULL OR last_dispatched_date != ?)", [todayStr]);

  const allActiveEmps = await all('SELECT emp_code, name, department, primary_skill, is_remote, work_mode, email, phone FROM employees WHERE is_active = 1');
  let count = 0;
  const nowIso = now.toISOString();

  for (const rule of rules) {
    let targetEmps = [];
    if (rule.target_mode === 'all_online') {
      targetEmps = allActiveEmps.filter((e) => Number(e.is_remote) === 1 || e.work_mode === 'online' || e.work_mode === 'both');
    } else {
      let codes = [];
      try { codes = JSON.parse(rule.target_emp_codes_json || '[]'); } catch { codes = []; }
      const codeSet = new Set(codes.map(String));
      targetEmps = allActiveEmps.filter((e) => codeSet.has(e.emp_code));
    }

    const expHrs = Math.max(0.5, Number(rule.expected_hours || 8));
    const winHrs = Number(rule.upload_window_hours ?? 24);
    const deadlineAt = new Date(now.getTime() + expHrs * 3600000).toISOString();
    const uploadExpiresAt = winHrs > 0 ? new Date(now.getTime() + winHrs * 3600000).toISOString() : null;

    for (let i = 0; i < targetEmps.length; i++) {
      const emp = targetEmps[i];
      const dupTitle = `${rule.title} (${todayStr})`;
      const exists = await get(
        'SELECT id FROM tasks WHERE assigned_to_code = ? AND title = ?',
        [emp.emp_code, dupTitle]
      );
      if (exists) continue;

      const taskCode = `AUTO-${todayStr.replace(/-/g, '').slice(-4)}-${rule.id}-${emp.emp_code}`;
      await insert(
        `INSERT INTO tasks (
          task_code, project_id, department, required_skill, title, description, instructions,
          expected_output, evaluation_criteria_json, priority, assigned_to_code, assigned_to_name,
          assigned_by, assigned_at, expected_hours, deadline_at, upload_window_hours, upload_expires_at,
          is_upload_locked, progress_pct, time_spent_minutes, is_remote_task, status, latest_ai_status,
          created_at, updated_at
        ) VALUES (?, NULL, ?, ?, ?, ?, '', ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, 1, 'pending', 'not_submitted', ?, ?)`,
        [
          taskCode, rule.department, rule.required_skill || rule.department, dupTitle, rule.description,
          rule.expected_output, rule.priority || 'medium', emp.emp_code, emp.name,
          `auto-rule:${rule.created_by}`, nowIso, expHrs, deadlineAt, winHrs, uploadExpiresAt, nowIso, nowIso
        ]
      );
      await createNotification({
        employeeCode: emp.emp_code,
        type: 'task_assigned',
        title: `Auto Daily Task: ${dupTitle}`,
        message: `Automatically assigned to you (${rule.department}). Complete within ${winHrs || 24}h upload window.`,
        severity: 'info',
        sendEmail: true,
        recipientEmail: emp.email || ''
      });
      count++;
    }
    await run('UPDATE auto_task_rules SET last_dispatched_date = ? WHERE id = ?', [todayStr, rule.id]);
  }

  // If Admin forgot to assign a daily task today, AI automatically creates a skill-matched task for active online/remote employees
  if (includeFallback && !specificRuleId) {
    const todaysTasks = await all('SELECT assigned_to_code FROM tasks WHERE assigned_at LIKE ?', [`${todayStr}%`]);
    const assignedToday = new Set(todaysTasks.map((t) => t.assigned_to_code));
    const deadlineAt = new Date(now.getTime() + 8 * 3600000).toISOString();
    const uploadExpiresAt = new Date(now.getTime() + 24 * 3600000).toISOString();

    for (const emp of allActiveEmps) {
      if (assignedToday.has(emp.emp_code)) continue;
      if (Number(emp.is_remote) !== 1 && emp.work_mode !== 'online') continue;
      const skill = emp.primary_skill || emp.department || 'General';
      const title = `Auto Daily ${skill} Deliverable (${todayStr})`;
      const taskCode = `FB-${todayStr.replace(/-/g, '')}-${emp.emp_code}`;
      const existingCode = await get('SELECT id FROM tasks WHERE task_code = ?', [taskCode]);
      if (existingCode) continue;

      await insert(
        `INSERT INTO tasks (
          task_code, project_id, department, required_skill, title, description, instructions,
          expected_output, evaluation_criteria_json, priority, assigned_to_code, assigned_to_name,
          assigned_by, assigned_at, expected_hours, deadline_at, upload_window_hours, upload_expires_at,
          is_upload_locked, progress_pct, time_spent_minutes, is_remote_task, status, latest_ai_status,
          created_at, updated_at
        ) VALUES (?, NULL, ?, ?, ?, ?, '', ?, ?, 'medium', ?, ?, 'TEJASKP-AI-AutoScheduler', ?, 8, ?, 24, ?, 0, 0, 0, 1, 'pending', 'not_submitted', ?, ?)`,
        [
          taskCode,
          emp.department || skill,
          skill,
          title,
          `Automatically assigned because no manual daily task was logged yet. Submit your ${skill} progress deliverable within 24h.`,
          `Completed ${skill} deliverable file + summary notes`,
          JSON.stringify([skill, 'deliverable', 'summary']),
          emp.emp_code,
          emp.name,
          nowIso,
          deadlineAt,
          uploadExpiresAt,
          nowIso,
          nowIso
        ]
      );
      await createNotification({
        employeeCode: emp.emp_code,
        type: 'task_assigned',
        title: `Auto AI Daily Task: ${title}`,
        message: `AI auto-assigned today's ${skill} task (24h upload window).`,
        severity: 'info',
        sendEmail: true,
        recipientEmail: emp.email || ''
      });
      count++;
    }
  }
  return count;
}

module.exports = { runAttendanceAutomation, getWeekdayShortInTz, dispatchAutoTaskRules };
