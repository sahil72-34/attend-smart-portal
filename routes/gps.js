const express = require('express');
const { get, all, run, insert } = require('../db');
const { authenticate, requireRole, isEmployeeRole } = require('../middleware/auth');
const { verifyOfficeNetwork } = require('../utils/network');
const {
  isValidCoordinates,
  formatDistance,
  evaluateGpsGeofence,
  analyzeLocationSecurity
} = require('../utils/geo');
const { getPartsInTimezone, evaluateEmployeeCheckIn, calculateWorkingHours } = require('../utils/time');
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

router.get('/privacy-policy', authenticate, async (_req, res) => {
  const settings = await get(
    'SELECT company_name, default_gps_radius_meters, min_gps_accuracy_meters, gps_retention_days, privacy_policy_version FROM office_settings WHERE id = 1'
  );
  res.json({
    version: settings?.privacy_policy_version || '2026.1',
    company_name: settings?.company_name || 'TEJASKP AI',
    default_radius_meters: Number(settings?.default_gps_radius_meters ?? 200),
    min_accuracy_meters: Number(settings?.min_gps_accuracy_meters ?? 100),
    retention_days: Number(settings?.gps_retention_days ?? 90),
    points: [
      'No hidden continuous background tracking: GPS coordinates are captured ONLY when you explicitly register your work location or click Check-In / Check-Out.',
      'Your approved home/work coordinates are protected and NEVER visible to other employees; only authorized Company Admins can view verification coordinates and every Admin access is audit-logged.',
      'Internet connection type (mobile data, personal Wi-Fi, company Wi-Fi) never restricts GPS attendance eligibility.',
      'Mismatches or low-accuracy readings are flagged for transparent Admin review and explanation rather than treated as proven fraud.',
      'Precise GPS coordinate traces are subject to automatic data retention purge rules configured by the Company Admin.'
    ]
  });
});

router.get('/my-status', authenticate, async (req, res) => {
  try {
    const empCode = isEmployeeRole(req.user.role)
      ? req.user.employee_code
      : String(req.query.employee_code || req.user.employee_code || '').trim();

    const settings = await get('SELECT * FROM office_settings WHERE id = 1');
    const tz = settings?.timezone || 'Asia/Kolkata';
    const today = getPartsInTimezone(new Date(), tz).dateStr;

    if (!empCode) {
      return res.json({
        employee: null,
        consent_granted: false,
        home_location: null,
        today_attendance: null,
        requests: [],
        recent_events: [],
        settings: {
          default_gps_radius_meters: Number(settings?.default_gps_radius_meters ?? 200),
          min_gps_accuracy_meters: Number(settings?.min_gps_accuracy_meters ?? 100),
          gps_retention_days: Number(settings?.gps_retention_days ?? 90),
          privacy_policy_version: settings?.privacy_policy_version || '2026.1'
        }
      });
    }

    const [emp, requests, events, todayAtt] = await Promise.all([
      get('SELECT * FROM employees WHERE emp_code = ?', [empCode]),
      all('SELECT * FROM employee_location_requests WHERE employee_code = ? ORDER BY id DESC LIMIT 20', [empCode]),
      all('SELECT * FROM gps_verification_events WHERE employee_code = ? ORDER BY id DESC LIMIT 25', [empCode]),
      get('SELECT * FROM attendance WHERE employee_code = ? AND date = ?', [empCode, today])
    ]);

    const radius = Number(emp?.gps_radius_meters ?? settings?.default_gps_radius_meters ?? 200);
    res.json({
      employee: emp ? {
        emp_code: emp.emp_code,
        name: emp.name,
        department: emp.department,
        designation: emp.designation,
        is_remote: Boolean(Number(emp.is_remote) || emp.work_mode === 'online'),
        location_consent_at: emp.location_consent_at || null
      } : null,
      consent_granted: Boolean(emp?.location_consent_at),
      home_location: emp ? {
        latitude: emp.home_lat,
        longitude: emp.home_lng,
        label: emp.home_location_label || '',
        approval_status: emp.home_approval_status || 'unregistered',
        approved_by: emp.home_approved_by || null,
        approved_at: emp.home_approved_at || null,
        permitted_radius_meters: radius
      } : null,
      today_attendance: todayAtt,
      requests,
      recent_events: events.map((ev) => ({
        ...ev,
        security_flags: safeJsonArray(ev.security_flags_json)
      })),
      settings: {
        default_gps_radius_meters: Number(settings?.default_gps_radius_meters ?? 200),
        min_gps_accuracy_meters: Number(settings?.min_gps_accuracy_meters ?? 100),
        gps_retention_days: Number(settings?.gps_retention_days ?? 90),
        privacy_policy_version: settings?.privacy_policy_version || '2026.1'
      }
    });
  } catch (err) {
    console.error('[GPS My Status Error]', err);
    res.status(500).json({ error: 'Failed to fetch GPS status.' });
  }
});

