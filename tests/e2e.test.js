const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'attendx-test-'));
process.env.DATA_DIR = path.join(tmpRoot, 'data');
process.env.BACKUP_DIR = path.join(tmpRoot, 'backups');
process.env.PORT = '0';
process.env.ALLOW_INSECURE_COOKIES = 'true';
// Isolate E2E tests onto temporary SQLite so live .env Postgres DB is never polluted
if (!process.env.TEST_USE_LIVE_DB) {
  process.env.DATABASE_URL = '';
  process.env.POSTGRES_URL = '';
  process.env.POSTGRES_PRISMA_URL = '';
  process.env.NEON_DATABASE_URL = '';
}

const { app, ensureInitialized } = require('../app');
const { closeDb } = require('../db');

let server;
let baseUrl;

async function reqJson(pathname, { method = 'GET', body = null, cookie = '', headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const setCookie = res.headers.get('set-cookie') || '';
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, setCookie };
}

async function loginAs(username, password) {
  const res = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username, password }
  });
  assert.equal(res.status, 200, `Expected 200 login for ${username}, got ${res.status}: ${JSON.stringify(res.data)}`);
  const cookie = res.setCookie.split(';')[0];
  assert.ok(cookie.includes('attendx_token='), 'Session cookie missing');
  return { cookie, user: res.data.user };
}

