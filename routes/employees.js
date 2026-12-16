const express = require('express');
const bcrypt = require('bcryptjs');
const { get, all, run, insert } = require('../db');
const { authenticate, requireRole, isEmployeeRole } = require('../middleware/auth');
const { logAudit } = require('../services/audit');
const { makeEmployeeSlug } = require('../db/seed');

const router = express.Router();

function parseSkillsInput(rawSkills, fallbackDept = '') {
  if (Array.isArray(rawSkills)) {
    return rawSkills.map((s) => String(s).trim()).filter(Boolean);
  }
  if (typeof rawSkills === 'string' && rawSkills.trim()) {
    try {
      const parsed = JSON.parse(rawSkills);
      if (Array.isArray(parsed)) return parsed.map((s) => String(s).trim()).filter(Boolean);
    } catch {}
    return rawSkills.split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
  }
  return fallbackDept && fallbackDept !== 'General' ? [fallbackDept] : [];
}

function hydrateEmployeeRow(emp) {
  if (!emp) return emp;
  const skills = parseSkillsInput(emp.skills_json, emp.department);
  return {
    ...emp,
    skills,
    experience_years: Number(emp.experience_years ?? 1),
    primary_skill: emp.primary_skill || skills[0] || emp.department || 'General',
    is_remote: Boolean(Number(emp.is_remote ?? (emp.work_mode === 'online' ? 1 : 0))),
    performance_score: Number(emp.performance_score ?? 100),
    ai_trust_score: Number(emp.ai_trust_score ?? 100)
  };
}

router.get('/', authenticate, async (req, res) => {
  try {
    if (isEmployeeRole(req.user.role)) {
      if (!req.user.employee_code) return res.json({ employees: [] });
      const emp = await get('SELECT * FROM employees WHERE emp_code = ?', [req.user.employee_code]);
      return res.json({ employees: emp ? [hydrateEmployeeRow(emp)] : [] });
    }

    const q = String(req.query.q || '').trim().toLowerCase();
    const includeInactive = req.query.include_inactive === '1';
    let rows = (await all(
      includeInactive
        ? 'SELECT * FROM employees ORDER BY emp_code ASC'
        : 'SELECT * FROM employees WHERE is_active = 1 ORDER BY emp_code ASC'
    )).map(hydrateEmployeeRow);

    if (q) {
      rows = rows.filter(
        (e) =>
          e.emp_code.toLowerCase().includes(q) ||
          e.name.toLowerCase().includes(q) ||
          e.department.toLowerCase().includes(q) ||
          (e.designation || '').toLowerCase().includes(q) ||
          (e.skills || []).some((sk) => sk.toLowerCase().includes(q))
      );
    }
    const isAdminOnly = ['admin', 'super_admin'].includes(req.user.role);
    if (!isAdminOnly) {
      rows = rows.map((e) => ({ ...e, home_lat: null, home_lng: null }));
    }
    res.json({ employees: rows });
  } catch (err) {
    console.error('[List Employees Error]', err);
    res.status(500).json({ error: 'Failed to fetch employees.' });
  }
});

