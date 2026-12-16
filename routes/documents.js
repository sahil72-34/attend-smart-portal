const express = require('express');
const { get, all, run, insert } = require('../db');
const { authenticate, requireRole, isEmployeeRole, isManagerRole } = require('../middleware/auth');
const { logAudit } = require('../services/audit');
const { broadcastSyncEvent } = require('../services/notifier');

const router = express.Router();
const MAX_UPLOAD_BYTES = 2.5 * 1024 * 1024;

function decodeBase64Size(b64) {
  if (!b64 || typeof b64 !== 'string') return 0;
  const clean = b64.includes(',') ? b64.split(',').pop() : b64;
  return Math.floor((clean.length * 3) / 4);
}

router.get('/', authenticate, async (req, res) => {
  try {
    const category = String(req.query.category || '').trim();
    const department = String(req.query.department || '').trim();
    const empCode = String(req.query.employee_code || '').trim();
    const q = String(req.query.q || '').trim().toLowerCase();

    const rows = await all(
      `SELECT d.id, d.title, d.category, d.department, d.project_id, d.task_id, d.employee_code,
              d.uploaded_by, d.access_level, d.file_name, d.file_mime, d.file_size_bytes, d.created_at,
              e.name AS employee_name
       FROM company_documents d
       LEFT JOIN employees e ON e.emp_code = d.employee_code
       ORDER BY d.id DESC LIMIT 300`
    );

    const isEmp = isEmployeeRole(req.user.role);
    const myCode = req.user.employee_code || '__none__';

    const filtered = rows.filter((d) => {
      if (isEmp) {
        if (d.access_level === 'managers_only') return false;
        if (d.access_level === 'private' && d.employee_code !== myCode && d.uploaded_by !== req.user.username) return false;
      }
      if (category && d.category !== category) return false;
      if (department && d.department !== department) return false;
      if (empCode && d.employee_code !== empCode) return false;
      if (q && !(
        d.title.toLowerCase().includes(q) ||
        d.file_name.toLowerCase().includes(q) ||
        (d.employee_name || '').toLowerCase().includes(q) ||
        (d.department || '').toLowerCase().includes(q)
      )) return false;
      return true;
    });

    res.json({ documents: filtered });
  } catch (err) {
    console.error('[List Documents Error]', err);
    res.status(500).json({ error: 'Failed to fetch company documents.' });
  }
});

router.post('/', authenticate, async (req, res) => {
  try {
    const title = String(req.body.title || '').trim();
    const category = ['deliverable', 'reference', 'project_doc', 'project_spec', 'training', 'policy', 'report'].includes(req.body.category)
      ? req.body.category
      : 'project_doc';
    const department = String(req.body.department || 'General').trim();
    const projectId = req.body.project_id ? parseInt(req.body.project_id, 10) : null;
    const taskId = req.body.task_id ? parseInt(req.body.task_id, 10) : null;
    const accessLevel = isManagerRole(req.user.role) && ['public', 'team', 'managers_only', 'private'].includes(req.body.access_level)
      ? req.body.access_level
      : 'team';
    const employeeCode = isEmployeeRole(req.user.role)
      ? (req.user.employee_code || null)
      : (req.body.employee_code ? String(req.body.employee_code).trim() : null);

    const fileName = String(req.body.file_name || '').trim();
    const fileMime = String(req.body.file_mime || 'application/octet-stream').trim();
    const fileContent = String(req.body.file_content_base64 || '');

    if (!title || !fileName || !fileContent) {
      return res.status(400).json({ error: 'Document title, file name, and file content are required.' });
    }
    const sizeBytes = decodeBase64Size(fileContent);
    if (sizeBytes > MAX_UPLOAD_BYTES) {
      return res.status(400).json({ error: 'File exceeds maximum 2.5 MB limit.' });
    }

    const ins = await insert(
      `INSERT INTO company_documents (
        title, category, department, project_id, task_id, employee_code,
        uploaded_by, access_level, file_name, file_mime, file_size_bytes, file_content_base64, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        title, category, department, projectId, taskId, employeeCode,
        req.user.username, accessLevel, fileName, fileMime, sizeBytes, fileContent, new Date().toISOString()
      ]
    );

    await logAudit({
      req,
      action: 'DOCUMENT_UPLOADED',
      entityType: 'company_document',
      entityId: ins.id,
      details: `Uploaded ${title} (${fileName}, ${category}, ${accessLevel})`
    });

    const doc = await get(
      `SELECT id, title, category, department, project_id, task_id, employee_code,
              uploaded_by, access_level, file_name, file_mime, file_size_bytes, created_at
       FROM company_documents WHERE id = ?`,
      [ins.id]
    );
    broadcastSyncEvent('documents', { action: 'uploaded', id: ins.id });
    res.status(201).json({ document: doc });
  } catch (err) {
    console.error('[Upload Document Error]', err);
    res.status(500).json({ error: 'Failed to upload document.' });
  }
});

router.get('/:id/download', authenticate, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const doc = await get('SELECT * FROM company_documents WHERE id = ?', [id]);
    if (!doc) return res.status(404).json({ error: 'Document not found.' });

    if (isEmployeeRole(req.user.role)) {
      if (doc.access_level === 'managers_only') {
        return res.status(403).json({ error: 'Restricted document access.' });
      }
      if (doc.access_level === 'private' && doc.employee_code !== req.user.employee_code && doc.uploaded_by !== req.user.username) {
        return res.status(403).json({ error: 'Private document access denied.' });
      }
    }

    const cleanB64 = String(doc.file_content_base64 || '').includes(',')
      ? String(doc.file_content_base64).split(',').pop()
      : String(doc.file_content_base64 || '');
    const buf = Buffer.from(cleanB64, 'base64');
    res.setHeader('Content-Type', doc.file_mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${doc.file_name.replace(/"/g, '')}"`);
    return res.send(buf);
  } catch (err) {
    console.error('[Download Document Error]', err);
    res.status(500).json({ error: 'Failed to download document.' });
  }
});

router.delete('/:id', authenticate, requireRole('admin', 'super_admin', 'manager', 'hr'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const doc = await get('SELECT id, title, file_name FROM company_documents WHERE id = ?', [id]);
    if (!doc) return res.status(404).json({ error: 'Document not found.' });
    await run('DELETE FROM company_documents WHERE id = ?', [id]);
    await logAudit({
      req,
      action: 'DOCUMENT_DELETED',
      entityType: 'company_document',
      entityId: id,
      details: `Deleted document ${doc.title} (${doc.file_name})`
    });
    broadcastSyncEvent('documents', { action: 'deleted', id });
    res.json({ ok: true });
  } catch (err) {
    console.error('[Delete Document Error]', err);
    res.status(500).json({ error: 'Failed to delete document.' });
  }
});

module.exports = router;