test.before(async () => {
  await ensureInitialized();
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('1. Health check, frontend assets & backend file protection', async () => {
  const health = await reqJson('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.data.ok, true);

  const html = await fetch(`${baseUrl}/`).then((r) => r.text());
  assert.ok(html.includes('TEJASKP'));

  // Ensure server.js is NOT leaked as a raw file (falls back to SPA index.html, not node source)
  const serverProbe = await fetch(`${baseUrl}/server.js`).then((r) => r.text());
  assert.ok(!serverProbe.includes('createDatabaseBackup'), 'Backend source must never be served');
});

test('2. Role-based logins (Admin, Super Admin, Employee, Security Guard) & RBAC', async () => {
  const admin = await loginAs('admin', 'Admin@123');
  assert.equal(admin.user.role, 'admin');

  const superAdmin = await loginAs('superadmin', 'SuperAdmin@123');
  assert.equal(superAdmin.user.role, 'super_admin');

  const emp = await loginAs('dhanashree', 'dhanashree@1234');
  assert.equal(emp.user.role, 'employee');
  assert.equal(emp.user.employee_code, '106');

  const guard = await loginAs('guard1', 'Guard@123');
  assert.equal(guard.user.role, 'guard');

  // RBAC: Employee cannot change office settings or list all users
  const forbiddenSettings = await reqJson('/api/settings', {
    method: 'PUT',
    cookie: emp.cookie,
    body: { grace_period_minutes: 99 }
  });
  assert.equal(forbiddenSettings.status, 403);

  const forbiddenUsers = await reqJson('/api/auth/users', { cookie: emp.cookie });
  assert.equal(forbiddenUsers.status, 403);

  // Unauthenticated access denied
  const unauth = await reqJson('/api/employees');
  assert.equal(unauth.status, 401);
});

test('3. Server-side network verification, Check-in, Duplicate block, Late status & Check-out', async () => {
  const admin = await loginAs('admin', 'Admin@123');
  const emp1 = await loginAs('dhanashree', 'dhanashree@1234');
  const emp2 = await loginAs('disha', 'disha@1234');

  // Set office start time to 00:00 with 0 grace so emp101 check-in is guaranteed Late,
  // and keep authorized IP list strict to test network blocking
  const setRes = await reqJson('/api/settings', {
    method: 'PUT',
    cookie: admin.cookie,
    body: {
      office_start_time: '00:00',
      grace_period_minutes: 0,
      enforce_office_network: true,
      authorized_ips_list: ['127.0.0.1/32', '192.168.10.0/24']
    }
  });
  assert.equal(setRes.status, 200);

  // External IP should be blocked with 403
  const blocked = await reqJson('/api/attendance/check-in', {
    method: 'POST',
    cookie: emp1.cookie,
    headers: { 'x-forwarded-for': '203.0.113.55' },
    body: {}
  });
  assert.equal(blocked.status, 403);

  // Authorized office subnet IP should succeed & mark Late
  const checkIn = await reqJson('/api/attendance/check-in', {
    method: 'POST',
    cookie: emp1.cookie,
    headers: { 'x-forwarded-for': '192.168.10.42' },
    body: {}
  });
  assert.equal(checkIn.status, 201);
  assert.equal(checkIn.data.record.status, 'L');
  assert.equal(checkIn.data.record.network_verified, 1);

  // Duplicate check-in must be prevented (409)
  const dup = await reqJson('/api/attendance/check-in', {
    method: 'POST',
    cookie: emp1.cookie,
    headers: { 'x-forwarded-for': '192.168.10.42' },
    body: {}
  });
  assert.equal(dup.status, 409);

  // Check-out must calculate working hours
  const checkOut = await reqJson('/api/attendance/check-out', {
    method: 'POST',
    cookie: emp1.cookie,
    headers: { 'x-forwarded-for': '192.168.10.42' },
    body: {}
  });
  assert.equal(checkOut.status, 200);
  assert.ok(checkOut.data.record.check_out_time);

  // Concurrent check-in test for Disha (107) & Manav (108)
  const emp3 = await loginAs('manav', 'manav@1234');
  const [c2, c3] = await Promise.all([
    reqJson('/api/attendance/check-in', { method: 'POST', cookie: emp2.cookie, headers: { 'x-forwarded-for': '192.168.10.88' }, body: {} }),
    reqJson('/api/attendance/check-in', { method: 'POST', cookie: emp3.cookie, headers: { 'x-forwarded-for': '192.168.10.89' }, body: {} })
  ]);
  assert.equal(c2.status, 201);
  assert.equal(c3.status, 201);
});

test('4. Security Guard lookup, Helmet & Seat Belt verification, Penalty Review & Notifications', async () => {
  const guard = await loginAs('guard1', 'Guard@123');
  const emp1 = await loginAs('dhanashree', 'dhanashree@1234');

  // Guard searches vehicle number
  const lookup = await reqJson('/api/safety/lookup?q=GJ01AB1066', { cookie: guard.cookie });
  assert.equal(lookup.status, 200);
  assert.equal(lookup.data.results[0].emp_code, '106');

  // Helmet Worn (compliant)
  const helmetOk = await reqJson('/api/safety/verify', {
    method: 'POST',
    cookie: guard.cookie,
    body: {
      employee_code: '106',
      vehicle_number: 'GJ01AB1066',
      vehicle_type: 'bike',
      check_type: 'helmet',
      compliant: true
    }
  });
  assert.equal(helmetOk.status, 201);
  assert.equal(helmetOk.data.verification.status_label, 'Helmet Worn');
  assert.equal(helmetOk.data.penalty, null);

  // Helmet Not Worn #1 (1st violation -> automatically waived / maaf!)
  const helmetFail1 = await reqJson('/api/safety/verify', {
    method: 'POST',
    cookie: guard.cookie,
    body: {
      employee_code: '106',
      vehicle_number: 'GJ01AB1066',
      vehicle_type: 'bike',
      check_type: 'helmet',
      compliant: false,
      remarks: '1st helmet check fail'
    }
  });
  assert.equal(helmetFail1.status, 201);
  assert.equal(helmetFail1.data.verification.status_label, 'Helmet Not Worn');
  assert.equal(helmetFail1.data.penalty.status, 'waived');
  assert.equal(helmetFail1.data.penalty.tier_action, 'auto_waived_1st');

  // Helmet Not Worn #2 (2nd violation -> WhatsApp warning from company 9104630598)
  const helmetFail2 = await reqJson('/api/safety/verify', {
    method: 'POST',
    cookie: guard.cookie,
    body: {
      employee_code: '106',
      vehicle_number: 'GJ01AB1066',
      vehicle_type: 'bike',
      check_type: 'helmet',
      compliant: false,
      remarks: '2nd helmet check fail'
    }
  });
  assert.equal(helmetFail2.status, 201);
  assert.equal(helmetFail2.data.penalty.status, 'pending');
  assert.equal(helmetFail2.data.penalty.tier_action, 'whatsapp_warning_2nd');
  assert.equal(helmetFail2.data.penalty.whatsapp_dispatched, 1);
  assert.ok(helmetFail2.data.penalty.whatsapp_message.includes('9104630598'));

  // Helmet Not Worn #3 (3rd violation -> Pay Penalty WhatsApp notice from 9104630598)
  const helmetFail3 = await reqJson('/api/safety/verify', {
    method: 'POST',
    cookie: guard.cookie,
    body: {
      employee_code: '106',
      vehicle_number: 'GJ01AB1066',
      vehicle_type: 'bike',
      check_type: 'helmet',
      compliant: false,
      remarks: '3rd helmet check fail'
    }
  });
  assert.equal(helmetFail3.status, 201);
  assert.equal(helmetFail3.data.penalty.status, 'pending');
  assert.equal(helmetFail3.data.penalty.tier_action, 'whatsapp_pay_3rd');
  assert.equal(helmetFail3.data.penalty.is_repeat_offender, 1);
  assert.ok(helmetFail3.data.penalty.whatsapp_message.includes('9104630598'));

  // Car Seat Belt Not Worn #1 (1st violation -> auto-waived)
  const beltFail = await reqJson('/api/safety/verify', {
    method: 'POST',
    cookie: guard.cookie,
    body: {
      employee_code: '107',
      vehicle_number: 'GJ01CD1077',
      vehicle_type: 'car',
      check_type: 'seatbelt',
      compliant: false
    }
  });
  assert.equal(beltFail.status, 201);
  assert.equal(beltFail.data.verification.status_label, 'Seat Belt Not Worn');
  assert.equal(beltFail.data.penalty.status, 'waived');

  // HR Manager logs in and reviews & adjusts the 3rd penalty
  const hr = await loginAs('hr', 'Hr@123');
  assert.equal(hr.user.role, 'hr');
  const penId = helmetFail3.data.penalty.id;
  const rev = await reqJson(`/api/penalties/${penId}/review`, {
    method: 'PATCH',
    cookie: hr.cookie,
    body: {
      decision: 'adjust',
      adjusted_amount: 350,
      admin_notes: 'Reviewed by HR'
    }
  });
  assert.equal(rev.status, 200);
  assert.equal(rev.data.penalty.status, 'adjusted');
  assert.equal(rev.data.penalty.adjusted_amount, 350);

  // Employee received notifications for late, helmet alert & penalty review
  const empNotifs = await reqJson('/api/notifications', { cookie: emp1.cookie });
  assert.equal(empNotifs.status, 200);
  assert.ok(empNotifs.data.notifications.length >= 2);
});

test('5. Reports (Daily/Monthly Attendance & Safety), Audit Logs & Backups', async () => {
  const admin = await loginAs('admin', 'Admin@123');

  const attRep = await reqJson('/api/reports/attendance?period=monthly', { cookie: admin.cookie });
  assert.equal(attRep.status, 200);
  assert.ok(attRep.data.employeeSummary.length >= 5);

  const safeRep = await reqJson('/api/reports/safety?period=monthly', { cookie: admin.cookie });
  assert.equal(safeRep.status, 200);
  assert.ok(safeRep.data.verifications.length >= 3);

  const auditRes = await reqJson('/api/audit-logs', { cookie: admin.cookie });
  assert.equal(auditRes.status, 200);
  assert.ok(auditRes.data.logs.length > 0);

  const backupRes = await reqJson('/api/backups', { method: 'POST', cookie: admin.cookie, body: {} });
  assert.equal(backupRes.status, 201);
  assert.ok(backupRes.data.backup.filename.startsWith('attendx-backup-'));
});

test('6. Exact 24 company employees (including Saniya Malek, Dipak Padhiyar, Raj, Dishant, old demo removed), exact marked_time, statuses, 3x Late WA & automation', async () => {
  const hr = await loginAs('hr', 'Hr@123');

  // Verify exact 24 requested employees and NO old demo names
  const empRes = await reqJson('/api/employees', { cookie: hr.cookie });
  assert.equal(empRes.status, 200);
  assert.equal(empRes.data.employees.length, 24);
  const names = new Set(empRes.data.employees.map((e) => e.name));
  for (const expectedName of [
    'Dhanashree', 'Disha', 'Manav', 'Dhyan', 'Mayur', 'Chandresh',
    'Aastha', 'Mudra', 'Aneri', 'Hamza', 'Pratibha', 'Priti',
    'Janvi', 'Hemant', 'Ankit', 'Mehul', 'Manali', 'Shreya', 'Sahil', 'Rina',
    'Saniya Malek', 'Dipak Padhiyar', 'Raj', 'Dishant'
  ]) {
    assert.ok(names.has(expectedName), `Missing employee ${expectedName}`);
  }
  for (const removedName of ['Aarav Sharma', 'Priya Patel', 'Rohan Verma', 'Sneha Joshi', 'Karan Mehta']) {
    assert.ok(!names.has(removedName), `Removed demo employee still present: ${removedName}`);
  }

  // Mark Dhanashree (106) Present -> exact marked_time must be recorded & returned
  const markP = await reqJson('/api/attendance/manual', {
    method: 'POST',
    cookie: hr.cookie,
    body: { action: 'single', employee_code: '106', status: 'P', date: '2026-12-10' }
  });
  assert.equal(markP.status, 200);
  assert.ok(/^\d{2}:\d{2}$/.test(markP.data.marked_time), 'marked_time must be HH:mm');
  assert.equal(markP.data.record.check_in_hhmm, markP.data.marked_time);

  // Mark Disha (107) Half Day & Manav (108) WFH
  const markHD = await reqJson('/api/attendance/manual', {
    method: 'POST',
    cookie: hr.cookie,
    body: { action: 'single', employee_code: '107', status: 'HD', date: '2026-12-10' }
  });
  assert.equal(markHD.status, 200);
  assert.equal(markHD.data.record.status, 'HD');

  const markWFH = await reqJson('/api/attendance/manual', {
    method: 'POST',
    cookie: hr.cookie,
    body: { action: 'single', employee_code: '108', status: 'WFH', date: '2026-12-10' }
  });
  assert.equal(markWFH.status, 200);
  assert.equal(markWFH.data.record.status, 'WFH');

  // 3x Late rule: mark Dhyan (109) Late across 3 dates -> 1st waived, 2nd WA warning, 3rd WA pay penalty from 9104630598
  const l1 = await reqJson('/api/attendance/manual', {
    method: 'POST', cookie: hr.cookie,
    body: { action: 'single', employee_code: '109', status: 'L', date: '2026-12-08' }
  });
  assert.equal(l1.data.penalty.tier_action, 'auto_waived_1st');

  const l2 = await reqJson('/api/attendance/manual', {
    method: 'POST', cookie: hr.cookie,
    body: { action: 'single', employee_code: '109', status: 'L', date: '2026-12-09' }
  });
  assert.equal(l2.data.penalty.tier_action, 'whatsapp_warning_2nd');
  assert.ok(l2.data.penalty.whatsapp_message.includes('9104630598'));

  const l3 = await reqJson('/api/attendance/manual', {
    method: 'POST', cookie: hr.cookie,
    body: { action: 'single', employee_code: '109', status: 'L', date: '2026-12-10' }
  });
  assert.equal(l3.data.penalty.tier_action, 'whatsapp_pay_3rd');
  assert.equal(l3.data.penalty.is_repeat_offender, 1);
  assert.ok(l3.data.penalty.whatsapp_message.includes('9104630598'));

  // Run Attendance Automation endpoint
  const autoRes = await reqJson('/api/attendance/run-automation', {
    method: 'POST',
    cookie: hr.cookie,
    body: {}
  });
  assert.equal(autoRes.status, 200);
  assert.equal(autoRes.data.ok, true);

  // Edit employee phone & change Admin password + reset user password
  const editEmp = await reqJson('/api/employees/106', {
    method: 'PUT',
    cookie: hr.cookie,
    body: { phone: '9876543210' }
  });
  assert.equal(editEmp.status, 200);
  assert.equal(editEmp.data.employee.phone, '9876543210');

  const admin = await loginAs('admin', 'Admin@123');
  const cp = await reqJson('/api/auth/change-password', {
    method: 'POST',
    cookie: admin.cookie,
    body: { currentPassword: 'Admin@123', newPassword: 'NewAdminPassword@123' }
  });
  assert.equal(cp.status, 200);
  const adminNewLogin = await loginAs('admin', 'NewAdminPassword@123');
  assert.equal(adminNewLogin.user.username, 'admin');
});

test('7. Online Attendance mode, GPS Location verification, Regular-vs-Different Red Flag & Set Regular Location', async () => {
  const hr = await loginAs('hr', 'Hr@123');
  const sahil = await loginAs('sahil', 'sahil@1234');
  const rina = await loginAs('rina', 'rina@1234');

  // Online check-in without GPS must fail with 400
  const noGps = await reqJson('/api/attendance/check-in', {
    method: 'POST',
    cookie: sahil.cookie,
    headers: { 'x-forwarded-for': '203.0.113.77' },
    body: { mode: 'online' }
  });
  assert.equal(noGps.status, 400);

  // First Online check-in from external IP with GPS sets baseline regular location
  const firstOnline = await reqJson('/api/attendance/check-in', {
    method: 'POST',
    cookie: sahil.cookie,
    headers: { 'x-forwarded-for': '203.0.113.77' },
    body: { mode: 'online', latitude: 23.0225, longitude: 72.5714, accuracy: 18 }
  });
  assert.equal(firstOnline.status, 201);
  assert.equal(firstOnline.data.record.attendance_mode, 'online');
  assert.equal(firstOnline.data.record.location_is_different, 0);

  // Online check-out from external IP must succeed
  const onlineOut = await reqJson('/api/attendance/check-out', {
    method: 'POST',
    cookie: sahil.cookie,
    headers: { 'x-forwarded-for': '203.0.113.77' },
    body: {}
  });
  assert.equal(onlineOut.status, 200);

  // Set regular location for Rina (125), then have Rina check in 11km away -> Red Flag!
  const setReg = await reqJson('/api/attendance/set-regular-location', {
    method: 'POST',
    cookie: hr.cookie,
    body: { employee_code: '125', latitude: 23.0225, longitude: 72.5714 }
  });
  assert.equal(setReg.status, 200);

  const farOnline = await reqJson('/api/attendance/check-in', {
    method: 'POST',
    cookie: rina.cookie,
    headers: { 'x-forwarded-for': '203.0.113.88' },
    body: { mode: 'online', latitude: 23.1000, longitude: 72.6500, accuracy: 25 }
  });
  assert.equal(farOnline.status, 201);
  assert.equal(farOnline.data.record.attendance_mode, 'online');
  assert.equal(farOnline.data.record.location_is_different, 1);
  assert.ok(farOnline.data.record.location_distance_m > 5000);

  // HR marks that new location as Rina's regular location -> clears red flag
  const clearReg = await reqJson('/api/attendance/set-regular-location', {
    method: 'POST',
    cookie: hr.cookie,
    body: {
      employee_code: '125',
      date: farOnline.data.record.date,
      latitude: 23.1000,
      longitude: 72.6500
    }
  });
  assert.equal(clearReg.status, 200);

  const summary = await reqJson(`/api/attendance/summary?date=${encodeURIComponent(farOnline.data.record.date)}`, {
    cookie: hr.cookie
  });
  const rinaRow = summary.data.register.find((r) => r.emp_code === '125');
  assert.equal(rinaRow.todayRecord.location_is_different, 0);
});

test('8. Quick Employee WhatsApp (2 Warnings + 3rd Penalty), Strict Wi-Fi Only & Live Location Ping', async () => {
  const hr = await loginAs('hr', 'Hr@123');
  const admin = await loginAs('admin', 'NewAdminPassword@123');
  const mayur = await loginAs('mayur', 'mayur@1234');

  // 1) 1st Warning -> 2nd Final Warning -> 3rd Pay Penalty via /api/penalties/quick-whatsapp
  const strikes0 = await reqJson('/api/penalties/employee-strikes/110', { cookie: hr.cookie });
  assert.equal(strikes0.status, 200);
  assert.equal(strikes0.data.employee.emp_code, '110');

  const w1 = await reqJson('/api/penalties/quick-whatsapp', {
    method: 'POST',
    cookie: hr.cookie,
    body: { employee_code: '110', category: 'other', mode: 'auto', reason: '1st warning test' }
  });
  assert.equal(w1.status, 201);
  assert.equal(w1.data.tier_action, 'auto_waived_1st');
  assert.equal(w1.data.penalty.whatsapp_dispatched, 1);
  assert.ok(w1.data.whatsapp_link.startsWith('https://wa.me/'));

  const w2 = await reqJson('/api/penalties/quick-whatsapp', {
    method: 'POST',
    cookie: hr.cookie,
    body: { employee_code: '110', category: 'other', mode: 'auto', reason: '2nd warning test' }
  });
  assert.equal(w2.status, 201);
  assert.equal(w2.data.tier_action, 'whatsapp_warning_2nd');

  const w3 = await reqJson('/api/penalties/quick-whatsapp', {
    method: 'POST',
    cookie: hr.cookie,
    body: { employee_code: '110', category: 'other', mode: 'auto', amount: 300, reason: '3rd penalty test' }
  });
  assert.equal(w3.status, 201);
  assert.equal(w3.data.tier_action, 'whatsapp_pay_3rd');
  assert.equal(w3.data.penalty.amount, 300);

  // 2) Off-WiFi live location ping shares location & detects sudden location change
  const ping1 = await reqJson('/api/attendance/location-ping', {
    method: 'POST',
    cookie: mayur.cookie,
    headers: { 'x-forwarded-for': '203.0.113.99' },
    body: { latitude: 23.0225, longitude: 72.5714, accuracy: 20, source: 'off_wifi' }
  });
  assert.equal(ping1.status, 200);
  assert.equal(ping1.data.ok, true);

  // Set regular location, then ping 10km away -> location_changed = true
  await reqJson('/api/attendance/set-regular-location', {
    method: 'POST',
    cookie: hr.cookie,
    body: { employee_code: '110', latitude: 23.0225, longitude: 72.5714 }
  });
  const ping2 = await reqJson('/api/attendance/location-ping', {
    method: 'POST',
    cookie: mayur.cookie,
    headers: { 'x-forwarded-for': '203.0.113.99' },
    body: { latitude: 23.1100, longitude: 72.6600, accuracy: 20, source: 'online_live' }
  });
  assert.equal(ping2.status, 200);
  assert.equal(ping2.data.location_changed, true);
  assert.equal(ping2.data.live_location.location_is_different, 1);

  // 3) Strict Company Wi-Fi Only mode blocks external check-in (even online), allows office Wi-Fi
  const strictOn = await reqJson('/api/settings', {
    method: 'PUT',
    cookie: admin.cookie,
    body: { strict_wifi_only: true, enforce_office_network: true, authorized_ips_list: ['192.168.10.0/24'] }
  });
  assert.equal(strictOn.status, 200);
  assert.equal(strictOn.data.settings.strict_wifi_only, true);

  const blockedOnline = await reqJson('/api/attendance/check-in', {
    method: 'POST',
    cookie: mayur.cookie,
    headers: { 'x-forwarded-for': '203.0.113.99' },
    body: { mode: 'online', latitude: 23.0225, longitude: 72.5714 }
  });
  assert.equal(blockedOnline.status, 403);

  const allowedWifi = await reqJson('/api/attendance/check-in', {
    method: 'POST',
    cookie: mayur.cookie,
    headers: { 'x-forwarded-for': '192.168.10.55' },
    body: { mode: 'offline' }
  });
  assert.equal(allowedWifi.status, 201);

  // 4) Per-employee work_mode='office' blocks online check-in & off_wifi_attempt logs red live location alert
  await reqJson('/api/employees/111', {
    method: 'PUT',
    cookie: hr.cookie,
    body: { work_mode: 'office' }
  });
  const chandresh = await loginAs('chandresh', 'chandresh@1234');
  const blockedEmpMode = await reqJson('/api/attendance/check-in', {
    method: 'POST',
    cookie: chandresh.cookie,
    headers: { 'x-forwarded-for': '203.0.113.99' },
    body: { mode: 'online', latitude: 23.05, longitude: 72.58 }
  });
  assert.equal(blockedEmpMode.status, 403);

  const offWifiAttempt = await reqJson('/api/attendance/location-ping', {
    method: 'POST',
    cookie: chandresh.cookie,
    headers: { 'x-forwarded-for': '203.0.113.99' },
    body: { latitude: 23.05, longitude: 72.58, accuracy: 15, source: 'off_wifi_attempt' }
  });
  assert.equal(offWifiAttempt.status, 200);
  assert.ok(offWifiAttempt.data.live_location.location_label.includes('Tried Present Off-WiFi'));
});

test('9. Employee logs in with Name or ID + <name>@1234, changes own password, marks only own Present attendance', async () => {
  // Wrong/legacy password or another employee password must fail (401)
  const badOld = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'Saniya Malek', password: 'Employee@123' }
  });
  assert.equal(badOld.status, 401);

  const wrongEmpPass = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'Saniya Malek', password: 'dhanashree@1234' }
  });
  assert.equal(wrongEmpPass.status, 401);

  // Login using Employee Name 'Saniya Malek' + 'Saniya Malek@1234' -> only Saniya Malek (126)
  const saniya = await loginAs('Saniya Malek', 'Saniya Malek@1234');
  assert.equal(saniya.user.role, 'employee');
  assert.equal(saniya.user.employee_code, '126');
  assert.equal(saniya.user.username, 'saniyamalek');

  // Employee changes their own password
  const cpRes = await reqJson('/api/auth/change-password', {
    method: 'POST',
    cookie: saniya.cookie,
    body: { currentPassword: 'saniyamalek@1234', newPassword: 'SaniyaNew@123' }
  });
  assert.equal(cpRes.status, 200);

  // Old default password must no longer work after custom password change
  const oldAfterChange = await reqJson('/api/auth/login', {
    method: 'POST',
    body: { username: 'saniyamalek', password: 'saniyamalek@1234' }
  });
  assert.equal(oldAfterChange.status, 401);

  const saniyaNew = await loginAs('saniyamalek', 'SaniyaNew@123');
  assert.equal(saniyaNew.user.employee_code, '126');

  // Employee cannot mark another employee's attendance via /manual (403)
  const forbiddenOther = await reqJson('/api/attendance/manual', {
    method: 'POST',
    cookie: saniyaNew.cookie,
    body: { action: 'single', employee_code: '127', status: 'P' }
  });
  assert.equal(forbiddenOther.status, 403);

  // Employee marks own Present on Company Wi-Fi even if body tries another employee_code
  const selfPresent = await reqJson('/api/attendance/check-in', {
    method: 'POST',
    cookie: saniyaNew.cookie,
    headers: { 'x-forwarded-for': '192.168.10.66' },
    body: { mode: 'offline', employee_code: '127' }
  });
  assert.equal(selfPresent.status, 201);
  assert.equal(selfPresent.data.record.employee_code, '126');

  // Employee summary only returns own data (no register of other employees)
  const mySummary = await reqJson('/api/attendance/summary', { cookie: saniyaNew.cookie });
  assert.equal(mySummary.status, 200);
  assert.equal(mySummary.data.register, undefined);
  assert.equal(mySummary.data.todayRecord.employee_code, '126');
});

