const express = require('express');
const { get, all, run, insert } = require('../db');
const { authenticate, requireRole, isEmployeeRole } = require('../middleware/auth');
const { getPartsInTimezone } = require('../utils/time');
const { createNotification, buildWhatsAppLink, broadcastSyncEvent } = require('../services/notifier');
const { recordTieredPenaltyAndNotify } = require('../services/penaltyEngine');
const { logAudit } = require('../services/audit');

const router = express.Router();

// ==================== VEHICLES ====================
router.get('/vehicles', authenticate, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const type = String(req.query.type || '').trim().toLowerCase();

    let rows;
    if (isEmployeeRole(req.user.role)) {
      rows = await all(
        `SELECT v.*, e.name AS employee_name, e.department
         FROM vehicles v
         LEFT JOIN employees e ON e.emp_code = v.employee_code
         WHERE v.is_active = 1 AND v.employee_code = ?
         ORDER BY v.id DESC`,
        [req.user.employee_code || '__none__']
      );
    } else {
      rows = await all(
        `SELECT v.*, e.name AS employee_name, e.department
         FROM vehicles v
         LEFT JOIN employees e ON e.emp_code = v.employee_code
         WHERE v.is_active = 1
         ORDER BY v.id DESC`
      );
    }

    if (type && ['bike', 'car', 'other'].includes(type)) {
      rows = rows.filter((r) => r.vehicle_type === type);
    }
    if (q) {
      rows = rows.filter(
        (r) =>
          r.vehicle_number.toLowerCase().includes(q) ||
          r.employee_code.toLowerCase().includes(q) ||
          (r.employee_name || '').toLowerCase().includes(q) ||
          (r.model_name || '').toLowerCase().includes(q)
      );
    }

    res.json({ vehicles: rows });
  } catch (err) {
    console.error('[List Vehicles Error]', err);
    res.status(500).json({ error: 'Failed to fetch vehicles.' });
  }
});

router.post('/vehicles', authenticate, requireRole('admin', 'super_admin', 'hr', 'guard', 'employee', 'remote_employee'), async (req, res) => {
  try {
    const empCode = isEmployeeRole(req.user.role)
      ? req.user.employee_code
      : String(req.body.employee_code || '').trim();
    const vehicleType = String(req.body.vehicle_type || '').trim().toLowerCase();
    const vehicleNumber = String(req.body.vehicle_number || '').trim().toUpperCase().replace(/\s+/g, '');
    const modelName = String(req.body.model_name || '').trim();
    const color = String(req.body.color || '').trim();

    if (!empCode || !['bike', 'car', 'other'].includes(vehicleType) || !vehicleNumber) {
      return res.status(400).json({
        error: 'Employee ID, valid vehicle type (bike, car, other), and vehicle number are required.'
      });
    }

    const emp = await get('SELECT * FROM employees WHERE emp_code = ? AND is_active = 1', [empCode]);
    if (!emp) {
      return res.status(404).json({ error: `Employee ID ${empCode} not found.` });
    }

    const existing = await get('SELECT id FROM vehicles WHERE UPPER(vehicle_number) = UPPER(?)', [vehicleNumber]);
    if (existing) {
      return res.status(409).json({ error: `Vehicle ${vehicleNumber} is already registered.` });
    }

    const created = await insert(
      `INSERT INTO vehicles (employee_code, vehicle_type, vehicle_number, model_name, color)
       VALUES (?, ?, ?, ?, ?)`,
      [empCode, vehicleType, vehicleNumber, modelName, color]
    );

    await logAudit({
      req,
      action: 'VEHICLE_REGISTERED',
      entityType: 'vehicle',
      entityId: created.id,
      details: `Registered ${vehicleType} ${vehicleNumber} for ${emp.name} (${empCode})`
    });

    const vehicle = await get(
      `SELECT v.*, e.name AS employee_name, e.department
       FROM vehicles v LEFT JOIN employees e ON e.emp_code = v.employee_code
       WHERE v.id = ?`,
      [created.id]
    );
    res.status(201).json({ vehicle });
  } catch (err) {
    console.error('[Register Vehicle Error]', err);
    res.status(500).json({ error: 'Failed to register vehicle.' });
  }
});

router.delete('/vehicles/:id', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const v = await get('SELECT * FROM vehicles WHERE id = ?', [id]);
    if (!v) return res.status(404).json({ error: 'Vehicle not found.' });
    await run('UPDATE vehicles SET is_active = 0 WHERE id = ?', [id]);
    await logAudit({ req, action: 'VEHICLE_REMOVED', entityType: 'vehicle', entityId: id, details: v.vehicle_number });
    res.json({ ok: true });
  } catch (err) {
    console.error('[Delete Vehicle Error]', err);
    res.status(500).json({ error: 'Failed to remove vehicle.' });
  }
});

