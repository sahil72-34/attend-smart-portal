const express = require('express');
const { get, all, run, insert } = require('../db');
const { SUPPORTED_DEPARTMENTS } = require('../db/seed');
const { authenticate, requireRole, isEmployeeRole, isManagerRole } = require('../middleware/auth');
const { createNotification, broadcastSyncEvent } = require('../services/notifier');
const { logAudit } = require('../services/audit');
const { runAttendanceAutomation, dispatchAutoTaskRules } = require('../services/automation');
const { getPartsInTimezone } = require('../utils/time');
const {
  sha256Hex,
  extractTextPreview,
  recommendEmployeesForTask,
  evaluateTaskSubmission,
  analyzeEmployeeSkillsAndLearning
} = require('../services/aiEngine');

const router = express.Router();
const MAX_UPLOAD_BYTES = 2.5 * 1024 * 1024;

function decodeBase64Size(b64) {
  if (!b64 || typeof b64 !== 'string') return 0;
  const clean = b64.includes(',') ? b64.split(',').pop() : b64;
  return Math.floor((clean.length * 3) / 4);
}

function safeJsonArray(raw, fallback = []) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function hydrateTask(row, empStrikes = 0) {
  if (!row) return null;
  const deadlineMs = Date.parse(row.deadline_at || '');
  const nowMs = Date.now();
  const isTerminal = ['approved', 'cancelled'].includes(row.status);
  const autoDelayed = !isTerminal && !row.actual_completed_at && Number.isFinite(deadlineMs) && nowMs > deadlineMs;
  const expMs = Date.parse(row.upload_expires_at || '');
  const unlockedMs = Date.parse(row.unlocked_at || '');
  const unlockedAfterExp = Number.isFinite(unlockedMs) && (!Number.isFinite(expMs) || unlockedMs >= expMs);
  const uploadWindowExpired = !isTerminal && Number.isFinite(expMs) && nowMs > expMs && !unlockedAfterExp;
  const hardLocked = Boolean(Number(row.is_upload_locked));
  const effectiveUploadLocked = !isTerminal && (hardLocked || (uploadWindowExpired && Number(empStrikes || 0) >= 2));

  return {
    ...row,
    evaluation_criteria: safeJsonArray(row.evaluation_criteria_json),
    is_remote_task: Boolean(Number(row.is_remote_task)),
    is_delayed: Boolean(Number(row.is_delayed) || autoDelayed),
    has_reference_file: Boolean(row.reference_file_name),
    upload_window_hours: Number(row.upload_window_hours ?? 24),
    upload_window_expired: uploadWindowExpired,
    is_upload_locked: hardLocked,
    effective_upload_locked: effectiveUploadLocked,
    late_task_strikes: Number(empStrikes || 0)
  };
}

function hydrateVerification(v) {
  if (!v) return null;
  return {
    ...v,
    policy_compliant: Boolean(Number(v.policy_compliant)),
    ai_flag_triggered: Boolean(Number(v.ai_flag_triggered)),
    evidence_checked: safeJsonArray(v.evidence_checked_json),
    completed_requirements: safeJsonArray(v.completed_requirements_json),
    missing_requirements: safeJsonArray(v.missing_requirements_json),
    mistakes_found: safeJsonArray(v.mistakes_found_json),
    suggestions: safeJsonArray(v.suggestions_json)
  };
}

async function recalculateEmployeeScores(employeeCode) {
  if (!employeeCode) return;
  const [tasks, verifs] = await Promise.all([
    all('SELECT id, status, latest_score, is_delayed FROM tasks WHERE assigned_to_code = ?', [employeeCode]),
    all('SELECT total_score, human_contribution_pct, policy_compliant FROM ai_verifications WHERE employee_code = ?', [employeeCode])
  ]);
  const scoredTasks = tasks.filter((t) => t.latest_score !== null && t.latest_score !== undefined);
  const avgTaskScore = scoredTasks.length
    ? scoredTasks.reduce((sum, t) => sum + Number(t.latest_score || 0), 0) / scoredTasks.length
    : 100;
  const approvedCount = tasks.filter((t) => t.status === 'approved').length;
  const rejectedCount = tasks.filter((t) => t.status === 'rejected').length;
  const perfScore = Math.max(
    0,
    Math.min(100, Math.round(avgTaskScore + Math.min(5, approvedCount) - rejectedCount * 4))
  );

  let trustScore = 100;
  if (verifs.length) {
    const compliantCount = verifs.filter((v) => Number(v.policy_compliant) === 1).length;
    const avgHuman = verifs.reduce((s, v) => s + Number(v.human_contribution_pct || 100), 0) / verifs.length;
    trustScore = Math.max(0, Math.min(100, Math.round((compliantCount / verifs.length) * 60 + avgHuman * 0.4)));
  }

  await run(
    'UPDATE employees SET performance_score = ?, ai_trust_score = ? WHERE emp_code = ?',
    [perfScore, trustScore, employeeCode]
  );
}

router.get('/meta', authenticate, async (_req, res) => {
  try {
    const projects = await all("SELECT id, name, code, department, status FROM projects WHERE status != 'archived' ORDER BY id DESC");
    res.json({
      departments: SUPPORTED_DEPARTMENTS,
      projects,
      priorities: ['low', 'medium', 'high', 'urgent'],
      statuses: ['pending', 'in_progress', 'under_review', 'flagged', 'approved', 'rejected', 'needs_revision']
    });
  } catch (err) {
    console.error('[Tasks Meta Error]', err);
    res.status(500).json({ error: 'Failed to load task metadata.' });
  }
});

router.get('/recommend', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (req, res) => {
  try {
    const department = String(req.query.department || '').trim();
    const requiredSkill = String(req.query.skill || req.query.required_skill || '').trim();

    const [employees, activeRows] = await Promise.all([
      all('SELECT * FROM employees WHERE is_active = 1 ORDER BY name ASC'),
      all("SELECT assigned_to_code FROM tasks WHERE status NOT IN ('approved', 'cancelled')")
    ]);

    const activeCounts = new Map();
    for (const r of activeRows) {
      activeCounts.set(r.assigned_to_code, (activeCounts.get(r.assigned_to_code) || 0) + 1);
    }

    const hydratedEmps = employees.map((e) => ({
      ...e,
      skills: safeJsonArray(e.skills_json)
    }));

    const result = recommendEmployeesForTask({
      department,
      requiredSkill,
      employees: hydratedEmps,
      activeTaskCounts: activeCounts
    });

    res.json(result);
  } catch (err) {
    console.error('[Recommend Employees Error]', err);
    res.status(500).json({ error: 'Failed to recommend employees.' });
  }
});

router.get('/my-dashboard', authenticate, async (req, res) => {
  try {
    await runAttendanceAutomation('auto-scheduler', { passive: true }).catch(() => {});
    const targetCode = isEmployeeRole(req.user.role)
      ? req.user.employee_code
      : String(req.query.employee_code || req.user.employee_code || '').trim();

    if (!targetCode) {
      return res.json({
        employee: null,
        stats: { total: 0, pending: 0, in_progress: 0, under_review: 0, approved: 0, rejected: 0, overdue: 0, flagged: 0, performance_score: 100, ai_trust_score: 100 },
        tasks: [],
        submissions: [],
        verifications: [],
        skill_analysis: null
      });
    }

    const [employee, rawTasks, submissions, rawVerifs, projects] = await Promise.all([
      get('SELECT * FROM employees WHERE emp_code = ?', [targetCode]),
      all('SELECT * FROM tasks WHERE assigned_to_code = ? ORDER BY id DESC', [targetCode]),
      all(
        `SELECT s.id, s.task_id, s.employee_code, s.version_number, s.submission_notes, s.deliverable_summary,
                s.file_name, s.file_mime, s.file_size_bytes, s.file_hash, s.declared_ai_pct, s.ai_tools_used,
                s.work_process_log, s.git_commit_refs, s.edit_history_summary, s.github_pr_url, s.time_spent_minutes, s.submitted_at,
                t.task_code, t.title AS task_title, t.department, t.status AS task_status
         FROM task_submissions s
         LEFT JOIN tasks t ON t.id = s.task_id
         WHERE s.employee_code = ?
         ORDER BY s.id DESC LIMIT 100`,
        [targetCode]
      ),
      all('SELECT * FROM ai_verifications WHERE employee_code = ? ORDER BY id DESC LIMIT 100', [targetCode]),
      all('SELECT id, name, code FROM projects')
    ]);

    const projectMap = new Map(projects.map((p) => [p.id, p]));
    const subsByTask = new Map();
    for (const s of submissions) {
      if (!subsByTask.has(s.task_id)) subsByTask.set(s.task_id, []);
      subsByTask.get(s.task_id).push(s);
    }

    const empStrikes = Number(employee?.late_task_strikes || 0);
    const tasks = rawTasks.map((t) => {
      const h = hydrateTask(t, empStrikes);
      const prj = t.project_id ? projectMap.get(t.project_id) : null;
      const taskSubs = subsByTask.get(t.id) || [];
      const latestSub = taskSubs[0] || null;
      const done = taskSubs.length > 0 || Boolean(t.actual_completed_at) || t.status === 'approved';
      return {
        ...h,
        project_name: prj ? prj.name : '',
        submission_count: taskSubs.length,
        employee_done: done,
        last_submitted_at: latestSub?.submitted_at || t.actual_completed_at || '',
        last_file_name: taskSubs.find((s) => s.file_name)?.file_name || ''
      };
    });

    const verifications = rawVerifs.map(hydrateVerification);
    const verifBySub = new Map(verifications.map((v) => [v.submission_id, v]));
    const enrichedSubmissions = submissions.map((s) => ({
      ...s,
      verification: verifBySub.get(s.id) || null
    }));

    const doneCount = tasks.filter((t) => t.employee_done).length;
    const stats = {
      total: tasks.length,
      done_count: doneCount,
      not_done_count: Math.max(0, tasks.length - doneCount),
      pending: tasks.filter((t) => t.status === 'pending').length,
      in_progress: tasks.filter((t) => t.status === 'in_progress').length,
      under_review: tasks.filter((t) => ['under_review', 'flagged'].includes(t.status)).length,
      approved: tasks.filter((t) => t.status === 'approved').length,
      rejected: tasks.filter((t) => ['rejected', 'needs_revision'].includes(t.status)).length,
      overdue: tasks.filter((t) => t.is_delayed && t.status !== 'approved').length,
      flagged: tasks.filter((t) => t.latest_ai_status === 'flagged' || t.status === 'flagged').length,
      locked: tasks.filter((t) => t.effective_upload_locked).length,
      late_task_strikes: empStrikes,
      max_late_task_chances: 2,
      performance_score: employee ? Number(employee.performance_score ?? 100) : 100,
      ai_trust_score: employee ? Number(employee.ai_trust_score ?? 100) : 100
    };

    const hydratedEmp = employee ? { ...employee, skills: safeJsonArray(employee.skills_json) } : { emp_code: targetCode, name: targetCode };
    const skillAnalysis = analyzeEmployeeSkillsAndLearning({ employee: hydratedEmp, tasks, verifications });

    res.json({
      employee: hydratedEmp,
      stats,
      tasks,
      submissions: enrichedSubmissions,
      verifications,
      skill_analysis: skillAnalysis
    });
  } catch (err) {
    console.error('[My Dashboard Error]', err);
    res.status(500).json({ error: 'Failed to load employee AI dashboard.' });
  }
});