router.post('/consent', authenticate, async (req, res) => {
  try {
    const empCode = isEmployeeRole(req.user.role)
      ? req.user.employee_code
      : String(req.body.employee_code || req.user.employee_code || '').trim();
    if (!empCode) {
      return res.status(400).json({ error: 'Linked employee profile is required.' });
    }
    const nowIso = new Date().toISOString();
    await run('UPDATE employees SET location_consent_at = ? WHERE emp_code = ?', [nowIso, empCode]);
    await logAudit({
      req,
      action: 'LOCATION_CONSENT_GRANTED',
      entityType: 'employee',
      entityId: empCode,
      details: `Accepted location privacy consent at ${nowIso}`
    });
    res.json({ ok: true, consent_at: nowIso });
  } catch (err) {
    console.error('[GPS Consent Error]', err);
    res.status(500).json({ error: 'Failed to save consent.' });
  }
});

router.post('/home-location', authenticate, async (req, res) => {
  try {
    const empCode = isEmployeeRole(req.user.role)
      ? req.user.employee_code
      : String(req.body.employee_code || req.user.employee_code || '').trim();

    if (!empCode) {
      return res.status(400).json({ error: 'Employee profile is not linked to this account.' });
    }

    const lat = Number(req.body.latitude);
    const lng = Number(req.body.longitude);
    const accuracy = req.body.accuracy !== undefined && req.body.accuracy !== null ? Number(req.body.accuracy) : null;
    const addressLabel = String(req.body.address_label || 'Home / Remote Work Location').trim();
    const reason = String(req.body.reason || '').trim();
    const consentAccepted = Boolean(req.body.consent_accepted ?? true);

    if (!consentAccepted) {
      return res.status(400).json({ error: 'Location privacy consent is required before registering coordinates.' });
    }
    if (!isValidCoordinates(lat, lng)) {
      return res.status(400).json({ error: 'Valid latitude and longitude coordinates are required.' });
    }

    const emp = await get('SELECT * FROM employees WHERE emp_code = ? AND is_active = 1', [empCode]);
    if (!emp) {
      return res.status(404).json({ error: 'Active employee record not found.' });
    }

    const alreadyRegistered = emp.home_approval_status === 'approved' && isValidCoordinates(emp.home_lat, emp.home_lng);
    const requestType = alreadyRegistered ? 'change_request' : 'initial_home';
    const nowIso = new Date().toISOString();

    // Update consent timestamp, set status to pending ONLY if unregistered; never overwrite approved home_lat/lng directly!
    if (!alreadyRegistered) {
      await run(
        `UPDATE employees
         SET home_approval_status = 'pending',
             location_consent_at = COALESCE(location_consent_at, ?)
         WHERE emp_code = ?`,
        [nowIso, empCode]
      );
    } else if (!emp.location_consent_at) {
      await run('UPDATE employees SET location_consent_at = ? WHERE emp_code = ?', [nowIso, empCode]);
    }

    const ins = await insert(
      `INSERT INTO employee_location_requests (
        employee_code, requested_lat, requested_lng, requested_accuracy,
        address_label, request_type, reason, consent_accepted, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'pending', ?)`,
      [empCode, lat, lng, Number.isFinite(accuracy) ? accuracy : null, addressLabel, requestType, reason, nowIso]
    );

    await createNotification({
      targetRole: 'admin',
      employeeCode: empCode,
      type: 'location_change_request',
      title: `${requestType === 'change_request' ? 'Location Change Request' : 'Home Location Submitted'}: ${emp.name}`,
      message: `${emp.name} (${empCode}) submitted "${addressLabel}" for Admin approval.${reason ? ` Reason: ${reason}` : ''}`,
      severity: 'warning'
    });

    await logAudit({
      req,
      action: 'HOME_LOCATION_REQUEST_SUBMITTED',
      entityType: 'employee_location_request',
      entityId: ins.id,
      details: `${empCode} (${requestType}) submitted ${lat.toFixed(5)}, ${lng.toFixed(5)}`
    });
    broadcastSyncEvent('gps_requests', { employee_code: empCode, request_id: ins.id });

    const requestRow = await get('SELECT * FROM employee_location_requests WHERE id = ?', [ins.id]);
    res.status(201).json({ request: requestRow, status: 'pending' });
  } catch (err) {
    console.error('[Submit Home Location Error]', err);
    res.status(500).json({ error: 'Failed to submit home location.' });
  }
});