// ==================== GUARD LOOKUP ====================
router.get('/lookup', authenticate, requireRole('guard', 'admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const employees = await all('SELECT * FROM employees WHERE is_active = 1 ORDER BY emp_code ASC');
    const vehicles = await all('SELECT * FROM vehicles WHERE is_active = 1');

    const matchedEmployees = employees.filter((e) => {
      if (!q) return true;
      const empVehicles = vehicles.filter((v) => v.employee_code === e.emp_code);
      const vehMatch = empVehicles.some((v) => v.vehicle_number.toLowerCase().includes(q));
      return (
        e.emp_code.toLowerCase().includes(q) ||
        e.name.toLowerCase().includes(q) ||
        e.department.toLowerCase().includes(q) ||
        vehMatch
      );
    }).slice(0, 30);

    const results = matchedEmployees.map((e) => ({
      ...e,
      vehicles: vehicles.filter((v) => v.employee_code === e.emp_code)
    }));

    res.json({ results });
  } catch (err) {
    console.error('[Safety Lookup Error]', err);
    res.status(500).json({ error: 'Lookup failed.' });
  }
});

// ==================== SAFETY DASHBOARD & VERIFICATIONS ====================
router.get('/dashboard', authenticate, async (req, res) => {
  try {
    const vehicles = await all('SELECT * FROM vehicles WHERE is_active = 1');
    const isEmployee = isEmployeeRole(req.user.role);
    const empFilter = isEmployee ? (req.user.employee_code || '__none__') : null;

    const verifications = empFilter
      ? await all('SELECT * FROM safety_verifications WHERE employee_code = ? ORDER BY id DESC', [empFilter])
      : await all('SELECT * FROM safety_verifications ORDER BY id DESC');

    const myVehicles = empFilter
      ? vehicles.filter((v) => v.employee_code === empFilter)
      : vehicles;

    const totalVehicles = myVehicles.length;
    const totalBikes = myVehicles.filter((v) => v.vehicle_type === 'bike').length;
    const totalCars = myVehicles.filter((v) => v.vehicle_type === 'car').length;
    const totalOthers = myVehicles.filter((v) => v.vehicle_type === 'other').length;

    const helmetVerified = verifications.filter((v) => v.check_type === 'helmet' && Number(v.compliant) === 1).length;
    const helmetNotVerified = verifications.filter((v) => v.check_type === 'helmet' && Number(v.compliant) === 0).length;
    const seatbeltVerified = verifications.filter((v) => v.check_type === 'seatbelt' && Number(v.compliant) === 1).length;
    const seatbeltNotVerified = verifications.filter((v) => v.check_type === 'seatbelt' && Number(v.compliant) === 0).length;
    const totalViolations = verifications.filter((v) => Number(v.compliant) === 0).length;

    res.json({
      kpis: {
        totalVehicles,
        totalBikes,
        totalCars,
        totalOthers,
        helmetVerified,
        helmetNotVerified,
        seatbeltVerified,
        seatbeltNotVerified,
        totalViolations,
        totalChecks: verifications.length
      }
    });
  } catch (err) {
    console.error('[Safety Dashboard Error]', err);
    res.status(500).json({ error: 'Failed to load safety dashboard.' });
  }
});