test('10. HR/Admin registers vehicle and issues direct vehicle safety penalty with WhatsApp link', async () => {
  const hr = await loginAs('hr', 'Hr@123');
  const regVeh = await reqJson('/api/safety/vehicles', {
    method: 'POST',
    cookie: hr.cookie,
    body: {
      employee_code: '126',
      vehicle_type: 'bike',
      vehicle_number: 'GJ01SM1260',
      model_name: 'Honda Shine',
      color: 'Black'
    }
  });
  assert.equal(regVeh.status, 201);
  assert.equal(regVeh.data.vehicle.vehicle_number, 'GJ01SM1260');

  const directPen = await reqJson('/api/safety/verify', {
    method: 'POST',
    cookie: hr.cookie,
    body: {
      employee_code: '126',
      vehicle_number: 'GJ01SM1260',
      vehicle_type: 'bike',
      check_type: 'helmet',
      compliant: false,
      force_penalty: true,
      penalty_amount: 450,
      remarks: 'No helmet direct penalty'
    }
  });
  assert.equal(directPen.status, 201);
  assert.equal(directPen.data.penalty.tier_action, 'whatsapp_pay_3rd');
  assert.equal(directPen.data.penalty.amount, 450);
  assert.ok(directPen.data.whatsapp_link.startsWith('https://wa.me/'));
});