router.post('/attendance', authenticate, async (req, res) => {
  try {
    const empCode = isEmployeeRole(req.user.role)
      ? req.user.employee_code
      : String(req.body.employee_code || req.user.employee_code || '').trim();

    if (!empCode) {
      return res.status(400).json({ error: 'Employee profile is not linked to this account.' });
    }

    const action = req.body.action === 'check_out' ? 'check_out' : 'check_in';
    const permissionDenied = Boolean(req.body.permission_denied);
    const lat = permissionDenied || req.body.latitude === undefined || req.body.latitude === null || req.body.latitude === ''
      ? null
      : Number(req.body.latitude);
    const lng = permissionDenied || req.body.longitude === undefined || req.body.longitude === null || req.body.longitude === ''
      ? null
      : Number(req.body.longitude);
    const accuracy = req.body.accuracy !== undefined && req.body.accuracy !== null && req.body.accuracy !== ''
      ? Number(req.body.accuracy)
      : null;
    const isMockLocation = Boolean(req.body.is_mock_location);
    const integritySignal = String(req.body.integrity_signal || '').trim();
    const devicePlatform = String(req.body.device_platform || (req.headers['x-client-platform'] === 'android' ? 'android_app' : 'web')).trim();
    const connectionType = String(req.body.connection_type || 'unknown').trim();
    const explanation = String(req.body.explanation || '').trim();
    const offlineQueued = Boolean(req.body.offline_queued);
    const clientEventTime = req.body.client_event_time ? String(req.body.client_event_time).trim() : null;

    const [emp, settings] = await Promise.all([
      get('SELECT * FROM employees WHERE emp_code = ? AND is_active = 1', [empCode]),
      get('SELECT * FROM office_settings WHERE id = 1')
    ]);
    if (!emp) {
      return res.status(404).json({ error: 'Active employee record not found.' });
    }

    const tz = settings?.timezone || 'Asia/Kolkata';
    const now = new Date();
    const nowIso = now.toISOString();
    const nowParts = getPartsInTimezone(now, tz);
    const netCheck = verifyOfficeNetwork(req, settings || {});

    const permittedRadius = Number(emp.gps_radius_meters ?? settings?.default_gps_radius_meters ?? 200);
    const minAccuracy = Number(settings?.min_gps_accuracy_meters ?? 100);
    const homeStatus = emp.home_approval_status || 'unregistered';

    const geofence = evaluateGpsGeofence({
      capturedLat: lat,
      capturedLng: lng,
      accuracyM: accuracy,
      approvedLat: emp.home_lat,
      approvedLng: emp.home_lng,
      homeApprovalStatus: homeStatus,
      permittedRadiusM: permittedRadius,
      minAccuracyM: minAccuracy,
      permissionDenied
    });

    // Fetch previous event + recent change requests in last 30 days for advisory security heuristics
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString();
    const [prevEvents, recentReqs, existingAtt] = await Promise.all([
      all(
        'SELECT id, captured_lat, captured_lng, created_at FROM gps_verification_events WHERE employee_code = ? AND captured_lat IS NOT NULL ORDER BY id DESC LIMIT 1',
        [empCode]
      ),
      all(
        'SELECT id FROM employee_location_requests WHERE employee_code = ? AND created_at >= ?',
        [empCode, thirtyDaysAgo]
      ),
      get('SELECT * FROM attendance WHERE employee_code = ? AND date = ?', [empCode, nowParts.dateStr])
    ]);

    const security = analyzeLocationSecurity({
      capturedLat: lat,
      capturedLng: lng,
      accuracyM: accuracy,
      isMockLocation,
      previousEvent: prevEvents[0] || null,
      recentChangeRequestsCount: recentReqs.length,
      gpsStatus: geofence.gps_status,
      minAccuracyM: minAccuracy,
      offlineQueued,
      clientEventTime
    });

    if (action === 'check_in' && existingAtt && existingAtt.check_in_time) {
      return res.status(409).json({
        error: `Already checked in today at ${existingAtt.check_in_hhmm}.`,
        record: existingAtt
      });
    }
    if (action === 'check_out' && (!existingAtt || !existingAtt.check_in_time)) {
      return res.status(400).json({ error: 'Check in first before checking out.' });
    }
    if (action === 'check_out' && existingAtt.check_out_time) {
      return res.status(409).json({
        error: `Already checked out today at ${existingAtt.check_out_hhmm}.`,
        record: existingAtt
      });
    }

    let attendanceId = existingAtt ? existingAtt.id : null;
    const isDiff = geofence.gps_status === 'RED' ? 1 : 0;

    if (action === 'check_in') {
      // Never silently backdate attendance: server timestamp records true check_in_time & check_in_hhmm,
      // while offline_queued + client_event_time store any offline queue metadata for Admin review.
      const evalRes = evaluateEmployeeCheckIn(
        emp,
        nowParts.minutesOfDay,
        settings.office_start_time,
        settings.grace_period_minutes
      );
      const gpsTag = `GPS ${geofence.gps_status}${geofence.distance_m !== null ? ` (${formatDistance(geofence.distance_m)})` : ''}`;
      const locLabel = emp.home_location_label ? `${emp.home_location_label} • ${gpsTag}` : gpsTag;

      if (existingAtt) {
        await run(
          `UPDATE attendance
           SET check_in_time = ?, check_in_hhmm = ?, marked_time = ?, status = ?, late_minutes = ?,
               attendance_mode = 'online', location_lat = ?, location_lng = ?, location_accuracy = ?,
               location_label = ?, location_is_different = ?, location_distance_m = ?,
               gps_status = ?, offline_queued = ?, client_event_time = ?, connection_type = ?,
               device_platform = ?, network_verified = ?, client_ip = ?, network_rule = 'remote-gps',
               marked_by = 'self', updated_at = ?
           WHERE id = ?`,
          [
            nowIso, nowParts.hhmm, nowParts.hhmm, evalRes.status, evalRes.lateMinutes,
            isValidCoordinates(lat, lng) ? lat : null,
            isValidCoordinates(lat, lng) ? lng : null,
            Number.isFinite(accuracy) ? accuracy : null,
            locLabel, isDiff, geofence.distance_m,
            geofence.gps_status, offlineQueued ? 1 : 0, clientEventTime, connectionType,
            devicePlatform, netCheck.isAuthorizedNetwork ? 1 : 0, netCheck.clientIp, nowIso, existingAtt.id
          ]
        );
        attendanceId = existingAtt.id;
      } else {
        const attIns = await insert(
          `INSERT INTO attendance (
            employee_code, date, check_in_time, check_in_hhmm, marked_time, status, late_minutes,
            attendance_mode, location_lat, location_lng, location_accuracy, location_label,
            location_is_different, location_distance_m, gps_status, offline_queued,
            client_event_time, connection_type, device_platform, network_verified, client_ip,
            network_rule, marked_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'online', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'remote-gps', 'self', ?, ?)`,
          [
            empCode, nowParts.dateStr, nowIso, nowParts.hhmm, nowParts.hhmm, evalRes.status, evalRes.lateMinutes,
            isValidCoordinates(lat, lng) ? lat : null,
            isValidCoordinates(lat, lng) ? lng : null,
            Number.isFinite(accuracy) ? accuracy : null,
            locLabel, isDiff, geofence.distance_m, geofence.gps_status, offlineQueued ? 1 : 0,
            clientEventTime, connectionType, devicePlatform, netCheck.isAuthorizedNetwork ? 1 : 0, netCheck.clientIp,
            nowIso, nowIso
          ]
        );
        attendanceId = attIns.id;
      }
    } else {
      const workingHours = calculateWorkingHours(existingAtt.check_in_time, nowIso);
      await run(
        `UPDATE attendance
         SET check_out_time = ?, check_out_hhmm = ?, working_hours = ?,
             checkout_lat = ?, checkout_lng = ?, checkout_accuracy = ?,
             checkout_distance_m = ?, checkout_gps_status = ?, updated_at = ?
         WHERE id = ?`,
        [
          nowIso, nowParts.hhmm, workingHours,
          isValidCoordinates(lat, lng) ? lat : null,
          isValidCoordinates(lat, lng) ? lng : null,
          Number.isFinite(accuracy) ? accuracy : null,
          geofence.distance_m, geofence.gps_status, nowIso, existingAtt.id
        ]
      );
      attendanceId = existingAtt.id;
    }

    // Update last disclosed attendance coordinates on employee record (NOT hidden continuous tracking)
    if (isValidCoordinates(lat, lng)) {
      await run(
        `UPDATE employees
         SET live_lat = ?, live_lng = ?, live_accuracy = ?,
             live_location_label = ?, live_location_is_different = ?,
             live_location_distance_m = ?, live_updated_at = ?
         WHERE emp_code = ?`,
        [
          lat, lng, Number.isFinite(accuracy) ? accuracy : null,
          `${action === 'check_in' ? 'GPS Check-In' : 'GPS Check-Out'} (${geofence.gps_status})`,
          isDiff, geofence.distance_m, nowIso, empCode
        ]
      );
    }

    const evIns = await insert(
      `INSERT INTO gps_verification_events (
        employee_code, attendance_id, event_type, captured_lat, captured_lng, accuracy_m,
        approved_lat, approved_lng, distance_m, permitted_radius_m, gps_status,
        security_flags_json, is_mock_suspected, integrity_signal, device_platform,
        connection_type, explanation, review_status, client_event_time, offline_queued, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        empCode, attendanceId, offlineQueued ? 'offline_sync' : action,
        isValidCoordinates(lat, lng) ? lat : null,
        isValidCoordinates(lat, lng) ? lng : null,
        Number.isFinite(accuracy) ? accuracy : null,
        emp.home_lat ?? null, emp.home_lng ?? null,
        geofence.distance_m, geofence.permitted_radius_m, geofence.gps_status,
        JSON.stringify(security.flags), security.is_mock_suspected, integritySignal,
        devicePlatform, connectionType, explanation, security.review_status,
        clientEventTime, offlineQueued ? 1 : 0, nowIso
      ]
    );

    // Notifications per Module 10
    if (geofence.gps_status === 'GREEN') {
      await createNotification({
        employeeCode: empCode,
        type: 'attendance_confirmed',
        title: `GPS ${action === 'check_in' ? 'Check-In' : 'Check-Out'} Verified (GREEN)`,
        message: `Marked at ${nowParts.hhmm} within approved radius (${formatDistance(geofence.distance_m)}).`,
        severity: 'success'
      });
    } else if (geofence.gps_status === 'RED' || security.is_mock_suspected) {
      await createNotification({
        targetRole: 'admin',
        employeeCode: empCode,
        type: 'location_mismatch',
        title: `GPS Mismatch Alert (${geofence.gps_status}): ${emp.name}`,
        message: `${emp.name} (${empCode}) ${action.replace('_', ' ')} at ${nowParts.hhmm}: ${geofence.reason}${explanation ? ` Explanation: ${explanation}` : ''}`,
        severity: 'danger'
      });
      await createNotification({
        employeeCode: empCode,
        type: 'location_mismatch',
        title: `Location Verification Warning (${geofence.gps_status})`,
        message: `${geofence.reason} Please add an explanation or submit a Location Change Request.`,
        severity: 'warning'
      });
    } else {
      await createNotification({
        employeeCode: empCode,
        type: 'gps_verification_failure',
        title: `GPS Verification Status: ${geofence.gps_status}`,
        message: `${geofence.reason}`,
        severity: geofence.gps_status === 'ORANGE' ? 'warning' : 'info'
      });
    }

    await logAudit({
      req,
      action: `GPS_${action.toUpperCase()}`,
      entityType: 'gps_verification_event',
      entityId: evIns.id,
      details: `${empCode} status=${geofence.gps_status} dist=${geofence.distance_m ?? '-'}m platform=${devicePlatform} conn=${connectionType} flags=${security.flags.join(',') || 'none'}`
    });
    broadcastSyncEvent('attendance', { employee_code: empCode, action, gps_status: geofence.gps_status });

    const [record, eventRow] = await Promise.all([
      get('SELECT * FROM attendance WHERE id = ?', [attendanceId]),
      get('SELECT * FROM gps_verification_events WHERE id = ?', [evIns.id])
    ]);

    res.status(201).json({
      record,
      geofence,
      security,
      event: eventRow ? { ...eventRow, security_flags: safeJsonArray(eventRow.security_flags_json) } : null
    });
  } catch (err) {
    console.error('[GPS Attendance Error]', err);
    res.status(500).json({ error: 'GPS attendance failed.' });
  }
});

router.post('/events/:id/explanation', authenticate, async (req, res) => {
  try {
    const eventId = Number(req.params.id);
    const explanation = String(req.body.explanation || '').trim();
    if (!explanation) {
      return res.status(400).json({ error: 'Explanation text is required.' });
    }
    const ev = await get('SELECT * FROM gps_verification_events WHERE id = ?', [eventId]);
    if (!ev) return res.status(404).json({ error: 'Verification event not found.' });

    if (isEmployeeRole(req.user.role) && ev.employee_code !== req.user.employee_code) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    await run(
      "UPDATE gps_verification_events SET explanation = ?, review_status = CASE WHEN review_status = 'none' THEN 'pending' ELSE review_status END WHERE id = ?",
      [explanation, eventId]
    );

    await createNotification({
      targetRole: 'admin',
      employeeCode: ev.employee_code,
      type: 'location_mismatch_explanation',
      title: `GPS Mismatch Explanation Submitted (${ev.employee_code})`,
      message: `Employee ${ev.employee_code} added explanation for ${ev.gps_status} event #${eventId}: "${explanation}"`,
      severity: 'info'
    });

    await logAudit({
      req,
      action: 'GPS_EVENT_EXPLANATION_ADDED',
      entityType: 'gps_verification_event',
      entityId: eventId,
      details: { employee_code: ev.employee_code, explanation }
    });

    const updated = await get('SELECT * FROM gps_verification_events WHERE id = ?', [eventId]);
    res.json({ event: { ...updated, security_flags: safeJsonArray(updated.security_flags_json) } });
  } catch (err) {
    console.error('[GPS Explanation Error]', err);
    res.status(500).json({ error: 'Failed to submit explanation.' });
  }
});

