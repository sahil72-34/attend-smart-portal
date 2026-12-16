const express = require('express');
const { get, all, run, insert } = require('../db');
const { authenticate, requireRole, isEmployeeRole } = require('../middleware/auth');
const { createNotification, broadcastSyncEvent } = require('../services/notifier');
const { logAudit } = require('../services/audit');

const router = express.Router();

function safeJsonArray(raw, fallback = []) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

router.get('/', authenticate, async (req, res) => {
  try {
    const [projects, tasks] = await Promise.all([
      all('SELECT * FROM projects ORDER BY id DESC'),
      all('SELECT id, project_id, status, latest_score, is_delayed FROM tasks')
    ]);

    const taskStatsByProject = new Map();
    for (const t of tasks) {
      if (!t.project_id) continue;
      if (!taskStatsByProject.has(t.project_id)) {
        taskStatsByProject.set(t.project_id, { total: 0, approved: 0, pending: 0, delayed: 0, scores: [] });
      }
      const st = taskStatsByProject.get(t.project_id);
      st.total += 1;
      if (t.status === 'approved') st.approved += 1;
      else st.pending += 1;
      if (Number(t.is_delayed) === 1) st.delayed += 1;
      if (t.latest_score !== null && t.latest_score !== undefined) st.scores.push(Number(t.latest_score));
    }

    const empCode = req.user.employee_code || '';
    const isEmp = isEmployeeRole(req.user.role);

    const hydrated = projects
      .map((p) => {
        const members = safeJsonArray(p.member_codes_json);
        const milestones = safeJsonArray(p.milestones_json);
        const st = taskStatsByProject.get(p.id) || { total: 0, approved: 0, pending: 0, delayed: 0, scores: [] };
        const progressPct = st.total ? Math.round((st.approved / st.total) * 100) : 0;
        const avgScore = st.scores.length ? Math.round(st.scores.reduce((a, b) => a + b, 0) / st.scores.length) : null;
        return {
          ...p,
          member_codes: members,
          milestones,
          task_stats: { ...st, progress_pct: progressPct, avg_score: avgScore }
        };
      })
      .filter((p) => !isEmp || (empCode && p.member_codes.includes(empCode)));

    res.json({ projects: hydrated });
  } catch (err) {
    console.error('[List Projects Error]', err);
    res.status(500).json({ error: 'Failed to fetch projects.' });
  }
});

router.post('/', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const department = String(req.body.department || 'General').trim();
    const description = String(req.body.description || '').trim();
    const startDate = String(req.body.start_date || new Date().toISOString().slice(0, 10)).trim();
    const targetDate = req.body.target_date ? String(req.body.target_date).trim() : null;
    const memberCodes = Array.isArray(req.body.member_codes)
      ? req.body.member_codes.map((c) => String(c).trim()).filter(Boolean)
      : String(req.body.member_codes || '').split(',').map((s) => s.trim()).filter(Boolean);
    const milestonesRaw = Array.isArray(req.body.milestones)
      ? req.body.milestones
      : String(req.body.milestones || '').split('\n').map((s) => s.trim()).filter(Boolean);
    const milestones = milestonesRaw.map((m, idx) =>
      typeof m === 'string'
        ? { id: idx + 1, title: m, completed: false }
        : { id: m.id || idx + 1, title: String(m.title || '').trim(), completed: Boolean(m.completed) }
    ).filter((m) => m.title);

    if (!name) {
      return res.status(400).json({ error: 'Project name is required.' });
    }

    const code = String(req.body.code || `PRJ-${Date.now().toString().slice(-6)}`).trim().toUpperCase();
    const exists = await get('SELECT id FROM projects WHERE UPPER(code) = UPPER(?)', [code]);
    if (exists) {
      return res.status(409).json({ error: `Project code ${code} already exists.` });
    }

    const nowIso = new Date().toISOString();
    const ins = await insert(
      `INSERT INTO projects (
        name, code, department, description, status, start_date, target_date,
        milestones_json, member_codes_json, created_by, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
      [
        name,
        code,
        department,
        description,
        startDate,
        targetDate,
        JSON.stringify(milestones),
        JSON.stringify(memberCodes),
        req.user.username,
        nowIso,
        nowIso
      ]
    );

    for (const empCode of memberCodes) {
      await createNotification({
        employeeCode: empCode,
        type: 'project_assigned',
        title: `Added to Project: ${name}`,
        message: `You were assigned to project "${name}" (${department}) with ${milestones.length} milestone(s).`,
        severity: 'info'
      });
    }

    await logAudit({
      req,
      action: 'PROJECT_CREATED',
      entityType: 'project',
      entityId: ins.id,
      details: `Created project ${name} (${code}) with ${memberCodes.length} members`
    });

    const project = await get('SELECT * FROM projects WHERE id = ?', [ins.id]);
    broadcastSyncEvent('projects', { action: 'created', id: ins.id });
    res.status(201).json({
      project: {
        ...project,
        member_codes: memberCodes,
        milestones
      }
    });
  } catch (err) {
    console.error('[Create Project Error]', err);
    res.status(500).json({ error: 'Failed to create project.' });
  }
});

router.patch('/:id', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existing = await get('SELECT * FROM projects WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Project not found.' });

    const status = ['active', 'completed', 'on_hold'].includes(req.body.status) ? req.body.status : existing.status;
    const milestones = req.body.milestones !== undefined ? req.body.milestones : safeJsonArray(existing.milestones_json);
    const memberCodes = req.body.member_codes !== undefined ? req.body.member_codes : safeJsonArray(existing.member_codes_json);
    const nowIso = new Date().toISOString();

    await run(
      `UPDATE projects SET status = ?, milestones_json = ?, member_codes_json = ?, updated_at = ? WHERE id = ?`,
      [status, JSON.stringify(milestones), JSON.stringify(memberCodes), nowIso, id]
    );

    await logAudit({
      req,
      action: 'PROJECT_UPDATED',
      entityType: 'project',
      entityId: id,
      details: `Updated project ${existing.name} (status=${status})`
    });

    const updated = await get('SELECT * FROM projects WHERE id = ?', [id]);
    broadcastSyncEvent('projects', { action: 'updated', id });
    res.json({
      project: {
        ...updated,
        member_codes: memberCodes,
        milestones
      }
    });
  } catch (err) {
    console.error('[Update Project Error]', err);
    res.status(500).json({ error: 'Failed to update project.' });
  }
});

module.exports = router;