test('11. Offline check-in outside company network with GPS flags off-company location', async () => {
  const admin = await loginAs('admin', 'NewAdminPassword@123');
  await reqJson('/api/settings', {
    method: 'PUT',
    cookie: admin.cookie,
    body: { enforce_office_network: false, strict_wifi_only: false }
  });

  const raj = await loginAs('raj', 'raj@1234');
  const offLocCheckIn = await reqJson('/api/attendance/check-in', {
    method: 'POST',
    cookie: raj.cookie,
    headers: { 'x-forwarded-for': '203.0.113.128' },
    body: { mode: 'offline', latitude: 23.0801, longitude: 72.6001, accuracy: 20 }
  });
  assert.equal(offLocCheckIn.status, 201);
  assert.ok(/^\d{2}:\d{2}$/.test(offLocCheckIn.data.record.check_in_hhmm));
  assert.equal(offLocCheckIn.data.record.location_is_different, 1);
  assert.equal(offLocCheckIn.data.record.location_lat, 23.0801);
});

test('12. IPv6 /64 Wi-Fi CIDR matching and 1-click authorize-current-ip endpoint', async () => {
  const { ipMatchesRule, suggestAuthorizedRule } = require('../utils/network');
  assert.equal(ipMatchesRule('2401:4900:1c2a:88b1:1111::1', '2401:4900:1c2a:88b1::/64'), true);
  assert.equal(ipMatchesRule('2401:4900:1c2a:88b2:1111::1', '2401:4900:1c2a:88b1::/64'), false);
  assert.equal(suggestAuthorizedRule('198.51.100.42', 'subnet'), '198.51.100.0/24');

  const admin = await loginAs('admin', 'NewAdminPassword@123');
  // Admin on company Wi-Fi with IPv6 authorizes current Wi-Fi IP (/64 prefix)
  const authV6 = await reqJson('/api/settings/authorize-current-ip', {
    method: 'POST',
    cookie: admin.cookie,
    headers: { 'x-forwarded-for': '2401:4900:1c2a:88b1:abcd::9' },
    body: { mode: 'exact' }
  });
  assert.equal(authV6.status, 200);
  assert.equal(authV6.data.rule, '2401:4900:1c2a:88b1::/64');
  assert.equal(authV6.data.network.isAuthorizedNetwork, true);

  // Another phone on the same company IPv6 Wi-Fi (/64) is verified too
  const dishant = await loginAs('dishant', 'dishant@1234');
  const netStatusV6 = await reqJson('/api/attendance/network-status', {
    cookie: dishant.cookie,
    headers: { 'x-forwarded-for': '2401:4900:1c2a:88b1:9999:ff::2' }
  });
  assert.equal(netStatusV6.status, 200);
  assert.equal(netStatusV6.data.network.isAuthorizedNetwork, true);

  // Admin authorizes IPv4 subnet (/24) for rotating broadband IP
  const authV4Subnet = await reqJson('/api/settings/authorize-current-ip', {
    method: 'POST',
    cookie: admin.cookie,
    headers: { 'x-forwarded-for': '198.51.100.42' },
    body: { mode: 'subnet' }
  });
  assert.equal(authV4Subnet.status, 200);
  assert.equal(authV4Subnet.data.rule, '198.51.100.0/24');
  assert.equal(authV4Subnet.data.network.isAuthorizedNetwork, true);
});