router.get('/admin/dashboard', authenticate, requireRole('admin', 'super_admin', 'hr', 'manager'), async (req, res) => {
  try {
    const isAdminOnly = ['admin', 'super_admin'].includes(req.user.role);
    const filterStatus = String(req.query.gps_status || '').trim().toUpperCase();
    const filterReview = String(req.query.review_status || '').trim();
    const filterDate = String(req.query.date || '').trim();
    const q = String(req.query.q || '').trim().toLowerCase();

    const [settings, employees, requests, events] = await Promise.all([
      get('SELECT * FROM office_settings WHERE id = 1'),
      all('SELECT emp_code, name, department, designation, is_remote, work_mode, home_lat, home_lng, home_location_label, home_approval_status, home_approved_by, home_approved_at, gps_radius_meters, location_consent_at FROM employees WHERE is_active = 1 ORDER BY name ASC'),
      all(
        `SELECT r.*, e.name AS employee_name, e.department, e.home_lat AS current_home_lat, e.home_lng AS current_home_lng
         FROM employee_location_requests r
         LEFT JOIN employees e ON e.emp_code = r.employee_code
         ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END, r.id DESC
         LIMIT 100`
      ),
      all(
        `SELECT g.*, e.name AS employee_name, e.department
         FROM gps_verification_events g
         LEFT JOIN employees e ON e.emp_code = g.employee_code
         ORDER BY g.id DESC
         LIMIT 250`
      )
    ]);

    // Module 11: Audit history for Admin location access
    await logAudit({
      req,
      action: 'ADMIN_GPS_DASHBOARD_VIEWED',
      entityType: 'gps_dashboard',
      entityId: req.user.username,
      details: `Accessed Admin GPS Dashboard (fullCoords=${isAdminOnly})`
    });

    const filteredEvents = events
      .map((ev) => ({
        ...ev,
        security_flags: safeJsonArray(ev.security_flags_json),
        // Protect precise coordinates so only authorized Admins see exact coordinates
        captured_lat: isAdminOnly ? ev.captured_lat : null,
        captured_lng: isAdminOnly ? ev.captured_lng : null,
        approved_lat: isAdminOnly ? ev.approved_lat : null,
        approved_lng: isAdminOnly ? ev.approved_lng : null
      }))
      .filter((ev) => {
        if (filterStatus && ev.gps_status !== filterStatus) return false;
        if (filterReview && ev.review_status !== filterReview) return false;
        if (filterDate && !String(ev.created_at || '').startsWith(filterDate)) return false;
        if (q && !(
          ev.employee_code.toLowerCase().includes(q) ||
          (ev.employee_name || '').toLowerCase().includes(q) ||
          (ev.department || '').toLowerCase().includes(q)
        )) return false;
        return true;
      });

    const maskedEmployees = employees.map((e) => ({
      ...e,
      home_lat: isAdminOnly ? e.home_lat : null,
      home_lng: isAdminOnly ? e.home_lng : null,
      effective_radius_meters: Number(e.gps_radius_meters ?? settings?.default_gps_radius_meters ?? 200)
    }));

    const maskedRequests = requests.map((r) => ({
      ...r,
      requested_lat: isAdminOnly ? r.requested_lat : null,
      requested_lng: isAdminOnly ? r.requested_lng : null,
      current_home_lat: isAdminOnly ? r.current_home_lat : null,
      current_home_lng: isAdminOnly ? r.current_home_lng : null
    }));

    res.json({
      can_view_precise_coords: isAdminOnly,
      settings: {
        default_gps_radius_meters: Number(settings?.default_gps_radius_meters ?? 200),
        min_gps_accuracy_meters: Number(settings?.min_gps_accuracy_meters ?? 100),
        gps_retention_days: Number(settings?.gps_retention_days ?? 90),
        privacy_policy_version: settings?.privacy_policy_version || '2026.1'
      },
      summary: {
        approved_locations: employees.filter((e) => e.home_approval_status === 'approved').length,
        pending_requests: requests.filter((r) => r.status === 'pending').length,
        green_events: events.filter((ev) => ev.gps_status === 'GREEN').length,
        alert_events: events.filter((ev) => ev.gps_status === 'RED' || ev.review_status === 'pending').length
      },
      employees: maskedEmployees,
      requests: maskedRequests,
      events: filteredEvents
    });
  } catch (err) {
    console.error('[Admin GPS Dashboard Error]', err);
    res.status(500).json({ error: 'Failed to load Admin GPS Dashboard.' });
  }
});