router.post('/', authenticate, requireRole('admin', 'super_admin', 'hr', 'manager'), async (req, res) => {
  try {
    const empCode = String(req.body.emp_code || req.body.id || '').trim();
    const name = String(req.body.name || '').trim();
    const department = String(req.body.department || req.body.dept || '').trim();
    const designation = String(req.body.designation || 'Staff').trim();
    const phone = String(req.body.phone || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const workMode = ['office', 'online', 'both'].includes(req.body.work_mode) ? req.body.work_mode : 'both';
    const skills = parseSkillsInput(req.body.skills ?? req.body.skills_json, department);
    const primarySkill = String(req.body.primary_skill || skills[0] || department || 'General').trim();
    const experienceYears = Math.max(0, Math.min(50, Number(req.body.experience_years ?? 1) || 0));
    const isRemote = Boolean(req.body.is_remote) || workMode === 'online' || req.body.login_role === 'remote_employee';
    const createLogin = Boolean(req.body.create_login);
    const nameSlug = makeEmployeeSlug(name, empCode);
    const loginPassword = String(req.body.password || `${nameSlug}@1234`);
    const loginRole = req.body.login_role === 'remote_employee' || (isRemote && workMode === 'online')
      ? 'remote_employee'
      : 'employee';

    if (!empCode || !name || !department) {
      return res.status(400).json({ error: 'Employee ID, Name, and Department are required.' });
    }

    const existing = await get('SELECT id FROM employees WHERE LOWER(emp_code) = LOWER(?)', [empCode]);
    if (existing) {
      return res.status(409).json({ error: `Employee ID ${empCode} already exists.` });
    }

    await insert(
      `INSERT INTO employees (
        emp_code, name, department, designation, phone, email, work_mode,
        skills_json, experience_years, primary_skill, is_remote
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        empCode, name, department, designation, phone, email, workMode,
        JSON.stringify(skills), experienceYears, primarySkill, isRemote ? 1 : 0
      ]
    );

    let loginInfo = null;
    if (createLogin) {
      let username = nameSlug;
      const conflictUsername = await get('SELECT id FROM users WHERE LOWER(username) = LOWER(?)', [username]);
      if (conflictUsername) {
        username = `${nameSlug}${empCode}`.replace(/[^a-z0-9]/g, '');
      }
      const userEmail = email || `${username}@attendx.local`;
      const existingUser = await get(
        'SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)',
        [username, userEmail]
      );
      if (!existingUser) {
        const hash = await bcrypt.hash(loginPassword, 10);
        await insert(
          `INSERT INTO users (username, email, password_hash, role, full_name, employee_code)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [username, userEmail, hash, loginRole, name, empCode]
        );
        loginInfo = { username, email: userEmail, role: loginRole, default_password: loginPassword };
      }
    }

    await logAudit({
      req,
      action: 'EMPLOYEE_CREATED',
      entityType: 'employee',
      entityId: empCode,
      details: `Added ${name} (${department}, skills: ${skills.join(', ') || 'General'})`
    });

    const employee = hydrateEmployeeRow(await get('SELECT * FROM employees WHERE emp_code = ?', [empCode]));
    res.status(201).json({ employee, loginInfo });
  } catch (err) {
    console.error('[Create Employee Error]', err);
    res.status(500).json({ error: 'Failed to create employee.' });
  }
});

router.put('/:code', authenticate, requireRole('admin', 'super_admin', 'hr', 'manager'), async (req, res) => {
  try {
    const code = String(req.params.code).trim();
    const existing = await get('SELECT * FROM employees WHERE emp_code = ?', [code]);
    if (!existing) return res.status(404).json({ error: 'Employee not found.' });

    const name = req.body.name !== undefined ? String(req.body.name).trim() : existing.name;
    const department = req.body.department !== undefined ? String(req.body.department).trim() : existing.department;
    const designation = req.body.designation !== undefined ? String(req.body.designation).trim() : existing.designation;
    const phone = req.body.phone !== undefined ? String(req.body.phone).trim() : existing.phone;
    const email = req.body.email !== undefined ? String(req.body.email).trim().toLowerCase() : existing.email;
    const workMode = ['office', 'online', 'both'].includes(req.body.work_mode) ? req.body.work_mode : (existing.work_mode || 'both');
    const skills = req.body.skills !== undefined || req.body.skills_json !== undefined
      ? parseSkillsInput(req.body.skills ?? req.body.skills_json, department)
      : parseSkillsInput(existing.skills_json, department);
    const primarySkill = req.body.primary_skill !== undefined
      ? String(req.body.primary_skill).trim()
      : (existing.primary_skill || skills[0] || department);
    const experienceYears = req.body.experience_years !== undefined
      ? Math.max(0, Math.min(50, Number(req.body.experience_years) || 0))
      : Number(existing.experience_years ?? 1);
    const isRemote = req.body.is_remote !== undefined
      ? (req.body.is_remote ? 1 : 0)
      : (existing.is_remote ?? (workMode === 'online' ? 1 : 0));
    const isActive = req.body.is_active !== undefined ? (req.body.is_active ? 1 : 0) : existing.is_active;

    await run(
      `UPDATE employees
       SET name = ?, department = ?, designation = ?, phone = ?, email = ?, work_mode = ?,
           skills_json = ?, primary_skill = ?, experience_years = ?, is_remote = ?, is_active = ?
       WHERE emp_code = ?`,
      [
        name, department, designation, phone, email, workMode,
        JSON.stringify(skills), primarySkill, experienceYears, isRemote, isActive, code
      ]
    );

    await logAudit({
      req,
      action: 'EMPLOYEE_UPDATED',
      entityType: 'employee',
      entityId: code,
      details: `Updated ${name} (${department})`
    });

    const updated = hydrateEmployeeRow(await get('SELECT * FROM employees WHERE emp_code = ?', [code]));
    res.json({ employee: updated });
  } catch (err) {
    console.error('[Update Employee Error]', err);
    res.status(500).json({ error: 'Failed to update employee.' });
  }
});