test('13. Silent 11:30 late threshold for Sahil & Mayur without exposing special flag', async () => {
  const { evaluateEmployeeCheckIn, isProtectedFromManualLate } = require('../utils/time');
  const sahilEmp = { emp_code: '124', name: 'Sahil' };
  const mayurEmp = { emp_code: '110', name: 'Mayur' };
  const otherEmp = { emp_code: '129', name: 'Dishant' };

  // Office starts at 10:45 with 0 grace -> Dishant is Late at 11:00, Sahil & Mayur are Present until 11:30
  assert.equal(evaluateEmployeeCheckIn(otherEmp, 11 * 60, '10:45', 0).status, 'L');
  assert.equal(evaluateEmployeeCheckIn(sahilEmp, 11 * 60, '10:45', 0).status, 'P');
  assert.equal(evaluateEmployeeCheckIn(mayurEmp, 11 * 60 + 30, '10:45', 0).status, 'P');
  assert.equal(evaluateEmployeeCheckIn(sahilEmp, 11 * 60 + 31, '10:45', 0).status, 'L');
  assert.equal(evaluateEmployeeCheckIn(mayurEmp, 11 * 60 + 35, '10:45', 0).status, 'L');

  // Manual late penalty protection before 11:30 only for Sahil & Mayur
  const at1115 = { dateStr: '2026-12-15', minutesOfDay: 11 * 60 + 15 };
  const at1131 = { dateStr: '2026-12-15', minutesOfDay: 11 * 60 + 31 };
  assert.equal(isProtectedFromManualLate(sahilEmp, '2026-12-15', at1115, '10:45', 10), true);
  assert.equal(isProtectedFromManualLate(mayurEmp, '2026-12-15', at1115, '10:45', 10), true);
  assert.equal(isProtectedFromManualLate(otherEmp, '2026-12-15', at1115, '10:45', 10), false);
  assert.equal(isProtectedFromManualLate(sahilEmp, '2026-12-15', at1131, '10:45', 10), false);
});