router.patch('/admin/requests/:id/review', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const reqId = Number(req.params.id);
    const decision = req.body.decision === 'rejected' ? 'rejected' : 'approved';
    const notes = String(req.body.review_notes || '').trim();
    const customRadius = req.body.radius_meters !== undefined && req.body.radius_meters !== '' && req.body.radius_meters !== null
      ? Math.max(25, Math.min(25000, Number(req.body.radius_meters)))
      : null;

    const locReq = await get('SELECT * FROM employee_location_requests WHERE id = ?', [reqId]);
    if (!locReq) return res.status(404).json({ error: 'Location request not found.' });

    const nowIso = new Date().toISOString();
    await run(
      `UPDATE employee_location_requests
       SET status = ?, reviewed_by = ?, review_notes = ?, reviewed_at = ?
       WHERE id = ?`,
      [decision, req.user.username, notes, nowIso, reqId]
    );

    if (decision === 'approved') {
      await run(
        `UPDATE employees
         SET home_lat = ?, home_lng = ?, home_location_label = ?,
             home_approval_status = 'approved', home_approved_by = ?, home_approved_at = ?,
             usual_lat = ?, usual_lng = ?, usual_location_label = ?,
             gps_radius_meters = COALESCE(?, gps_radius_meters),
             usual_radius_meters = COALESCE(?, usual_radius_meters)
         WHERE emp_code = ?`,
        [
          locReq.requested_lat, locReq.requested_lng, locReq.address_label,
          req.user.username, nowIso,
          locReq.requested_lat, locReq.requested_lng, locReq.address_label,
          customRadius, customRadius,
          locReq.employee_code
        ]
      );
    } else {
      const emp = await get('SELECT home_approval_status, home_lat FROM employees WHERE emp_code = ?', [locReq.employee_code]);
      if (!emp?.home_lat) {
        await run("UPDATE employees SET home_approval_status = 'rejected' WHERE emp_code = ?", [locReq.employee_code]);
      }
    }

    await createNotification({
      employeeCode: locReq.employee_code,
      type: decision === 'approved' ? 'location_request_approved' : 'location_request_rejected',
      title: `Attendance Location ${decision.toUpperCase()}`,
      message: decision === 'approved'
        ? `Your "${locReq.address_label}" attendance location was approved by ${req.user.username}.${customRadius ? ` Permitted radius: ${customRadius}m.` : ''}`
        : `Your location request was rejected by ${req.user.username}.${notes ? ` Note: ${notes}` : ''}`,
      severity: decision === 'approved' ? 'success' : 'warning'
    });

    await logAudit({
      req,
      action: `GPS_LOCATION_REQUEST_${decision.toUpperCase()}`,
      entityType: 'employee_location_request',
      entityId: reqId,
      details: { employee_code: locReq.employee_code, customRadius, notes }
    });
    broadcastSyncEvent('gps_requests', { employee_code: locReq.employee_code, decision });

    const updated = await get('SELECT * FROM employee_location_requests WHERE id = ?', [reqId]);
    res.json({ request: updated });
  } catch (err) {
    console.error('[Review Location Request Error]', err);
    res.status(500).json({ error: 'Failed to review location request.' });
  }
});