router.delete('/:code', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const code = String(req.params.code).trim();
    const existing = await get('SELECT * FROM employees WHERE emp_code = ?', [code]);
    if (!existing) return res.status(404).json({ error: 'Employee not found.' });

    // Soft-deactivate to preserve historical attendance, safety & penalty records
    await run('UPDATE employees SET is_active = 0 WHERE emp_code = ?', [code]);
    await run('UPDATE users SET is_active = 0 WHERE employee_code = ?', [code]);

    await logAudit({
      req,
      action: 'EMPLOYEE_DEACTIVATED',
      entityType: 'employee',
      entityId: code,
      details: `Deactivated ${existing.name}`
    });

    res.json({ ok: true, message: `${existing.name} removed from active register.` });
  } catch (err) {
    console.error('[Delete Employee Error]', err);
    res.status(500).json({ error: 'Failed to remove employee.' });
  }
});

/**
 * Safely imports legacy localStorage members & records without deleting or overwriting DB data.
 */
router.post('/migrate-local', authenticate, requireRole('admin', 'super_admin'), async (req, res) => {
  try {
    const members = Array.isArray(req.body.members) ? req.body.members : [];
    const records = req.body.records && typeof req.body.records === 'object' ? req.body.records : {};
    let importedMembers = 0;
    let importedRecords = 0;

    for (const m of members) {
      const code = String(m.id || '').trim();
      const name = String(m.name || '').trim();
      const dept = String(m.dept || 'General').trim();
      if (!code || !name) continue;

      const exists = await get('SELECT id FROM employees WHERE emp_code = ?', [code]);
      if (!exists) {
        await insert(
          'INSERT INTO employees (emp_code, name, department) VALUES (?, ?, ?)',
          [code, name, dept]
        );
        importedMembers += 1;
      }
    }

    for (const [dateStr, dayLog] of Object.entries(records)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || !dayLog || typeof dayLog !== 'object') continue;
      for (const [empCode, st] of Object.entries(dayLog)) {
        if (!['P', 'A', 'L'].includes(st)) continue;
        const emp = await get('SELECT emp_code FROM employees WHERE emp_code = ?', [empCode]);
        if (!emp) continue;
        const exists = await get('SELECT id FROM attendance WHERE employee_code = ? AND date = ?', [empCode, dateStr]);
        if (!exists) {
          await insert(
            `INSERT INTO attendance (employee_code, date, status, marked_by, notes)
             VALUES (?, ?, ?, 'legacy_import', 'Migrated from browser localStorage')`,
            [empCode, dateStr, st]
          );
          importedRecords += 1;
        }
      }
    }

    await logAudit({
      req,
      action: 'LEGACY_DATA_MIGRATED',
      entityType: 'system',
      entityId: 'localStorage',
      details: `Imported ${importedMembers} employees and ${importedRecords} attendance rows`
    });

    res.json({ ok: true, importedMembers, importedRecords });
  } catch (err) {
    console.error('[Legacy Migration Error]', err);
    res.status(500).json({ error: 'Migration failed.' });
  }
});

module.exports = router;