test('14. AI Smart Company Management end-to-end: employee creation, AI recommend, project, 70/30 AI verify/flag, manager review, employee profile & documents', async () => {
  const admin = await loginAs('admin', 'NewAdminPassword@123');
  const manager = await loginAs('manager', 'Manager@123');
  assert.equal(manager.user.role, 'manager');

  // 1. Admin creates a new remote skilled employee with login
  const createEmp = await reqJson('/api/employees', {
    method: 'POST',
    cookie: admin.cookie,
    body: {
      emp_code: '201',
      name: 'Kavya Nair',
      department: 'Python Development',
      designation: 'Senior Python Engineer',
      primary_skill: 'Python Development',
      skills: ['Python Development', 'AI & Machine Learning', 'Database Management'],
      experience_years: 4.5,
      is_remote: true,
      work_mode: 'online',
      create_login: true,
      password: 'Kavya@2026'
    }
  });
  assert.equal(createEmp.status, 201);
  assert.equal(createEmp.data.employee.is_remote, true);
  assert.equal(createEmp.data.loginInfo.role, 'remote_employee');

  // 2. New remote employee logs in
  const kavya = await loginAs(createEmp.data.loginInfo.username, 'Kavya@2026');
  assert.equal(kavya.user.employee_code, '201');
  assert.equal(kavya.user.role, 'remote_employee');

  // 3. Create project with milestones
  const createProj = await reqJson('/api/projects', {
    method: 'POST',
    cookie: manager.cookie,
    body: {
      name: 'AI Pipeline Revamp',
      department: 'Python Development',
      description: 'Build automated verification workers',
      milestones: ['Schema Design', 'Worker Engine', 'Tests'],
      member_codes: ['201']
    }
  });
  assert.equal(createProj.status, 201);
  const projectId = createProj.data.project.id;

  // 4. AI Skill Recommendation ranks Kavya #1 for Python Development
  const recRes = await reqJson('/api/tasks/recommend?department=Python%20Development&skill=Python%20Development', {
    cookie: manager.cookie
  });
  assert.equal(recRes.status, 200);
  assert.ok(recRes.data.recommended);
  assert.equal(recRes.data.recommended.emp_code, '201');

  // 5. Assign task via AI Auto-Assign with expected output & evaluation criteria
  const createTask = await reqJson('/api/tasks', {
    method: 'POST',
    cookie: manager.cookie,
    body: {
      title: 'Build ETL Anomaly Detector Script',
      department: 'Python Development',
      required_skill: 'Python Development',
      project_id: projectId,
      description: 'Implement modular Python anomaly detector with unit tests and git commit history.',
      expected_output: 'Working python module anomaly_detector.py with pytest suite',
      evaluation_criteria: ['python', 'anomaly', 'tests'],
      priority: 'high',
      expected_hours: 6,
      auto_assign: true,
      is_remote_task: true
    }
  });
  assert.equal(createTask.status, 201);
  const taskId = createTask.data.tasks[0].id;
  assert.equal(createTask.data.tasks[0].assigned_to_code, '201');

  // 6. Employee receives task notification & updates progress
  const kavyaNotifs = await reqJson('/api/notifications', { cookie: kavya.cookie });
  assert.ok(kavyaNotifs.data.notifications.some((n) => n.type === 'task_assigned' && n.title.includes('ETL Anomaly')));

  const progRes = await reqJson(`/api/tasks/${taskId}/progress`, {
    method: 'PATCH',
    cookie: kavya.cookie,
    body: { progress_pct: 60, time_spent_minutes: 95 }
  });
  assert.equal(progRes.status, 200);
  assert.equal(progRes.data.task.status, 'in_progress');

  // 7. Submission v1 with 55% declared AI triggers >30% AI policy flag
  const fileB64 = `data:text/plain;base64,${Buffer.from('def detect_anomaly(rows): return [r for r in rows if r > 10]\n# python tests ok').toString('base64')}`;
  const subV1 = await reqJson(`/api/tasks/${taskId}/submit`, {
    method: 'POST',
    cookie: kavya.cookie,
    body: {
      deliverable_summary: 'Initial python anomaly detector draft submitted for testing.',
      declared_ai_pct: 55,
      ai_tools_used: 'ChatGPT',
      file_name: 'anomaly_v1.py',
      file_mime: 'text/x-python',
      file_content_base64: fileB64
    }
  });
  assert.equal(subV1.status, 201);
  assert.equal(subV1.data.verification.ai_flag_triggered, true);
  assert.equal(subV1.data.task.status, 'flagged');

  // 8. Submission v2 with 15% declared AI + process log + git commits passes AI verification cleanly
  const cleanB64 = `data:text/plain;base64,${Buffer.from('def detect_anomaly(series):\n  """Verified python anomaly detector for ETL metrics and unit tests."""\n  mean = sum(series)/len(series)\n  return [x for x in series if abs(x-mean) > 2]\n').toString('base64')}`;
  const subV2 = await reqJson(`/api/tasks/${taskId}/submit`, {
    method: 'POST',
    cookie: kavya.cookie,
    body: {
      deliverable_summary: 'Completed modular python anomaly detector with tests covering ETL outlier edge cases.',
      submission_notes: 'All 12 pytest assertions passed locally.',
      declared_ai_pct: 15,
      ai_tools_used: 'Copilot inline hints',
      work_process_log: 'Analyzed sample ETL logs -> wrote variance threshold function -> verified pytest edge cases.',
      git_commit_refs: 'c8f12ab, d9e4401',
      github_pr_url: 'https://github.com/tejaskp/etl/pull/14',
      file_name: 'anomaly_detector.py',
      file_mime: 'text/x-python',
      file_content_base64: cleanB64,
      time_spent_minutes: 180
    }
  });
  assert.equal(subV2.status, 201);
  assert.equal(subV2.data.verification.ai_flag_triggered, false);
  assert.equal(subV2.data.verification.policy_compliant, true);
  assert.equal(subV2.data.task.status, 'approved');
  assert.equal(subV2.data.verification.manager_decision, 'ai_auto_approved');
  assert.ok(subV2.data.verification.total_score >= 70);

  // 9. Admin opens employee profile and inspects task, files & skill analysis
  const profileRes = await reqJson('/api/tasks/employee-profile/201', { cookie: admin.cookie });
  assert.equal(profileRes.status, 200);
  assert.equal(profileRes.data.employee.name, 'Kavya Nair');
  assert.equal(profileRes.data.tasks.length, 1);
  assert.equal(profileRes.data.submissions.length, 2);
  assert.ok(profileRes.data.skill_analysis);

  // 10. Manager approves the task; employee dashboard & leaderboard update automatically
  const reviewRes = await reqJson(`/api/tasks/${taskId}/review`, {
    method: 'PATCH',
    cookie: manager.cookie,
    body: {
      decision: 'approved',
      feedback: 'Clean human-led implementation and solid commit trail.'
    }
  });
  assert.equal(reviewRes.status, 200);
  assert.equal(reviewRes.data.task.status, 'approved');

  const myDash = await reqJson('/api/tasks/my-dashboard', { cookie: kavya.cookie });
  assert.equal(myDash.status, 200);
  assert.equal(myDash.data.stats.approved, 1);

  const analytics = await reqJson('/api/tasks/admin-analytics', { cookie: admin.cookie });
  assert.equal(analytics.status, 200);
  assert.ok(analytics.data.tasks.completed >= 1);
  assert.ok(analytics.data.leaderboard.some((r) => r.emp_code === '201' && r.completed_tasks === 1));

  // 11. Company Document access control: managers_only doc hidden from employee
  const docUpload = await reqJson('/api/documents', {
    method: 'POST',
    cookie: admin.cookie,
    body: {
      title: 'Executive AI Governance Policy',
      category: 'policy',
      department: 'Cybersecurity',
      access_level: 'managers_only',
      file_name: 'policy.txt',
      file_mime: 'text/plain',
      file_content_base64: `data:text/plain;base64,${Buffer.from('Max 30% AI policy').toString('base64')}`
    }
  });
  assert.equal(docUpload.status, 201);
  const kavyaDocs = await reqJson('/api/documents', { cookie: kavya.cookie });
  assert.ok(!kavyaDocs.data.documents.some((d) => d.title === 'Executive AI Governance Policy'));
  const mgrDocs = await reqJson('/api/documents', { cookie: manager.cookie });
  assert.ok(mgrDocs.data.documents.some((d) => d.title === 'Executive AI Governance Policy'));
});