router.patch('/admin/radius', authenticate, requireRole('admin', 'super_admin', 'hr'), async (req, res) => {
  try {
    const empCode = req.body.employee_code ? String(req.body.employee_code).trim() : null;
    const radiusMeters = req.body.radius_meters !== undefined && req.body.radius_meters !== ''
      ? Math.max(25, Math.min(25000, Number(req.body.radius_meters)))
      : null;
    const minAccuracy = req.body.min_gps_accuracy_meters !== undefined && req.body.min_gps_accuracy_meters !== ''
      ? Math.max(10, Math.min(5000, Number(req.body.min_gps_accuracy_meters)))
      : null;
    const retentionDays = req.body.gps_retention_days !== undefined && req.body.gps_retention_days !== ''
      ? Math.max(7, Math.min(730, parseInt(req.body.gps_retention_days, 10)))
      : null;

    if (empCode) {
      if (!radiusMeters) return res.status(400).json({ error: 'Valid radius_meters is required.' });
      await run(
        'UPDATE employees SET gps_radius_meters = ?, usual_radius_meters = ? WHERE emp_code = ?',
        [radiusMeters, radiusMeters, empCode]
      );
      await logAudit({
        req,
        action: 'EMPLOYEE_GPS_RADIUS_UPDATED',
        entityType: 'employee',
        entityId: empCode,
        details: `Set custom GPS radius to ${radiusMeters}m`
      });
      return res.json({ ok: true, employee_code: empCode, radius_meters: radiusMeters });
    }

    await run(
      `UPDATE office_settings
       SET default_gps_radius_meters = COALESCE(?, default_gps_radius_meters),
           min_gps_accuracy_meters = COALESCE(?, min_gps_accuracy_meters),
           gps_retention_days = COALESCE(?, gps_retention_days)
       WHERE id = 1`,
      [radiusMeters, minAccuracy, retentionDays]
    );
    await logAudit({
      req,
      action: 'GPS_POLICY_SETTINGS_UPDATED',
      entityType: 'office_settings',
      entityId: 1,
      details: { radiusMeters, minAccuracy, retentionDays }
    });
    res.json({ ok: true, radius_meters: radiusMeters, min_gps_accuracy_meters: minAccuracy, gps_retention_days: retentionDays });
  } catch (err) {
    console.error('[Update GPS Radius Error]', err);
    res.status(500).json({ error: 'Failed to update GPS policy.' });
  }
});