router.get('/admin-analytics', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const [employees, attendanceToday, rawTasks, verifications] = await Promise.all([
      all('SELECT * FROM employees WHERE is_active = 1 ORDER BY name ASC'),
      all('SELECT employee_code, status FROM attendance WHERE date = ?', [today]),
      all('SELECT * FROM tasks'),
      all('SELECT * FROM ai_verifications')
    ]);

    const tasks = rawTasks.map(hydrateTask);
    const attMap = new Map(attendanceToday.map((a) => [a.employee_code, a.status]));
    const remoteEmps = employees.filter((e) => Number(e.is_remote) === 1 || e.work_mode === 'online');
    const onsiteEmps = employees.filter((e) => Number(e.is_remote) !== 1 && e.work_mode !== 'online');
    const presentCount = attendanceToday.filter((a) => ['present', 'late', 'wfh', 'half_day'].includes(a.status)).length;
    const absentCount = attendanceToday.filter((a) => a.status === 'absent').length;

    const deptBuckets = new Map();
    for (const e of employees) {
      const d = e.department || 'General';
      if (!deptBuckets.has(d)) {
        deptBuckets.set(d, { department: d, employees: 0, tasks: 0, completed: 0, delayed: 0, scores: [] });
      }
      deptBuckets.get(d).employees += 1;
    }
    for (const t of tasks) {
      const d = t.department || 'General';
      if (!deptBuckets.has(d)) {
        deptBuckets.set(d, { department: d, employees: 0, tasks: 0, completed: 0, delayed: 0, scores: [] });
      }
      const b = deptBuckets.get(d);
      b.tasks += 1;
      if (t.status === 'approved') b.completed += 1;
      if (t.is_delayed) b.delayed += 1;
      if (t.latest_score !== null && t.latest_score !== undefined) b.scores.push(Number(t.latest_score));
    }

    const departmentPerformance = Array.from(deptBuckets.values()).map((b) => ({
      department: b.department,
      employees: b.employees,
      tasks: b.tasks,
      completed: b.completed,
      delayed: b.delayed,
      completion_rate: b.tasks ? Math.round((b.completed / b.tasks) * 100) : 0,
      avg_score: b.scores.length ? Math.round(b.scores.reduce((s, v) => s + v, 0) / b.scores.length) : null
    }));

    // Monthly task summary (last 6 months)
    const monthBuckets = new Map();
    for (const t of tasks) {
      const m = String(t.assigned_at || t.created_at || today).slice(0, 7);
      if (!monthBuckets.has(m)) monthBuckets.set(m, { month: m, assigned: 0, completed: 0, delayed: 0, scores: [] });
      const mb = monthBuckets.get(m);
      mb.assigned += 1;
      if (t.status === 'approved') mb.completed += 1;
      if (t.is_delayed) mb.delayed += 1;
      if (t.latest_score !== null && t.latest_score !== undefined) mb.scores.push(Number(t.latest_score));
    }
    const monthlyReports = Array.from(monthBuckets.values())
      .sort((a, b) => a.month.localeCompare(b.month))
      .slice(-6)
      .map((m) => ({
        month: m.month,
        assigned: m.assigned,
        completed: m.completed,
        delayed: m.delayed,
        avg_score: m.scores.length ? Math.round(m.scores.reduce((s, v) => s + v, 0) / m.scores.length) : null
      }));

    // Leaderboard based on verified work quality, completion & reliability (NOT raw online hours)
    const leaderboard = employees
      .map((emp) => {
        const empTasks = tasks.filter((t) => t.assigned_to_code === emp.emp_code);
        const approved = empTasks.filter((t) => t.status === 'approved');
        const onTimeApproved = approved.filter((t) => !t.is_delayed).length;
        const flagged = empTasks.filter((t) => t.latest_ai_status === 'flagged').length;
        const scores = empTasks.map((t) => t.latest_score).filter((s) => s !== null && s !== undefined).map(Number);
        const avgQuality = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : Number(emp.performance_score ?? 100);
        const completionRate = empTasks.length ? Math.round((approved.length / empTasks.length) * 100) : 0;
        const reliabilityRate = approved.length ? Math.round((onTimeApproved / approved.length) * 100) : 100;
        const rankIndex = Math.round(avgQuality * 0.55 + completionRate * 0.25 + reliabilityRate * 0.2 - flagged * 8);
        return {
          emp_code: emp.emp_code,
          name: emp.name,
          department: emp.department,
          primary_skill: emp.primary_skill || emp.department,
          is_remote: Boolean(Number(emp.is_remote) || emp.work_mode === 'online'),
          today_attendance: attMap.get(emp.emp_code) || 'unmarked',
          total_tasks: empTasks.length,
          completed_tasks: approved.length,
          avg_quality_score: avgQuality,
          completion_rate: completionRate,
          reliability_rate: reliabilityRate,
          ai_trust_score: Number(emp.ai_trust_score ?? 100),
          flagged_count: flagged,
          leaderboard_score: Math.max(0, Math.min(100, rankIndex))
        };
      })
      .sort((a, b) => b.leaderboard_score - a.leaderboard_score || b.completed_tasks - a.completed_tasks);

    const flaggedVerifs = verifications.filter((v) => Number(v.ai_flag_triggered) === 1).length;
    const compliantVerifs = verifications.filter((v) => Number(v.policy_compliant) === 1).length;
    const avgVerifScore = verifications.length
      ? Math.round(verifications.reduce((s, v) => s + Number(v.total_score || 0), 0) / verifications.length)
      : 0;
    const avgDeclaredAi = verifications.length
      ? Math.round(verifications.reduce((s, v) => s + Number(v.declared_ai_pct || 0), 0) / verifications.length)
      : 0;

    res.json({
      workforce: {
        total_employees: employees.length,
        remote_employees: remoteEmps.length,
        onsite_employees: onsiteEmps.length,
        present_today: presentCount,
        absent_today: absentCount
      },
      tasks: {
        total: tasks.length,
        completed: tasks.filter((t) => t.status === 'approved').length,
        pending: tasks.filter((t) => ['pending', 'in_progress'].includes(t.status)).length,
        delayed: tasks.filter((t) => t.is_delayed && t.status !== 'approved').length,
        awaiting_approval: tasks.filter((t) => ['under_review', 'flagged'].includes(t.status)).length,
        rejected: tasks.filter((t) => ['rejected', 'needs_revision'].includes(t.status)).length
      },
      ai_verification_stats: {
        total_verifications: verifications.length,
        verified_count: verifications.length - flaggedVerifs,
        flagged_count: flaggedVerifs,
        avg_score: avgVerifScore,
        avg_declared_ai_pct: avgDeclaredAi,
        policy_compliance_rate: verifications.length ? Math.round((compliantVerifs / verifications.length) * 100) : 100
      },
      department_performance: departmentPerformance,
      monthly_reports: monthlyReports,
      leaderboard
    });
  } catch (err) {
    console.error('[Admin Analytics Error]', err);
    res.status(500).json({ error: 'Failed to load AI analytics.' });
  }
});