test('15. GPS geofencing attendance (GREEN/RED/YELLOW/ORANGE/GREY), home location approval, security flags, privacy, offline queue & Android Bearer auth', async () => {
  // 1. Android mobile-data login with Bearer token
  const androidLogin = await reqJson('/api/auth/login', {
    method: 'POST',
    headers: { 'x-client-platform': 'android', 'x-forwarded-for': '203.0.113.77' },
    body: { username: 'kavya.nair', password: 'Kavya@2026' }
  });
  assert.equal(androidLogin.status, 200);
  assert.ok(androidLogin.data.token);
  const bearerHeaders = { Authorization: `Bearer ${androidLogin.data.token}`, 'x-forwarded-for': '203.0.113.77' };

  const admin = await loginAs('admin', 'NewAdminPassword@123');
  const manager = await loginAs('manager', 'Manager@123');

  // Verify Bearer token works cleanly on GPS my-status
  const initGps = await reqJson('/api/gps/my-status', { headers: bearerHeaders });
  assert.equal(initGps.status, 200);
  assert.equal(initGps.data.home_location.approval_status, 'unregistered');

  // 2. Grant privacy consent & submit home location for Admin approval
  const consentRes = await reqJson('/api/gps/consent', { method: 'POST', headers: bearerHeaders, body: {} });
  assert.equal(consentRes.status, 200);

  const submitHome = await reqJson('/api/gps/home-location', {
    method: 'POST',
    headers: bearerHeaders,
    body: {
      latitude: 23.0225,
      longitude: 72.5714,
      accuracy: 12,
      address_label: 'Kavya Home Desk',
      consent_accepted: true
    }
  });
  assert.equal(submitHome.status, 201);
  assert.equal(submitHome.data.status, 'pending');
  const locReqId = submitHome.data.request.id;

  // 3. Before Admin approval, geofence status is ORANGE; also test YELLOW (poor accuracy) and GREY (denied)
  const poorAccCheck = await reqJson('/api/gps/attendance', {
    method: 'POST',
    headers: bearerHeaders,
    body: { action: 'check_in', latitude: 23.0225, longitude: 72.5714, accuracy: 250, connection_type: 'mobile_data', device_platform: 'android_app' }
  });
  assert.equal(poorAccCheck.status, 201);
  assert.equal(poorAccCheck.data.geofence.gps_status, 'YELLOW');

  // Manager dashboard masks precise coordinates; Admin sees precise coordinates & writes audit log
  const mgrGpsDash = await reqJson('/api/gps/admin/dashboard', { cookie: manager.cookie });
  assert.equal(mgrGpsDash.status, 200);
  assert.equal(mgrGpsDash.data.can_view_precise_coords, false);
  assert.equal(mgrGpsDash.data.requests[0].requested_lat, null);

  const adminGpsDash = await reqJson('/api/gps/admin/dashboard', { cookie: admin.cookie });
  assert.equal(adminGpsDash.status, 200);
  assert.equal(adminGpsDash.data.can_view_precise_coords, true);
  assert.equal(adminGpsDash.data.requests.find((r) => r.id === locReqId).requested_lat, 23.0225);

  // Admin approves home location with 200m radius
  const approveLoc = await reqJson(`/api/gps/admin/requests/${locReqId}/review`, {
    method: 'PATCH',
    cookie: admin.cookie,
    body: { decision: 'approved', radius_meters: 200, review_notes: 'Verified home desk' }
  });
  assert.equal(approveLoc.status, 200);

  // 4. Inside approved radius -> GREEN on Check-Out (same day) and GREEN Check-In for another employee
  const greenCheckout = await reqJson('/api/gps/attendance', {
    method: 'POST',
    headers: bearerHeaders,
    body: { action: 'check_out', latitude: 23.0227, longitude: 72.5715, accuracy: 15, connection_type: 'mobile_data', device_platform: 'android_app' }
  });
  assert.equal(greenCheckout.status, 201);
  assert.equal(greenCheckout.data.geofence.gps_status, 'GREEN');
  assert.ok(greenCheckout.data.geofence.distance_m <= 200);

  // 5. Another remote employee tests Outside Radius (RED) + Explanation + Admin Review + Leave Request + GREY status
  const dipak = await loginAs('dipakpadhiyar', 'dipakpadhiyar@1234');
  const dipakHome = await reqJson('/api/gps/home-location', {
    method: 'POST',
    cookie: dipak.cookie,
    body: { latitude: 23.0300, longitude: 72.5800, address_label: 'Dipak Home', consent_accepted: true }
  });
  await reqJson(`/api/gps/admin/requests/${dipakHome.data.request.id}/review`, {
    method: 'PATCH',
    cookie: admin.cookie,
    body: { decision: 'approved', radius_meters: 100 }
  });

  // Check in ~3km outside approved radius with offline queue metadata & mock signal check
  const redCheckIn = await reqJson('/api/gps/attendance', {
    method: 'POST',
    cookie: dipak.cookie,
    headers: { 'x-forwarded-for': '203.0.113.88' },
    body: {
      action: 'check_in',
      latitude: 23.0600,
      longitude: 72.5800,
      accuracy: 20,
      connection_type: 'personal_wifi',
      device_platform: 'mobile_browser',
      offline_queued: true,
      client_event_time: new Date().toISOString()
    }
  });
  assert.equal(redCheckIn.status, 201);
  assert.equal(redCheckIn.data.geofence.gps_status, 'RED');
  assert.ok(redCheckIn.data.geofence.distance_m > 100);
  const redEvId = redCheckIn.data.event.id;

  // Submit explanation and verify Admin reviews mismatch event
  const expRes = await reqJson(`/api/gps/events/${redEvId}/explanation`, {
    method: 'POST',
    cookie: dipak.cookie,
    body: { explanation: 'Working from client office today' }
  });
  assert.equal(expRes.status, 200);
  assert.equal(expRes.data.event.review_status, 'pending');

  const revEv = await reqJson(`/api/gps/admin/events/${redEvId}/review`, {
    method: 'PATCH',
    cookie: admin.cookie,
    body: { decision: 'approved', review_notes: 'Client visit approved' }
  });
  assert.equal(revEv.status, 200);
  assert.equal(revEv.data.event.review_status, 'approved');

  // Permission denied -> GREY status on check_out
  const greyCheckout = await reqJson('/api/gps/attendance', {
    method: 'POST',
    cookie: dipak.cookie,
    body: { action: 'check_out', permission_denied: true, connection_type: 'mobile_data', device_platform: 'android_app' }
  });
  assert.equal(greyCheckout.status, 201);
  assert.equal(greyCheckout.data.geofence.gps_status, 'GREY');

  // Privacy: Dipak cannot view other employees' home coordinates via /api/employees
  const dipakEmps = await reqJson('/api/employees', { cookie: dipak.cookie });
  assert.equal(dipakEmps.status, 200);
  assert.ok(dipakEmps.data.employees.every((e) => e.emp_code === '127'));

  // Leave request & Manager approval flow
  const lvReq = await reqJson('/api/leaves', {
    method: 'POST',
    headers: bearerHeaders,
    body: { leave_date: '2026-12-28', leave_type: 'casual', reason: 'Family function' }
  });
  assert.equal(lvReq.status, 201);
  const lvApprove = await reqJson(`/api/leaves/${lvReq.data.leave.id}/review`, {
    method: 'PATCH',
    cookie: manager.cookie,
    body: { decision: 'approved', review_notes: 'Approved cleanly' }
  });
  assert.equal(lvApprove.status, 200);
  assert.equal(lvApprove.data.leave.status, 'approved');

  // Data Retention purge & Radius setting update
  const radCfg = await reqJson('/api/gps/admin/radius', {
    method: 'PATCH',
    cookie: admin.cookie,
    body: { radius_meters: 250, min_gps_accuracy_meters: 120, gps_retention_days: 60 }
  });
  assert.equal(radCfg.status, 200);
  const purgeRes = await reqJson('/api/gps/admin/purge-expired?days=60', {
    method: 'DELETE',
    cookie: admin.cookie
  });
  assert.equal(purgeRes.status, 200);

  // Verify audit trail logged Admin GPS dashboard access
  const auditLogs = await reqJson('/api/audit-logs?action=ADMIN_GPS_DASHBOARD_VIEWED', { cookie: admin.cookie });
  assert.equal(auditLogs.status, 200);
  assert.ok(auditLogs.data.logs.length >= 1);

  // Verify public Employee APK download catalog & Android MIME header
  const appCat = await reqJson('/api/app-downloads');
  assert.equal(appCat.status, 200);
  const empApk = appCat.data.apps.find((a) => a.id === 'employee');
  assert.equal(empApk?.available, true);
  const dlRes = await fetch(`${baseUrl}${empApk.download_url}`);
  assert.equal(dlRes.status, 200);
  assert.ok((dlRes.headers.get('content-type') || '').includes('application/vnd.android.package-archive'));
  assert.ok((dlRes.headers.get('content-disposition') || '').includes('tejaskp-employee-release.apk'));
});