router.patch('/admin/events/:id/review', authenticate, requireRole('admin', 'super_admin', 'hr', 'manager'), async (req, res) => {
  try {
    const evId = Number(req.params.id);
    const decision = req.body.decision === 'rejected' ? 'rejected' : 'approved';
    const notes = String(req.body.review_notes || '').trim();
    const ev = await get('SELECT * FROM gps_verification_events WHERE id = ?', [evId]);
    if (!ev) return res.status(404).json({ error: 'GPS verification event not found.' });

    const nowIso = new Date().toISOString();
    await run(
      `UPDATE gps_verification_events
       SET review_status = ?, reviewed_by = ?, review_notes = ?, reviewed_at = ?
       WHERE id = ?`,
      [decision, req.user.username, notes, nowIso, evId]
    );

    if (decision === 'approved' && ev.attendance_id) {
      await run(
        'UPDATE attendance SET location_is_different = 0, updated_at = ? WHERE id = ?',
        [nowIso, ev.attendance_id]
      );
    }

    await createNotification({
      employeeCode: ev.employee_code,
      type: 'gps_event_reviewed',
      title: `GPS Mismatch Review: ${decision.toUpperCase()}`,
      message: `Event #${evId} (${ev.gps_status}) reviewed by ${req.user.username}.${notes ? ` Note: ${notes}` : ''}`,
      severity: decision === 'approved' ? 'success' : 'warning'
    });

    await logAudit({
      req,
      action: `GPS_EVENT_REVIEW_${decision.toUpperCase()}`,
      entityType: 'gps_verification_event',
      entityId: evId,
      details: { employee_code: ev.employee_code, notes }
    });

    const updated = await get('SELECT * FROM gps_verification_events WHERE id = ?', [evId]);
    res.json({ event: { ...updated, security_flags: safeJsonArray(updated.security_flags_json) } });
  } catch (err) {
    console.error('[Review GPS Event Error]', err);
    res.status(500).json({ error: 'Failed to review GPS verification event.' });
  }
});