router.get('/employee-profile/:empCode', authenticate, async (req, res) => {
  try {
    const empCode = String(req.params.empCode || '').trim();
    if (isEmployeeRole(req.user.role) && req.user.employee_code !== empCode) {
      return res.status(403).json({ error: 'You can only view your own employee profile.' });
    }

    const employee = await get('SELECT * FROM employees WHERE emp_code = ?', [empCode]);
    if (!employee) {
      return res.status(404).json({ error: 'Employee not found.' });
    }

    const filterStatus = String(req.query.status || '').trim();
    const filterDept = String(req.query.department || '').trim();
    const filterProjectId = req.query.project_id ? Number(req.query.project_id) : null;
    const dateFrom = String(req.query.date_from || '').trim();
    const dateTo = String(req.query.date_to || '').trim();

    const [attendance, rawTasks, submissions, rawVerifs, projects] = await Promise.all([
      all('SELECT * FROM attendance WHERE employee_code = ? ORDER BY date DESC LIMIT 90', [empCode]),
      all('SELECT * FROM tasks WHERE assigned_to_code = ? ORDER BY id DESC', [empCode]),
      all(
        `SELECT id, task_id, employee_code, version_number, submission_notes, deliverable_summary,
                file_name, file_mime, file_size_bytes, file_hash, declared_ai_pct, ai_tools_used,
                work_process_log, git_commit_refs, edit_history_summary, github_pr_url, time_spent_minutes, submitted_at
         FROM task_submissions WHERE employee_code = ? ORDER BY id DESC`,
        [empCode]
      ),
      all('SELECT * FROM ai_verifications WHERE employee_code = ? ORDER BY id DESC', [empCode]),
      all('SELECT id, name, code FROM projects')
    ]);

    const projectMap = new Map(projects.map((p) => [p.id, p]));
    const subsByTask = new Map();
    for (const s of submissions) {
      if (!subsByTask.has(s.task_id)) subsByTask.set(s.task_id, []);
      subsByTask.get(s.task_id).push(s);
    }

    const empStrikes = Number(employee?.late_task_strikes || 0);
    const allTasks = rawTasks.map((t) => {
      const h = hydrateTask(t, empStrikes);
      const prj = t.project_id ? projectMap.get(t.project_id) : null;
      const taskSubs = subsByTask.get(t.id) || [];
      const latestSub = taskSubs[0] || null;
      return {
        ...h,
        project_name: prj ? prj.name : '',
        submission_count: taskSubs.length,
        latest_submission: latestSub,
        uploaded_files: taskSubs
          .filter((s) => s.file_name)
          .map((s) => ({
            submission_id: s.id,
            version_number: s.version_number,
            file_name: s.file_name,
            file_mime: s.file_mime,
            file_size_bytes: s.file_size_bytes,
            submitted_at: s.submitted_at
          })),
        completed_at_display: t.actual_completed_at || latestSub?.submitted_at || ''
      };
    });

    const filteredTasks = allTasks.filter((t) => {
      if (filterStatus && t.status !== filterStatus) return false;
      if (filterDept && t.department !== filterDept) return false;
      if (filterProjectId && Number(t.project_id) !== filterProjectId) return false;
      const assignedDay = String(t.assigned_at || '').slice(0, 10);
      if (dateFrom && assignedDay && assignedDay < dateFrom) return false;
      if (dateTo && assignedDay && assignedDay > dateTo) return false;
      return true;
    });

    const verifications = rawVerifs.map(hydrateVerification);
    const hydratedEmp = {
      ...employee,
      skills: safeJsonArray(employee.skills_json),
      is_remote: Boolean(Number(employee.is_remote) || employee.work_mode === 'online')
    };

    const skillAnalysis = analyzeEmployeeSkillsAndLearning({
      employee: hydratedEmp,
      tasks: allTasks,
      verifications
    });

    const totalMinutesWorked = allTasks.reduce((acc, t) => acc + Number(t.time_spent_minutes || 0), 0);
    const summary = {
      assigned: allTasks.length,
      completed: allTasks.filter((t) => t.status === 'approved').length,
      pending: allTasks.filter((t) => ['pending', 'in_progress'].includes(t.status)).length,
      under_review: allTasks.filter((t) => ['under_review', 'flagged'].includes(t.status)).length,
      rejected: allTasks.filter((t) => ['rejected', 'needs_revision'].includes(t.status)).length,
      delayed: allTasks.filter((t) => t.is_delayed).length,
      flagged_ai: verifications.filter((v) => v.ai_flag_triggered).length,
      files_uploaded: submissions.filter((s) => s.file_name).length,
      total_time_minutes: totalMinutesWorked,
      attendance_present: attendance.filter((a) => ['present', 'late', 'wfh', 'half_day'].includes(a.status)).length,
      attendance_absent: attendance.filter((a) => a.status === 'absent').length
    };

    const managerFeedback = verifications
      .filter((v) => v.manager_feedback || v.override_reason)
      .map((v) => ({
        task_id: v.task_id,
        decision: v.manager_decision,
        feedback: v.manager_feedback,
        override_reason: v.override_reason,
        reviewed_by: v.reviewed_by,
        reviewed_at: v.reviewed_at
      }));

    res.json({
      employee: hydratedEmp,
      summary,
      attendance_history: attendance,
      tasks: filteredTasks,
      submissions,
      ai_verifications: verifications,
      skill_analysis: skillAnalysis,
      manager_feedback: managerFeedback
    });
  } catch (err) {
    console.error('[Employee Profile Error]', err);
    res.status(500).json({ error: 'Failed to load employee profile.' });
  }
});

router.get('/', authenticate, async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 25)));
    const department = String(req.query.department || '').trim();
    const status = String(req.query.status || '').trim();
    const priority = String(req.query.priority || '').trim();
    const projectId = req.query.project_id ? Number(req.query.project_id) : null;
    const assignedTo = String(req.query.assigned_to_code || '').trim();
    const remoteOnly = req.query.is_remote_task === '1' || req.query.is_remote_task === 'true';
    const q = String(req.query.q || '').trim().toLowerCase();

    const [rawTasks, projects, empStrikesRows, subStatsRows] = await Promise.all([
      all(
        `SELECT t.id, t.task_code, t.project_id, t.department, t.required_skill, t.title, t.description,
                t.instructions, t.expected_output, t.evaluation_criteria_json, t.reference_file_name,
                t.priority, t.assigned_to_code, t.assigned_to_name, t.assigned_by, t.assigned_at,
                t.expected_hours, t.deadline_at, t.progress_pct, t.time_spent_minutes, t.actual_completed_at,
                t.is_delayed, t.delay_reason, t.is_remote_task, t.github_repo_url, t.milestone_name,
                t.status, t.latest_score, t.latest_ai_status, t.reassigned_from_code, t.reassigned_reason,
                t.upload_window_hours, t.upload_expires_at, t.is_upload_locked, t.upload_locked_reason,
                t.unlocked_by, t.unlocked_at, t.created_at, t.updated_at
         FROM tasks t ORDER BY t.id DESC`
      ),
      all('SELECT id, name, code FROM projects'),
      all('SELECT emp_code, late_task_strikes FROM employees'),
      all(
        `SELECT task_id, COUNT(*) AS submission_count, MAX(submitted_at) AS last_submitted_at, MAX(file_name) AS last_file_name
         FROM task_submissions
         GROUP BY task_id`
      )
    ]);

    const projectMap = new Map(projects.map((p) => [p.id, p]));
    const strikesMap = new Map(empStrikesRows.map((e) => [e.emp_code, Number(e.late_task_strikes || 0)]));
    const subStatsMap = new Map(subStatsRows.map((s) => [Number(s.task_id), s]));
    const isEmp = isEmployeeRole(req.user.role);
    const myCode = req.user.employee_code || '__none__';

    const filtered = rawTasks
      .map((t) => {
        const h = hydrateTask(t, strikesMap.get(t.assigned_to_code) || 0);
        const prj = t.project_id ? projectMap.get(t.project_id) : null;
        const ss = subStatsMap.get(Number(t.id));
        const subCount = Number(ss?.submission_count || 0);
        const done = subCount > 0 || Boolean(t.actual_completed_at) || t.status === 'approved';
        return {
          ...h,
          project_name: prj ? prj.name : '',
          submission_count: subCount,
          employee_done: done,
          last_submitted_at: ss?.last_submitted_at || t.actual_completed_at || '',
          last_file_name: ss?.last_file_name || ''
        };
      })
      .filter((t) => {
        if (isEmp && t.assigned_to_code !== myCode) return false;
        if (!isEmp && assignedTo && t.assigned_to_code !== assignedTo) return false;
        if (department && t.department !== department) return false;
        if (status && t.status !== status) return false;
        if (priority && t.priority !== priority) return false;
        if (projectId && Number(t.project_id) !== projectId) return false;
        if (remoteOnly && !t.is_remote_task) return false;
        if (q && !(
          t.title.toLowerCase().includes(q) ||
          t.task_code.toLowerCase().includes(q) ||
          (t.assigned_to_name || '').toLowerCase().includes(q) ||
          (t.department || '').toLowerCase().includes(q) ||
          (t.required_skill || '').toLowerCase().includes(q)
        )) return false;
        return true;
      });

    const total = filtered.length;
    const start = (page - 1) * limit;
    const items = filtered.slice(start, start + limit);

    res.json({
      tasks: items,
      pagination: {
        page,
        limit,
        total,
        total_pages: Math.max(1, Math.ceil(total / limit))
      }
    });
  } catch (err) {
    console.error('[List Tasks Error]', err);
    res.status(500).json({ error: 'Failed to load tasks.' });
  }
});