test('16. Online daily task 24h/42h upload window lock, 2 late submission chances, 3rd strike hard lock, mail alert & Admin unlock', async () => {
  const manager = await loginAs('manager', 'Manager@123');
  const dishant = await loginAs('dishant', 'dishant@1234');
  const pastIso = new Date(Date.now() - 2 * 3600000).toISOString();

  // Create 24h-window & 42h-window expired daily tasks for Dishant (129)
  const t1 = await reqJson('/api/tasks', {
    method: 'POST',
    cookie: manager.cookie,
    body: {
      title: 'Daily Task #1 (24h Expired)',
      department: 'Web Development',
      upload_window_hours: 24,
      upload_expires_at: pastIso,
      assigned_to_code: '129',
      is_remote_task: true
    }
  });
  assert.equal(t1.status, 201);
  assert.equal(t1.data.tasks[0].upload_window_hours, 24);

  const t2 = await reqJson('/api/tasks', {
    method: 'POST',
    cookie: manager.cookie,
    body: {
      title: 'Daily Task #2 (42h Expired)',
      department: 'Web Development',
      upload_window_hours: 42,
      upload_expires_at: pastIso,
      assigned_to_code: '129',
      is_remote_task: true
    }
  });
  assert.equal(t2.status, 201);
  assert.equal(t2.data.tasks[0].upload_window_hours, 42);

  const t3 = await reqJson('/api/tasks', {
    method: 'POST',
    cookie: manager.cookie,
    body: {
      title: 'Daily Task #3 (3rd Strike Locked)',
      department: 'Web Development',
      upload_window_hours: 24,
      upload_expires_at: pastIso,
      assigned_to_code: '129',
      is_remote_task: true
    }
  });
  assert.equal(t3.status, 201);

  // Strike 1: allowed late chance 1/2 with warning + mail alert
  const s1 = await reqJson(`/api/tasks/${t1.data.tasks[0].id}/submit`, {
    method: 'POST',
    cookie: dishant.cookie,
    body: { deliverable_summary: 'Completed UI fix late on 1st warning.' }
  });
  assert.equal(s1.status, 201);
  assert.equal(s1.data.late_upload_warning.strike, 1);
  assert.equal(s1.data.late_upload_warning.chances_remaining, 1);

  // Strike 2: allowed final late chance 2/2 with final warning
  const s2 = await reqJson(`/api/tasks/${t2.data.tasks[0].id}/submit`, {
    method: 'POST',
    cookie: dishant.cookie,
    body: { deliverable_summary: 'Completed module late on 2nd final warning.' }
  });
  assert.equal(s2.status, 201);
  assert.equal(s2.data.late_upload_warning.strike, 2);
  assert.equal(s2.data.late_upload_warning.chances_remaining, 0);

  // Strike 3: 3rd late attempt is HARD LOCKED (HTTP 403 + mail alert to Admin)
  const s3 = await reqJson(`/api/tasks/${t3.data.tasks[0].id}/submit`, {
    method: 'POST',
    cookie: dishant.cookie,
    body: { deliverable_summary: 'Trying 3rd late upload past 24h.' }
  });
  assert.equal(s3.status, 403);
  assert.equal(s3.data.code, 'TASK_UPLOAD_LOCKED');
  assert.equal(s3.data.email_notified, true);

  // Verify notification & email_status alert recorded for Admin/Manager
  const mgrNotifs = await reqJson('/api/notifications', { cookie: manager.cookie });
  assert.ok(mgrNotifs.data.notifications.some((n) => n.type === 'task_late_upload_blocked' && n.email_status && !n.email_status.includes('disabled')));

  // Admin/Manager unlocks Task #3 -> Dishant can upload cleanly
  const unlock = await reqJson(`/api/tasks/${t3.data.tasks[0].id}/unlock`, {
    method: 'PATCH',
    cookie: manager.cookie,
    body: { extend_hours: 24, reset_strikes: false }
  });
  assert.equal(unlock.status, 200);
  assert.equal(unlock.data.task.effective_upload_locked, false);

  const s3Unlocked = await reqJson(`/api/tasks/${t3.data.tasks[0].id}/submit`, {
    method: 'POST',
    cookie: dishant.cookie,
    body: { deliverable_summary: 'Uploaded cleanly after Admin extended window by 24h.' }
  });
  assert.equal(s3Unlocked.status, 201);

  // Auto-Daily Task Rule & Assign All Online Selected Employees
  const autoRule = await reqJson('/api/tasks/auto-rules', {
    method: 'POST',
    cookie: manager.cookie,
    body: {
      title: 'Daily Standup Code Summary',
      department: 'Python Development',
      upload_window_hours: 24,
      target_mode: 'selected',
      target_emp_codes: ['201', '127'],
      dispatch_now: true
    }
  });
  assert.equal(autoRule.status, 201);
  assert.equal(autoRule.data.dispatched_now, 2);

  const assignOnline = await reqJson('/api/tasks', {
    method: 'POST',
    cookie: manager.cookie,
    body: {
      title: 'Weekly Online Sync Check',
      department: 'Web Development',
      assign_all_online: true
    }
  });
  assert.equal(assignOnline.status, 201);
  assert.ok(assignOnline.data.count >= 2);
});

test('17. Employee dashboard self-work file upload & Admin click-name work timeline history', async () => {
  const admin = await loginAs('admin', 'NewAdminPassword@123');
  const dishant = await loginAs('dishant', 'dishant@1234');
  const empCode = dishant.user.employee_code;
  const startedAt = new Date(Date.now() - 2 * 3600000).toISOString();
  const b64 = Buffer.from('Dishant daily UI report and test checklist verification complete.', 'utf8').toString('base64');

  const selfUp = await reqJson('/api/tasks/self-work', {
    method: 'POST',
    cookie: dishant.cookie,
    body: {
      title: 'Dashboard UI Audit & Bug Fix',
      deliverable_summary: 'Verified responsive mobile cards and fixed table spacing.',
      started_at: startedAt,
      time_spent_minutes: 95,
      declared_ai_pct: 10,
      file_name: 'ui-audit-report.txt',
      file_mime: 'text/plain',
      file_content_base64: `data:text/plain;base64,${b64}`
    }
  });
  assert.equal(selfUp.status, 201);
  assert.equal(selfUp.data.task.assigned_to_code, empCode);

  const prof = await reqJson(`/api/tasks/employee-profile/${encodeURIComponent(empCode)}`, { cookie: admin.cookie });
  assert.equal(prof.status, 200);
  assert.ok(prof.data.summary.files_uploaded >= 1);
  assert.ok(prof.data.summary.total_time_minutes >= 95);
  const selfTask = prof.data.tasks.find((t) => t.id === selfUp.data.task.id);
  assert.ok(selfTask, 'Self-logged task should appear when Admin clicks employee name');
  assert.ok(selfTask.completed_at_display);
  assert.equal(selfTask.uploaded_files[0].file_name, 'ui-audit-report.txt');

  // Verify Employee Dashboard & Admin Task list clearly report Done vs Not Done Yet
  const myDash = await reqJson('/api/tasks/my-dashboard', { cookie: dishant.cookie });
  assert.equal(myDash.status, 200);
  assert.ok(myDash.data.stats.done_count >= 1);
  assert.ok(typeof myDash.data.stats.not_done_count === 'number');
  const dashSelf = myDash.data.tasks.find((t) => t.id === selfUp.data.task.id);
  assert.equal(dashSelf.employee_done, true);
  assert.equal(dashSelf.last_file_name, 'ui-audit-report.txt');

  const adminTasks = await reqJson(`/api/tasks?assigned_to_code=${encodeURIComponent(empCode)}`, { cookie: admin.cookie });
  assert.equal(adminTasks.status, 200);
  const adminSelf = adminTasks.data.tasks.find((t) => t.id === selfUp.data.task.id);
  assert.equal(adminSelf.employee_done, true);
  assert.equal(adminSelf.submission_count, 1);
});