router.delete('/admin/purge-expired', authenticate, requireRole('admin', 'super_admin'), async (req, res) => {
  try {
    const settings = await get('SELECT gps_retention_days FROM office_settings WHERE id = 1');
    const days = Math.max(7, Number(req.query.days || settings?.gps_retention_days || 90));
    const cutoffIso = new Date(Date.now() - days * 86400000).toISOString();
    const cutoffDate = cutoffIso.slice(0, 10);

    const [evRes, attRes] = await Promise.all([
      run(
        `UPDATE gps_verification_events
         SET captured_lat = NULL, captured_lng = NULL, approved_lat = NULL, approved_lng = NULL
         WHERE created_at < ? AND (captured_lat IS NOT NULL OR captured_lng IS NOT NULL)`,
        [cutoffIso]
      ),
      run(
        `UPDATE attendance
         SET location_lat = NULL, location_lng = NULL, checkout_lat = NULL, checkout_lng = NULL
         WHERE date < ? AND (location_lat IS NOT NULL OR checkout_lat IS NOT NULL)`,
        [cutoffDate]
      )
    ]);

    await logAudit({
      req,
      action: 'GPS_RETENTION_PURGE',
      entityType: 'privacy',
      entityId: String(days),
      details: `Purged coordinates older than ${days} days (events=${evRes.changes}, attendance=${attRes.changes})`
    });

    res.json({ ok: true, retention_days: days, purged_events: evRes.changes, purged_attendance: attRes.changes });
  } catch (err) {
    console.error('[Purge GPS Error]', err);
    res.status(500).json({ error: 'Failed to purge expired GPS coordinates.' });
  }
});

module.exports = router;