router.get('/verifications', authenticate, async (req, res) => {
  try {
    const conditions = [];
    const params = [];

    if (isEmployeeRole(req.user.role)) {
      conditions.push('sv.employee_code = ?');
      params.push(req.user.employee_code || '__none__');
    } else if (req.user.role === 'guard' && req.query.mine === '1') {
      conditions.push('sv.guard_user_id = ?');
      params.push(req.user.id);
    }

    if (req.query.employee_code && !isEmployeeRole(req.user.role)) {
      conditions.push('sv.employee_code = ?');
      params.push(String(req.query.employee_code).trim());
    }
    if (req.query.check_type && ['helmet', 'seatbelt', 'general'].includes(req.query.check_type)) {
      conditions.push('sv.check_type = ?');
      params.push(req.query.check_type);
    }
    if (req.query.compliant === '0' || req.query.compliant === '1') {
      conditions.push('sv.compliant = ?');
      params.push(Number(req.query.compliant));
    }
    if (req.query.date) {
      conditions.push('sv.verification_date = ?');
      params.push(String(req.query.date));
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await all(
      `SELECT sv.*, e.name AS employee_name, e.department
       FROM safety_verifications sv
       LEFT JOIN employees e ON e.emp_code = sv.employee_code
       ${whereClause}
       ORDER BY sv.id DESC
       LIMIT 300`,
      params
    );

    res.json({ verifications: rows });
  } catch (err) {
    console.error('[List Safety Verifications Error]', err);
    res.status(500).json({ error: 'Failed to load safety verifications.' });
  }
});

router.post('/verify', authenticate, requireRole('guard', 'admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const empCode = String(req.body.employee_code || '').trim();
    const vehicleNumber = String(req.body.vehicle_number || '').trim().toUpperCase().replace(/\s+/g, '');
    const vehicleType = String(req.body.vehicle_type || 'bike').trim().toLowerCase();
    const checkType = String(req.body.check_type || (vehicleType === 'car' ? 'seatbelt' : 'helmet')).trim().toLowerCase();
    const compliant = req.body.compliant === true || req.body.compliant === 1 || req.body.compliant === '1';
    const forcePenalty = ['admin', 'super_admin', 'hr'].includes(req.user.role) && Boolean(req.body.force_penalty);
    const customAmount = req.body.penalty_amount !== undefined && req.body.penalty_amount !== '' && Number(req.body.penalty_amount) >= 0
      ? Number(req.body.penalty_amount)
      : null;
    const remarks = String(req.body.remarks || '').trim();
    let photoEvidence = req.body.photo_evidence ? String(req.body.photo_evidence) : null;

    if (!empCode) {
      return res.status(400).json({ error: 'Employee ID is required for safety verification.' });
    }
    if (!['helmet', 'seatbelt', 'general'].includes(checkType)) {
      return res.status(400).json({ error: 'Invalid check_type. Must be helmet, seatbelt, or general.' });
    }
    // Validate optional base64 photo evidence size (max ~450KB encoded)
    if (photoEvidence) {
      if (!photoEvidence.startsWith('data:image/')) {
        return res.status(400).json({ error: 'Invalid photo evidence format.' });
      }
      if (photoEvidence.length > 600000) {
        return res.status(400).json({ error: 'Photo evidence too large. Please compress below 400KB.' });
      }
    }

    const emp = await get('SELECT * FROM employees WHERE emp_code = ? AND is_active = 1', [empCode]);
    if (!emp) {
      return res.status(404).json({ error: `Employee ${empCode} not found.` });
    }

    let vehicle = null;
    if (vehicleNumber) {
      vehicle = await get('SELECT * FROM vehicles WHERE UPPER(vehicle_number) = UPPER(?)', [vehicleNumber]);
    }

    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const nowParts = getPartsInTimezone(new Date(), settings?.timezone || 'Asia/Kolkata');

    let statusLabel;
    if (checkType === 'helmet') {
      statusLabel = compliant ? 'Helmet Worn' : 'Helmet Not Worn';
    } else if (checkType === 'seatbelt') {
      statusLabel = compliant ? 'Seat Belt Worn' : 'Seat Belt Not Worn';
    } else {
      statusLabel = compliant ? 'Safety Compliant' : 'Safety Violation';
    }

    const ins = await insert(
      `INSERT INTO safety_verifications (
        employee_code, vehicle_id, vehicle_number, vehicle_type, check_type,
        compliant, status_label, verification_date, verification_time,
        guard_user_id, guard_name, photo_evidence, remarks
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        empCode,
        vehicle ? vehicle.id : null,
        vehicleNumber || (vehicle ? vehicle.vehicle_number : 'N/A'),
        vehicleType,
        checkType,
        compliant ? 1 : 0,
        statusLabel,
        nowParts.dateStr,
        nowParts.timeStr,
        req.user.id,
        req.user.full_name,
        photoEvidence,
        remarks
      ]
    );

    let createdPenalty = null;
    let whatsappLink = null;
    // IMPORTANT: Safety violations do NOT auto-deduct salary; apply 3-tier policy & HR/Admin review
    if (!compliant) {
      const category = checkType === 'seatbelt' ? 'seatbelt' : (checkType === 'helmet' ? 'helmet' : 'other');
      const baseAmount = customAmount !== null
        ? customAmount
        : (category === 'seatbelt'
          ? Number(settings?.seatbelt_penalty_amount || 500)
          : Number(settings?.helmet_penalty_amount || 500));

      createdPenalty = await recordTieredPenaltyAndNotify({
        employee: emp,
        category,
        referenceType: 'safety_verification',
        referenceId: ins.id,
        violationDate: nowParts.dateStr,
        baseAmount,
        reason: `${statusLabel} (${vehicleNumber || vehicleType}) verified by ${req.user.full_name}${remarks ? ' - ' + remarks : ''}`,
        settings,
        forcePenalty
      });
      if (createdPenalty?.whatsapp_message) {
        whatsappLink = buildWhatsAppLink(emp.phone, settings?.company_whatsapp_number, createdPenalty.whatsapp_message);
      }
    }

    await logAudit({
      req,
      action: compliant ? 'SAFETY_CHECK_PASSED' : 'SAFETY_VIOLATION_RECORDED',
      entityType: 'safety_verification',
      entityId: ins.id,
      details: `${empCode} (${vehicleNumber || vehicleType}): ${statusLabel}`
    });

    const verification = await get(
      `SELECT sv.*, e.name AS employee_name, e.department
       FROM safety_verifications sv LEFT JOIN employees e ON e.emp_code = sv.employee_code
       WHERE sv.id = ?`,
      [ins.id]
    );

    broadcastSyncEvent('safety', { employee_code: empCode, action: 'verify' });
    res.status(201).json({ verification, penalty: createdPenalty, whatsapp_link: whatsappLink });
  } catch (err) {
    console.error('[Safety Verify Error]', err);
    res.status(500).json({ error: 'Failed to record safety verification.' });
  }
});

module.exports = router;