router.get('/auto-rules', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (_req, res) => {
  try {
    const rules = await all('SELECT * FROM auto_task_rules WHERE is_active = 1 ORDER BY id DESC');
    res.json({
      rules: rules.map((r) => ({
        ...r,
        target_emp_codes: safeJsonArray(r.target_emp_codes_json)
      }))
    });
  } catch (err) {
    console.error('[List Auto Rules Error]', err);
    res.status(500).json({ error: 'Failed to load auto task rules.' });
  }
});

router.post('/auto-rules', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (req, res) => {
  try {
    const title = String(req.body.title || '').trim();
    const department = String(req.body.department || 'Web Development').trim();
    const requiredSkill = String(req.body.required_skill || department).trim();
    const description = String(req.body.description || '').trim();
    const expectedOutput = String(req.body.expected_output || '').trim();
    const priority = ['low', 'medium', 'high', 'urgent'].includes(req.body.priority) ? req.body.priority : 'medium';
    const expectedHours = Math.max(0.5, Number(req.body.expected_hours || 8));
    const uploadWindowHours = req.body.upload_window_hours !== undefined ? Math.max(0, Number(req.body.upload_window_hours)) : 24;
    const targetMode = req.body.target_mode === 'all_online' ? 'all_online' : 'selected';
    const targetCodes = Array.isArray(req.body.target_emp_codes)
      ? req.body.target_emp_codes.map((c) => String(c).trim()).filter(Boolean)
      : [];

    if (!title) return res.status(400).json({ error: 'Auto task rule title is required.' });
    if (targetMode === 'selected' && !targetCodes.length) {
      return res.status(400).json({ error: 'Select at least one employee or choose All Online Employees.' });
    }

    const ins = await insert(
      `INSERT INTO auto_task_rules (
        title, department, required_skill, description, expected_output, priority,
        expected_hours, upload_window_hours, target_mode, target_emp_codes_json, is_active, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [
        title, department, requiredSkill, description, expectedOutput, priority,
        expectedHours, uploadWindowHours, targetMode, JSON.stringify(targetCodes),
        req.user.username, new Date().toISOString()
      ]
    );

    let dispatchedNow = 0;
    if (req.body.dispatch_now !== false) {
      const settings = await get('SELECT timezone FROM office_settings WHERE id = 1');
      const now = new Date();
      const todayStr = getPartsInTimezone(now, settings?.timezone || 'Asia/Kolkata').dateStr;
      dispatchedNow = await dispatchAutoTaskRules(todayStr, now, ins.id);
    }

    await logAudit({
      req,
      action: 'AUTO_TASK_RULE_CREATED',
      entityType: 'auto_task_rule',
      entityId: ins.id,
      details: { title, targetMode, targetCodes, dispatchedNow }
    });
    const rule = await get('SELECT * FROM auto_task_rules WHERE id = ?', [ins.id]);
    res.status(201).json({ rule: { ...rule, target_emp_codes: safeJsonArray(rule.target_emp_codes_json) }, dispatched_now: dispatchedNow });
  } catch (err) {
    console.error('[Create Auto Rule Error]', err);
    res.status(500).json({ error: 'Failed to create auto task rule.' });
  }
});

router.delete('/auto-rules/:id', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (req, res) => {
  try {
    await run('UPDATE auto_task_rules SET is_active = 0 WHERE id = ?', [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to disable auto task rule.' });
  }
});

router.post('/auto-fallback-run', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (req, res) => {
  try {
    const settings = await get('SELECT timezone FROM office_settings WHERE id = 1');
    const now = new Date();
    const todayStr = getPartsInTimezone(now, settings?.timezone || 'Asia/Kolkata').dateStr;
    const dispatched = await dispatchAutoTaskRules(todayStr, now, null, { includeFallback: true });
    res.json({ ok: true, dispatched, date: todayStr });
  } catch (err) {
    console.error('[Fallback Auto Assign Error]', err);
    res.status(500).json({ error: 'Failed to run auto fallback task assignment.' });
  }
});

router.get('/:id', authenticate, async (req, res) => {
  try {
    const taskId = Number(req.params.id);
    const taskRow = await get('SELECT * FROM tasks WHERE id = ?', [taskId]);
    if (!taskRow) return res.status(404).json({ error: 'Task not found.' });

    if (isEmployeeRole(req.user.role) && taskRow.assigned_to_code !== req.user.employee_code) {
      return res.status(403).json({ error: 'Access denied for this task.' });
    }

    const [project, submissions, verifications] = await Promise.all([
      taskRow.project_id ? get('SELECT id, name, code, department FROM projects WHERE id = ?', [taskRow.project_id]) : null,
      all(
        `SELECT id, task_id, employee_code, version_number, submission_notes, deliverable_summary,
                file_name, file_mime, file_size_bytes, file_hash, declared_ai_pct, ai_tools_used,
                work_process_log, git_commit_refs, edit_history_summary, github_pr_url, time_spent_minutes, submitted_at
         FROM task_submissions WHERE task_id = ? ORDER BY version_number DESC, id DESC`,
        [taskId]
      ),
      all('SELECT * FROM ai_verifications WHERE task_id = ? ORDER BY id DESC', [taskId])
    ]);

    const task = {
      ...hydrateTask(taskRow),
      reference_file_data: undefined,
      project
    };

    res.json({
      task,
      submissions,
      verifications: verifications.map(hydrateVerification)
    });
  } catch (err) {
    console.error('[Get Task Detail Error]', err);
    res.status(500).json({ error: 'Failed to load task details.' });
  }
});

router.get('/:id/reference-download', authenticate, async (req, res) => {
  try {
    const task = await get('SELECT id, assigned_to_code, reference_file_name, reference_file_data FROM tasks WHERE id = ?', [req.params.id]);
    if (!task || !task.reference_file_data) {
      return res.status(404).json({ error: 'Reference file not found.' });
    }
    if (isEmployeeRole(req.user.role) && task.assigned_to_code !== req.user.employee_code) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    res.json({
      file_name: task.reference_file_name,
      file_content_base64: task.reference_file_data
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to download reference file.' });
  }
});

router.get('/submissions/:subId/download', authenticate, async (req, res) => {
  try {
    const sub = await get(
      'SELECT id, task_id, employee_code, file_name, file_mime, file_content_base64 FROM task_submissions WHERE id = ?',
      [req.params.subId]
    );
    if (!sub || !sub.file_content_base64) {
      return res.status(404).json({ error: 'Submitted file not found.' });
    }
    if (isEmployeeRole(req.user.role) && sub.employee_code !== req.user.employee_code) {
      return res.status(403).json({ error: 'Access denied.' });
    }
    res.json({
      file_name: sub.file_name,
      file_mime: sub.file_mime,
      file_content_base64: sub.file_content_base64
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to download submission file.' });
  }
});

router.post('/', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (req, res) => {
  try {
    const title = String(req.body.title || '').trim();
    const department = String(req.body.department || 'General').trim();
    const requiredSkill = String(req.body.required_skill || department).trim();
    const description = String(req.body.description || '').trim();
    const instructions = String(req.body.instructions || '').trim();
    const expectedOutput = String(req.body.expected_output || '').trim();
    const priority = ['low', 'medium', 'high', 'urgent'].includes(req.body.priority) ? req.body.priority : 'medium';
    const projectId = req.body.project_id ? Number(req.body.project_id) : null;
    const expectedHours = Math.max(0.5, Number(req.body.expected_hours || 4));
    const uploadWindowHours = req.body.upload_window_hours !== undefined && req.body.upload_window_hours !== ''
      ? Math.max(0, Number(req.body.upload_window_hours))
      : 24;
    const milestoneName = String(req.body.milestone_name || '').trim();
    const githubRepoUrl = String(req.body.github_repo_url || '').trim();
    const isRemoteTask = req.body.is_remote_task ? 1 : 0;

    const criteria = Array.isArray(req.body.evaluation_criteria)
      ? req.body.evaluation_criteria.map((c) => String(c).trim()).filter(Boolean)
      : String(req.body.evaluation_criteria || '').split('\n').map((s) => s.trim()).filter(Boolean);

    const refFileName = String(req.body.reference_file_name || '').trim();
    const refFileData = req.body.reference_file_data ? String(req.body.reference_file_data) : null;
    if (refFileData && decodeBase64Size(refFileData) > MAX_UPLOAD_BYTES) {
      return res.status(400).json({ error: 'Reference file exceeds 2.5 MB limit.' });
    }

    if (!title) {
      return res.status(400).json({ error: 'Task title is required.' });
    }

    const now = new Date();
    const deadlineAt = req.body.deadline_at
      ? String(req.body.deadline_at).trim()
      : new Date(now.getTime() + expectedHours * 3600000).toISOString();
    const uploadExpiresAt = req.body.upload_expires_at
      ? String(req.body.upload_expires_at).trim()
      : (uploadWindowHours > 0 ? new Date(now.getTime() + uploadWindowHours * 3600000).toISOString() : null);

    let assignees = [];
    if (req.body.assign_all_online) {
      const onlineRows = await all("SELECT emp_code FROM employees WHERE is_active = 1 AND (is_remote = 1 OR work_mode IN ('online', 'both')) ORDER BY emp_code ASC");
      assignees = onlineRows.map((r) => r.emp_code);
    } else if (Array.isArray(req.body.assigned_to_codes) && req.body.assigned_to_codes.length) {
      assignees = req.body.assigned_to_codes.map((c) => String(c).trim()).filter(Boolean);
    } else if (req.body.assigned_to_code) {
      assignees = [String(req.body.assigned_to_code).trim()];
    } else if (req.body.auto_assign) {
      const [employees, activeRows] = await Promise.all([
        all('SELECT * FROM employees WHERE is_active = 1'),
        all("SELECT assigned_to_code FROM tasks WHERE status NOT IN ('approved', 'cancelled')")
      ]);
      const activeCounts = new Map();
      for (const r of activeRows) activeCounts.set(r.assigned_to_code, (activeCounts.get(r.assigned_to_code) || 0) + 1);
      const rec = recommendEmployeesForTask({
        department,
        requiredSkill,
        employees: employees.map((e) => ({ ...e, skills: safeJsonArray(e.skills_json) })),
        activeTaskCounts: activeCounts
      });
      if (rec.recommended) assignees = [rec.recommended.emp_code];
    }

    if (!assignees.length) {
      return res.status(400).json({ error: 'Select at least one employee or enable AI Auto-Assign.' });
    }

    const createdTasks = [];
    const nowIso = now.toISOString();

    for (let i = 0; i < assignees.length; i++) {
      const code = assignees[i];
      const emp = await get('SELECT emp_code, name, is_remote, work_mode, phone, email FROM employees WHERE emp_code = ?', [code]);
      if (!emp) {
        return res.status(404).json({ error: `Employee ${code} not found.` });
      }

      const taskCode = `TSK-${Date.now().toString().slice(-6)}-${i + 1}`;
      const remoteFlag = isRemoteTask || Number(emp.is_remote) === 1 || emp.work_mode === 'online' ? 1 : 0;

      const ins = await insert(
        `INSERT INTO tasks (
          task_code, project_id, department, required_skill, title, description, instructions,
          expected_output, evaluation_criteria_json, reference_file_name, reference_file_data,
          priority, assigned_to_code, assigned_to_name, assigned_by, assigned_at, expected_hours,
          deadline_at, upload_window_hours, upload_expires_at, is_upload_locked, progress_pct,
          time_spent_minutes, is_remote_task, github_repo_url, milestone_name, status, latest_ai_status,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, 'pending', 'not_submitted', ?, ?)`,
        [
          taskCode, projectId, department, requiredSkill, title, description, instructions,
          expectedOutput, JSON.stringify(criteria), refFileName, refFileData,
          priority, emp.emp_code, emp.name, req.user.username, nowIso, expectedHours,
          deadlineAt, uploadWindowHours, uploadExpiresAt, remoteFlag, githubRepoUrl, milestoneName, nowIso, nowIso
        ]
      );

      await createNotification({
        employeeCode: emp.emp_code,
        type: 'task_assigned',
        title: `New AI Task Assigned: ${title}`,
        message: `${req.user.name || req.user.username} assigned "${title}" (${department} • ${priority.toUpperCase()}). Deadline: ${deadlineAt.slice(0, 16).replace('T', ' ')}.`,
        severity: priority === 'urgent' ? 'warning' : 'info',
        recipientPhone: emp.phone
      });

      const created = await get('SELECT * FROM tasks WHERE id = ?', [ins.id]);
      createdTasks.push(hydrateTask(created));
    }

    await logAudit({
      req,
      action: 'TASK_ASSIGNED',
      entityType: 'task',
      entityId: createdTasks.map((t) => t.task_code).join(','),
      details: { title, department, requiredSkill, assignees }
    });
    broadcastSyncEvent('tasks_updated', { action: 'assigned' });

    res.status(201).json({ tasks: createdTasks, count: createdTasks.length });
  } catch (err) {
    console.error('[Create Task Error]', err);
    res.status(500).json({ error: 'Failed to create task.' });
  }
});

router.patch('/:id/progress', authenticate, async (req, res) => {
  try {
    const taskId = Number(req.params.id);
    const task = await get('SELECT * FROM tasks WHERE id = ?', [taskId]);
    if (!task) return res.status(404).json({ error: 'Task not found.' });

    if (isEmployeeRole(req.user.role) && task.assigned_to_code !== req.user.employee_code) {
      return res.status(403).json({ error: 'You can only update your own tasks.' });
    }

    const progressPct = Math.max(0, Math.min(100, Number(req.body.progress_pct ?? task.progress_pct)));
    const timeSpentMinutes = Math.max(0, Number(req.body.time_spent_minutes ?? task.time_spent_minutes));
    const delayReason = req.body.delay_reason !== undefined ? String(req.body.delay_reason).trim() : task.delay_reason;
    const nowIso = new Date().toISOString();
    const isPastDeadline = Number.isFinite(Date.parse(task.deadline_at)) && Date.now() > Date.parse(task.deadline_at);
    const isDelayed = (isPastDeadline || Boolean(delayReason) || Boolean(Number(task.is_delayed))) && task.status !== 'approved' ? 1 : 0;
    const nextStatus = task.status === 'pending' && progressPct > 0 ? 'in_progress' : task.status;

    await run(
      `UPDATE tasks
       SET progress_pct = ?, time_spent_minutes = ?, delay_reason = ?, is_delayed = ?, status = ?, updated_at = ?
       WHERE id = ?`,
      [progressPct, timeSpentMinutes, delayReason, isDelayed, nextStatus, nowIso, taskId]
    );

    if (isDelayed && Number(task.is_delayed) === 0) {
      await createNotification({
        employeeCode: task.assigned_to_code,
        type: 'task_delayed',
        title: `Task Delayed: ${task.title}`,
        message: `Task ${task.task_code} exceeded expected schedule. Good quality work is still evaluated fairly.${delayReason ? ` Reason: ${delayReason}` : ''}`,
        severity: 'warning'
      });
      await createNotification({
        targetRole: 'manager',
        employeeCode: task.assigned_to_code,
        type: 'task_delayed_alert',
        title: `Manager Alert: Task Delayed (${task.assigned_to_name})`,
        message: `${task.assigned_to_name} (${task.assigned_to_code}) logged a delay on "${task.title}" (${progressPct}% complete).`,
        severity: 'warning'
      });
    }

    broadcastSyncEvent('tasks_updated', { taskId });
    const updated = await get('SELECT * FROM tasks WHERE id = ?', [taskId]);
    res.json({ task: hydrateTask(updated) });
  } catch (err) {
    console.error('[Task Progress Error]', err);
    res.status(500).json({ error: 'Failed to update task progress.' });
  }
});

router.patch('/:id/reassign', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (req, res) => {
  try {
    const taskId = Number(req.params.id);
    const newCode = String(req.body.assigned_to_code || '').trim();
    const reason = String(req.body.reason || 'Workload balancing / availability reassignment').trim();
    if (!newCode) return res.status(400).json({ error: 'New employee_code is required.' });

    const [task, newEmp] = await Promise.all([
      get('SELECT * FROM tasks WHERE id = ?', [taskId]),
      get('SELECT emp_code, name, is_remote, work_mode FROM employees WHERE emp_code = ?', [newCode])
    ]);
    if (!task) return res.status(404).json({ error: 'Task not found.' });
    if (!newEmp) return res.status(404).json({ error: 'Target employee not found.' });

    const nowIso = new Date().toISOString();
    const prevCode = task.assigned_to_code;
    await run(
      `UPDATE tasks
       SET assigned_to_code = ?, assigned_to_name = ?, reassigned_from_code = ?, reassigned_reason = ?,
           is_remote_task = ?, updated_at = ?
       WHERE id = ?`,
      [
        newEmp.emp_code,
        newEmp.name,
        prevCode,
        reason,
        Number(newEmp.is_remote) === 1 || newEmp.work_mode === 'online' ? 1 : task.is_remote_task,
        nowIso,
        taskId
      ]
    );

    await createNotification({
      employeeCode: newEmp.emp_code,
      type: 'task_reassigned',
      title: `Task Reassigned to You: ${task.title}`,
      message: `Reassigned from ${prevCode} by ${req.user.username}. Reason: ${reason}`,
      severity: 'info'
    });
    if (prevCode && prevCode !== newEmp.emp_code) {
      await createNotification({
        employeeCode: prevCode,
        type: 'task_reassigned_away',
        title: `Task Reassigned: ${task.title}`,
        message: `Task ${task.task_code} was reassigned to ${newEmp.name} (${newEmp.emp_code}).`,
        severity: 'info'
      });
    }

    await logAudit({
      req,
      action: 'TASK_REASSIGNED',
      entityType: 'task',
      entityId: taskId,
      details: { from: prevCode, to: newEmp.emp_code, reason }
    });
    broadcastSyncEvent('tasks_updated', { taskId });

    const updated = await get('SELECT * FROM tasks WHERE id = ?', [taskId]);
    res.json({ task: hydrateTask(updated) });
  } catch (err) {
    console.error('[Reassign Task Error]', err);
    res.status(500).json({ error: 'Failed to reassign task.' });
  }
});

/**
 * Shared helper that validates deliverable content, persists task submission + document mirror,
 * executes AI verification, updates task & employee scores, and emits notifications/audits.
 */
async function processTaskSubmission({ req, task, empRow, body, lateUploadWarning = null }) {
  const taskId = Number(task.id);
  const deliverableSummary = String(body.deliverable_summary || '').trim();
  const submissionNotes = String(body.submission_notes || '').trim();
  const fileName = String(body.file_name || '').trim();
  const fileMime = String(body.file_mime || 'application/octet-stream').trim();
  const fileContentBase64 = body.file_content_base64 ? String(body.file_content_base64) : '';
  const declaredAiPct = Math.max(0, Math.min(100, Number(body.declared_ai_pct ?? 0)));
  const aiToolsUsed = String(body.ai_tools_used || '').trim();
  const workProcessLog = String(body.work_process_log || '').trim();
  const gitCommitRefs = String(body.git_commit_refs || '').trim();
  const editHistorySummary = String(body.edit_history_summary || '').trim();
  const githubPrUrl = String(body.github_pr_url || '').trim();
  const timeSpentMinutes = Math.max(0, Number(body.time_spent_minutes ?? task.time_spent_minutes ?? 30));

  if (!deliverableSummary && !fileName && !githubPrUrl) {
    return { errorStatus: 400, error: 'Provide a deliverable summary, file upload, or GitHub PR link.' };
  }
  if (fileContentBase64 && decodeBase64Size(fileContentBase64) > MAX_UPLOAD_BYTES) {
    return { errorStatus: 400, error: 'Deliverable file exceeds maximum size of 2.5 MB.' };
  }

  const hashSource = fileContentBase64 || `${deliverableSummary}|${submissionNotes}|${gitCommitRefs}`;
  const fileHash = sha256Hex(hashSource);
  const fileSizeBytes = fileContentBase64 ? decodeBase64Size(fileContentBase64) : Buffer.byteLength(deliverableSummary, 'utf8');
  const fileTextPreview = extractTextPreview(fileName, fileContentBase64);
  const nowIso = new Date().toISOString();

  const [priorSubs, sameHashMatches] = await Promise.all([
    all('SELECT id, version_number, file_hash, submitted_at FROM task_submissions WHERE task_id = ? ORDER BY version_number DESC', [taskId]),
    all('SELECT id, task_id, employee_code FROM task_submissions WHERE file_hash = ? AND file_hash != ?', [fileHash, ''])
  ]);

  if (priorSubs.length && priorSubs[0].file_hash === fileHash && (Date.now() - Date.parse(priorSubs[0].submitted_at || 0)) < 15000) {
    return { errorStatus: 409, error: 'Duplicate submission detected for the same content.' };
  }

  const versionNumber = priorSubs.length ? Number(priorSubs[0].version_number) + 1 : 1;

  const subIns = await insert(
    `INSERT INTO task_submissions (
      task_id, employee_code, version_number, submission_notes, deliverable_summary,
      file_name, file_mime, file_size_bytes, file_hash, file_content_base64, file_text_preview,
      declared_ai_pct, ai_tools_used, work_process_log, git_commit_refs, edit_history_summary,
      github_pr_url, time_spent_minutes, submitted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      taskId, task.assigned_to_code, versionNumber, submissionNotes, deliverableSummary,
      fileName, fileMime, fileSizeBytes, fileHash, fileContentBase64 || null, fileTextPreview,
      declaredAiPct, aiToolsUsed, workProcessLog, gitCommitRefs, editHistorySummary,
      githubPrUrl, timeSpentMinutes, nowIso
    ]
  );
  const submissionId = subIns.id;

  if (fileName && fileContentBase64) {
    await insert(
      `INSERT INTO company_documents (
        title, category, department, project_id, task_id, employee_code, uploaded_by,
        access_level, file_name, file_mime, file_size_bytes, file_content_base64
      ) VALUES (?, 'deliverable', ?, ?, ?, ?, ?, 'team', ?, ?, ?, ?)`,
      [
        `${task.title} (v${versionNumber})`,
        task.department,
        task.project_id || null,
        taskId,
        task.assigned_to_code,
        req.user.username,
        fileName,
        fileMime,
        fileSizeBytes,
        fileContentBase64
      ]
    );
  }

  const evaluation = evaluateTaskSubmission({
    task,
    submission: {
      file_name: fileName,
      file_size_bytes: fileSizeBytes,
      file_hash: fileHash,
      file_text_preview: fileTextPreview,
      deliverable_summary: deliverableSummary,
      submission_notes: submissionNotes,
      declared_ai_pct: declaredAiPct,
      ai_tools_used: aiToolsUsed,
      work_process_log: workProcessLog,
      git_commit_refs: gitCommitRefs,
      edit_history_summary: editHistorySummary,
      github_pr_url: githubPrUrl,
      submitted_at: nowIso
    },
    sameHashMatches,
    priorSubmissions: priorSubs
  });

  const aiAutoApproved = Boolean(evaluation.policy_compliant && !evaluation.ai_flag_triggered && evaluation.total_score >= 70);
  const aiNeedsRevision = Boolean(!evaluation.ai_flag_triggered && evaluation.total_score < 70);
  const managerDecision = evaluation.ai_flag_triggered
    ? 'pending'
    : (aiAutoApproved ? 'ai_auto_approved' : 'ai_needs_revision');
  const managerFeedback = evaluation.ai_flag_triggered
    ? ''
    : (aiAutoApproved
      ? `Auto-verified & approved by TEJASKP AI (${evaluation.total_score}/100, Human: ${evaluation.human_contribution_pct}%).`
      : `AI flagged score below 70 (${evaluation.total_score}/100): ${(evaluation.missing_requirements || []).join('; ') || 'Review criteria & resubmit.'}`);
  const reviewedBy = evaluation.ai_flag_triggered ? null : 'TEJASKP-AI-Verifier';
  const reviewedAt = evaluation.ai_flag_triggered ? null : nowIso;

  const verifIns = await insert(
    `INSERT INTO ai_verifications (
      task_id, submission_id, employee_code, status, total_score, completion_score,
      accuracy_score, quality_score, originality_score, instruction_score, timeliness_score,
      declared_ai_pct, estimated_ai_signal_pct, human_contribution_pct, policy_compliant,
      ai_flag_triggered, confidence_note, evidence_checked_json, completed_requirements_json,
      missing_requirements_json, mistakes_found_json, suggestions_json,
      manager_decision, manager_feedback, reviewed_by, reviewed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      taskId, submissionId, task.assigned_to_code, evaluation.status, evaluation.total_score,
      evaluation.completion_score, evaluation.accuracy_score, evaluation.quality_score,
      evaluation.originality_score, evaluation.instruction_score, evaluation.timeliness_score,
      evaluation.declared_ai_pct, evaluation.estimated_ai_signal_pct, evaluation.human_contribution_pct,
      evaluation.policy_compliant, evaluation.ai_flag_triggered, evaluation.confidence_note,
      JSON.stringify(evaluation.evidence_checked), JSON.stringify(evaluation.completed_requirements),
      JSON.stringify(evaluation.missing_requirements), JSON.stringify(evaluation.mistakes_found),
      JSON.stringify(evaluation.suggestions),
      managerDecision, managerFeedback, reviewedBy, reviewedAt
    ]
  );

  const newTaskStatus = evaluation.ai_flag_triggered
    ? 'flagged'
    : (aiAutoApproved ? 'approved' : (aiNeedsRevision ? 'needs_revision' : 'under_review'));
  const isDelayed = evaluation.is_delayed ? 1 : Number(task.is_delayed || 0);
  await run(
    `UPDATE tasks
     SET status = ?, progress_pct = 100, time_spent_minutes = ?, actual_completed_at = ?,
         is_delayed = ?, latest_score = ?, latest_ai_status = ?, updated_at = ?
     WHERE id = ?`,
    [newTaskStatus, timeSpentMinutes, nowIso, isDelayed, evaluation.total_score, evaluation.status, nowIso, taskId]
  );

  await recalculateEmployeeScores(task.assigned_to_code);

  if (evaluation.ai_flag_triggered) {
    await createNotification({
      employeeCode: task.assigned_to_code,
      type: 'ai_usage_warning',
      title: `AI Policy Review Flagged: ${task.title}`,
      message: `Submission v${versionNumber} scored ${evaluation.total_score}/100 and was flagged for >30% AI signal or missing process trail (Human: ${evaluation.human_contribution_pct}%). Please attach version/commit evidence or await Manager review.`,
      severity: 'warning'
    });
  } else if (aiAutoApproved) {
    await createNotification({
      employeeCode: task.assigned_to_code,
      type: 'submission_verified',
      title: `AI Auto-Approved: ${task.title}`,
      message: `Submission v${versionNumber} passed all AI checks (${evaluation.total_score}/100, Human: ${evaluation.human_contribution_pct}%) and was automatically approved.`,
      severity: 'success'
    });
  } else {
    await createNotification({
      employeeCode: task.assigned_to_code,
      type: 'submission_verified',
      title: `AI Checked (${evaluation.total_score}/100) — Revision Suggested: ${task.title}`,
      message: managerFeedback,
      severity: 'warning'
    });
  }

  await createNotification({
    targetRole: 'manager',
    employeeCode: task.assigned_to_code,
    type: evaluation.ai_flag_triggered ? 'ai_usage_flagged' : 'task_awaiting_review',
    title: evaluation.ai_flag_triggered
      ? `AI Policy Flag (>30% AI): ${task.assigned_to_name}`
      : `AI ${aiAutoApproved ? 'Auto-Approved' : 'Checked'}: ${task.assigned_to_name}`,
    message: `${task.assigned_to_name} submitted "${task.title}" v${versionNumber} • Score ${evaluation.total_score}/100 • AI Signal ${evaluation.estimated_ai_signal_pct}%.`,
    severity: evaluation.ai_flag_triggered ? 'danger' : 'info'
  });

  await logAudit({
    req,
    action: 'TASK_SUBMITTED_AND_VERIFIED',
    entityType: 'task',
    entityId: taskId,
    details: {
      versionNumber,
      score: evaluation.total_score,
      aiStatus: evaluation.status,
      declaredAiPct,
      flagged: Boolean(evaluation.ai_flag_triggered)
    }
  });
  broadcastSyncEvent('tasks_updated', { taskId });

  const [updatedTask, verification] = await Promise.all([
    get('SELECT * FROM tasks WHERE id = ?', [taskId]),
    get('SELECT * FROM ai_verifications WHERE id = ?', [verifIns.id])
  ]);

  return {
    status: 201,
    payload: {
      task: hydrateTask(updatedTask, Number(empRow?.late_task_strikes || 0) + (lateUploadWarning ? 1 : 0)),
      submission_id: submissionId,
      verification: hydrateVerification(verification),
      late_upload_warning: lateUploadWarning
    }
  };
}

// Allows employees to log and upload completed daily/ad-hoc work directly from their Dashboard
router.post('/self-work', authenticate, async (req, res) => {
  try {
    const empCode = isEmployeeRole(req.user.role)
      ? String(req.user.employee_code || '').trim()
      : String(req.body.employee_code || req.user.employee_code || '').trim();
    if (!empCode) {
      return res.status(400).json({ error: 'Employee account code is required to log self work.' });
    }
    const empRow = await get('SELECT * FROM employees WHERE emp_code = ?', [empCode]);
    if (!empRow) {
      return res.status(404).json({ error: 'Employee profile not found.' });
    }

    const title = String(req.body.title || '').trim();
    if (!title) {
      return res.status(400).json({ error: 'Work title is required.' });
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const startedAt = req.body.started_at ? String(req.body.started_at).trim() : nowIso;
    const deliverableSummary = String(req.body.deliverable_summary || '').trim();
    const timeSpentMinutes = Math.max(5, Number(req.body.time_spent_minutes || 60));
    const expectedHours = Math.max(0.5, Number((timeSpentMinutes / 60).toFixed(2)));
    const taskCode = `SELF-${Date.now().toString().slice(-6)}`;
    const remoteFlag = Number(empRow.is_remote) === 1 || empRow.work_mode === 'online' ? 1 : 0;

    const ins = await insert(
      `INSERT INTO tasks (
        task_code, project_id, department, required_skill, title, description, instructions,
        expected_output, evaluation_criteria_json, reference_file_name, reference_file_data,
        priority, assigned_to_code, assigned_to_name, assigned_by, assigned_at, expected_hours,
        deadline_at, upload_window_hours, upload_expires_at, is_upload_locked, progress_pct,
        time_spent_minutes, is_remote_task, github_repo_url, milestone_name, status, latest_ai_status,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', NULL, 'medium', ?, ?, ?, ?, ?, ?, 24, ?, 0, 100, ?, ?, ?, 'Employee Self-Log', 'in_progress', 'not_submitted', ?, ?)`,
      [
        taskCode,
        req.body.project_id ? Number(req.body.project_id) : null,
        String(req.body.department || empRow.department || 'General').trim(),
        String(req.body.required_skill || empRow.primary_skill || empRow.department || 'General').trim(),
        title,
        deliverableSummary || `Self-logged employee work: ${title}`,
        'Employee self-logged daily work deliverable',
        deliverableSummary || 'Completed deliverable uploaded from Employee Dashboard',
        JSON.stringify(['Work completeness', 'Original contribution', 'Deliverable uploaded']),
        empRow.emp_code,
        empRow.name,
        req.user.username,
        startedAt,
        expectedHours,
        nowIso,
        new Date(now.getTime() + 24 * 3600000).toISOString(),
        timeSpentMinutes,
        remoteFlag,
        String(req.body.github_pr_url || '').trim(),
        nowIso,
        nowIso
      ]
    );

    const createdTask = await get('SELECT * FROM tasks WHERE id = ?', [ins.id]);
    const result = await processTaskSubmission({
      req,
      task: createdTask,
      empRow,
      body: req.body,
      lateUploadWarning: null
    });
    if (result.errorStatus) {
      await run('DELETE FROM tasks WHERE id = ?', [ins.id]);
      return res.status(result.errorStatus).json({ error: result.error });
    }
    return res.status(result.status).json(result.payload);
  } catch (err) {
    console.error('[Self Work Upload Error]', err);
    res.status(500).json({ error: 'Failed to log and upload self work.' });
  }
});

router.post('/:id/submit', authenticate, async (req, res) => {
  try {
    const taskId = Number(req.params.id);
    const task = await get('SELECT * FROM tasks WHERE id = ?', [taskId]);
    if (!task) return res.status(404).json({ error: 'Task not found.' });

    if (isEmployeeRole(req.user.role) && task.assigned_to_code !== req.user.employee_code) {
      return res.status(403).json({ error: 'You can only submit your own assigned tasks.' });
    }
    if (task.status === 'approved') {
      return res.status(409).json({ error: 'This task is already approved. Duplicate submissions are blocked.' });
    }

    // 24h / 42h Upload Lock & 3-Strike Late Submission Policy (2 allowed late chances -> 3rd late attempt locks upload + mail alert)
    const empRow = await get('SELECT emp_code, name, email, late_task_strikes FROM employees WHERE emp_code = ?', [task.assigned_to_code]);
    const nowMs = Date.now();
    const expMs = Date.parse(task.upload_expires_at || '');
    const unlockedMs = Date.parse(task.unlocked_at || '');
    const unlockedAfterExp = Number.isFinite(unlockedMs) && (!Number.isFinite(expMs) || unlockedMs >= expMs);
    const windowExpired = Number.isFinite(expMs) && nowMs > expMs && !unlockedAfterExp;
    const isTaskLocked = Boolean(Number(task.is_upload_locked)) && !unlockedAfterExp;
    const enforcePolicy = isEmployeeRole(req.user.role);
    let lateUploadWarning = null;

    if (enforcePolicy && (isTaskLocked || windowExpired)) {
      const currentStrikes = Number(empRow?.late_task_strikes || 0);
      const nextStrike = currentStrikes + 1;
      const windowHours = Number(task.upload_window_hours || 24);
      const nowIsoCheck = new Date().toISOString();

      await run('UPDATE employees SET late_task_strikes = ? WHERE emp_code = ?', [nextStrike, task.assigned_to_code]);

      if (isTaskLocked || currentStrikes >= 2) {
        const lockMsg = `Task upload LOCKED: "${task.title}" exceeded the ${windowHours}h upload window and your 2 late chances are exhausted (3rd late attempt). Mail & Admin alert sent.`;
        await run(
          'UPDATE tasks SET is_upload_locked = 1, upload_locked_reason = ?, updated_at = ? WHERE id = ?',
          [`Blocked on Strike #${nextStrike} after ${windowHours}h deadline`, nowIsoCheck, taskId]
        );
        await createNotification({
          employeeCode: task.assigned_to_code,
          type: 'task_upload_locked',
          title: `Upload LOCKED (${windowHours}h Limit): ${task.title}`,
          message: lockMsg,
          severity: 'danger',
          sendEmail: true,
          recipientEmail: empRow?.email || '',
          emailSubject: `TEJASKP AI: Task Upload Locked (${task.task_code})`,
          emailText: lockMsg
        });
        await createNotification({
          targetRole: 'admin',
          employeeCode: task.assigned_to_code,
          type: 'task_late_upload_blocked',
          title: `Late Task Upload BLOCKED (3rd Strike): ${task.assigned_to_name}`,
          message: `${task.assigned_to_name} (${task.assigned_to_code}) attempted to upload "${task.title}" late after ${windowHours}h (Strike #${nextStrike}). Upload has been locked.`,
          severity: 'danger',
          sendEmail: true,
          emailSubject: `Alert: ${task.assigned_to_name} tried late upload (Strike #${nextStrike})`,
          emailText: `${task.assigned_to_name} (${task.assigned_to_code}) attempted a 3rd late upload on task ${task.task_code} after ${windowHours}h and was blocked.`
        });
        await logAudit({
          req,
          action: 'TASK_UPLOAD_LOCKED_3RD_LATE',
          entityType: 'task',
          entityId: taskId,
          details: { employee_code: task.assigned_to_code, strike: nextStrike, windowHours }
        });
        broadcastSyncEvent('tasks_updated', { taskId });
        return res.status(403).json({
          error: lockMsg,
          code: 'TASK_UPLOAD_LOCKED',
          strike: nextStrike,
          max_chances: 2,
          email_notified: true
        });
      }

      // Chances 1 & 2 allowed with explicit warning + Admin email/alert
      const chancesLeft = Math.max(0, 2 - nextStrike);
      const warnMsg = nextStrike === 1
        ? `Late Upload Warning (Chance 1 of 2 used): Uploaded after ${windowHours}h window. Only 1 late chance left — 3rd late attempt will lock uploads.`
        : `FINAL Late Upload Warning (Chance 2 of 2 used): Uploaded after ${windowHours}h window. Next late attempt (3rd time) will lock your upload!`;

      lateUploadWarning = {
        strike: nextStrike,
        max_chances: 2,
        chances_remaining: chancesLeft,
        message: warnMsg,
        email_notified: true
      };

      await createNotification({
        employeeCode: task.assigned_to_code,
        type: 'task_late_upload_warning',
        title: `Late Task Upload Warning (${nextStrike}/2): ${task.title}`,
        message: warnMsg,
        severity: 'warning',
        sendEmail: true,
        recipientEmail: empRow?.email || '',
        emailSubject: `TEJASKP AI Late Upload Warning (${nextStrike}/2) - ${task.task_code}`,
        emailText: warnMsg
      });
      await createNotification({
        targetRole: 'admin',
        employeeCode: task.assigned_to_code,
        type: 'task_late_upload_attempt',
        title: `Late Upload Alert (${nextStrike}/2): ${task.assigned_to_name}`,
        message: `${task.assigned_to_name} (${task.assigned_to_code}) is trying late submission on "${task.title}" after ${windowHours}h (${chancesLeft} late chance remaining).`,
        severity: 'warning',
        sendEmail: true,
        emailSubject: `Alert: ${task.assigned_to_name} submitted task late (${nextStrike}/2)`,
        emailText: `${task.assigned_to_name} (${task.assigned_to_code}) submitted "${task.title}" after the ${windowHours}h limit (Strike ${nextStrike}/2).`
      });
    }

    const result = await processTaskSubmission({ req, task, empRow, body: req.body, lateUploadWarning });
    if (result.errorStatus) {
      return res.status(result.errorStatus).json({ error: result.error });
    }
    return res.status(result.status).json(result.payload);
  } catch (err) {
    console.error('[Submit Task Error]', err);
    res.status(500).json({ error: 'Failed to submit task deliverable.' });
  }
});

router.patch('/:id/review', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (req, res) => {
  try {
    const taskId = Number(req.params.id);
    const decision = String(req.body.decision || '').trim();
    const feedback = String(req.body.feedback || '').trim();
    const overrideReason = String(req.body.override_reason || '').trim();
    const overrideScore = req.body.override_score !== undefined && req.body.override_score !== '' && req.body.override_score !== null
      ? Math.max(0, Math.min(100, Number(req.body.override_score)))
      : null;

    if (!['approved', 'rejected', 'needs_revision', 'override_approved'].includes(decision)) {
      return res.status(400).json({ error: 'Invalid review decision.' });
    }

    const task = await get('SELECT * FROM tasks WHERE id = ?', [taskId]);
    if (!task) return res.status(404).json({ error: 'Task not found.' });

    const latestVerif = await get('SELECT * FROM ai_verifications WHERE task_id = ? ORDER BY id DESC LIMIT 1', [taskId]);
    if ((decision === 'override_approved' || (latestVerif && Number(latestVerif.ai_flag_triggered) === 1 && decision === 'approved')) && !overrideReason && !feedback) {
      return res.status(400).json({ error: 'Provide a review reason when overriding an AI decision.' });
    }

    const finalTaskStatus = decision === 'override_approved' ? 'approved' : decision;
    const finalScore = overrideScore !== null ? overrideScore : (latestVerif ? Number(latestVerif.total_score) : task.latest_score);
    const nowIso = new Date().toISOString();

    if (latestVerif) {
      await run(
        `UPDATE ai_verifications
         SET manager_decision = ?, manager_feedback = ?, override_reason = ?, reviewed_by = ?, reviewed_at = ?,
             total_score = COALESCE(?, total_score)
         WHERE id = ?`,
        [decision, feedback, overrideReason, req.user.username, nowIso, overrideScore, latestVerif.id]
      );
    }

    await run(
      'UPDATE tasks SET status = ?, latest_score = COALESCE(?, latest_score), updated_at = ? WHERE id = ?',
      [finalTaskStatus, finalScore, nowIso, taskId]
    );

    await recalculateEmployeeScores(task.assigned_to_code);

    await createNotification({
      employeeCode: task.assigned_to_code,
      type: `task_${finalTaskStatus}`,
      title: `Task ${finalTaskStatus.replace('_', ' ').toUpperCase()}: ${task.title}`,
      message: `Reviewed by ${req.user.name || req.user.username}.${feedback ? ` Feedback: ${feedback}` : ''}${overrideReason ? ` Override Note: ${overrideReason}` : ''}`,
      severity: finalTaskStatus === 'approved' ? 'success' : 'warning'
    });

    if (finalScore !== null && finalScore < 65) {
      await createNotification({
        targetRole: 'manager',
        employeeCode: task.assigned_to_code,
        type: 'low_task_performance',
        title: `Low Task Performance Alert: ${task.assigned_to_name}`,
        message: `${task.assigned_to_name} scored ${finalScore}/100 on "${task.title}". Consider AI learning recommendations.`,
        severity: 'warning'
      });
    }

    await logAudit({
      req,
      action: decision === 'override_approved' ? 'AI_DECISION_OVERRIDDEN' : 'TASK_REVIEWED',
      entityType: 'task',
      entityId: taskId,
      details: { decision, finalTaskStatus, finalScore, feedback, overrideReason }
    });
    broadcastSyncEvent('tasks_updated', { taskId });

    const [updatedTask, updatedVerif] = await Promise.all([
      get('SELECT * FROM tasks WHERE id = ?', [taskId]),
      latestVerif ? get('SELECT * FROM ai_verifications WHERE id = ?', [latestVerif.id]) : null
    ]);

    res.json({
      task: hydrateTask(updatedTask),
      verification: hydrateVerification(updatedVerif)
    });
  } catch (err) {
    console.error('[Review Task Error]', err);
    res.status(500).json({ error: 'Failed to submit review decision.' });
  }
});

router.patch('/:id/unlock', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (req, res) => {
  try {
    const taskId = Number(req.params.id);
    const extendHours = Math.max(1, Math.min(168, Number(req.body.extend_hours || 24)));
    const resetStrikes = Boolean(req.body.reset_strikes);
    const task = await get('SELECT * FROM tasks WHERE id = ?', [taskId]);
    if (!task) return res.status(404).json({ error: 'Task not found.' });

    const now = new Date();
    const nowIso = now.toISOString();
    const newExpiresAt = new Date(now.getTime() + extendHours * 3600000).toISOString();

    await run(
      `UPDATE tasks
       SET is_upload_locked = 0, upload_locked_reason = '', upload_expires_at = ?,
           unlocked_by = ?, unlocked_at = ?, updated_at = ?
       WHERE id = ?`,
      [newExpiresAt, req.user.username, nowIso, nowIso, taskId]
    );

    if (resetStrikes) {
      await run('UPDATE employees SET late_task_strikes = 0 WHERE emp_code = ?', [task.assigned_to_code]);
    }

    const empRow = await get('SELECT email, late_task_strikes FROM employees WHERE emp_code = ?', [task.assigned_to_code]);
    await createNotification({
      employeeCode: task.assigned_to_code,
      type: 'task_upload_unlocked',
      title: `Task Upload Unlocked: ${task.title}`,
      message: `${req.user.username} unlocked uploads for "${task.title}" (+${extendHours}h window).${resetStrikes ? ' Late strike counter reset.' : ''}`,
      severity: 'info',
      sendEmail: true,
      recipientEmail: empRow?.email || ''
    });

    await logAudit({
      req,
      action: 'TASK_UPLOAD_UNLOCKED',
      entityType: 'task',
      entityId: taskId,
      details: { extendHours, resetStrikes }
    });
    broadcastSyncEvent('tasks_updated', { taskId });

    const updated = await get('SELECT * FROM tasks WHERE id = ?', [taskId]);
    res.json({ task: hydrateTask(updated, Number(empRow?.late_task_strikes || 0)) });
  } catch (err) {
    console.error('[Unlock Task Error]', err);
    res.status(500).json({ error: 'Failed to unlock task upload.' });
  }
});

module.exports = router;
