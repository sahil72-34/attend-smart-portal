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
  assert.ok(html.includes('AttendX Pro'));

  // Ensure server.js is NOT leaked as a raw file (falls back to SPA index.html, not node source)
  const serverProbe = await fetch(`${baseUrl}/server.js`).then((r) => r.text());
  assert.ok(!serverProbe.includes('createDatabaseBackup'), 'Backend source must never be served');
});

test('2. Role-based logins (Admin, Super Admin, Employee, Security Guard) & RBAC', async () => {
  const admin = await loginAs('admin', 'Admin@123');
  assert.equal(admin.user.role, 'admin');

  const superAdmin = await loginAs('superadmin', 'SuperAdmin@123');
  assert.equal(superAdmin.user.role, 'super_admin');

  const emp = await loginAs('emp101', 'Employee@123');
  assert.equal(emp.user.role, 'employee');
  assert.equal(emp.user.employee_code, '101');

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
  const emp1 = await loginAs('emp101', 'Employee@123');
  const emp2 = await loginAs('emp102', 'Employee@123');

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

  // Concurrent check-in test for emp102 & emp103
  const emp3 = await loginAs('emp103', 'Employee@123');
  const [c2, c3] = await Promise.all([
    reqJson('/api/attendance/check-in', { method: 'POST', cookie: emp2.cookie, headers: { 'x-forwarded-for': '192.168.10.88' }, body: {} }),
    reqJson('/api/attendance/check-in', { method: 'POST', cookie: emp3.cookie, headers: { 'x-forwarded-for': '192.168.10.89' }, body: {} })
  ]);
  assert.equal(c2.status, 201);
  assert.equal(c3.status, 201);
});

test('4. Security Guard lookup, Helmet & Seat Belt verification, Penalty Review & Notifications', async () => {
  const guard = await loginAs('guard1', 'Guard@123');
  const admin = await loginAs('admin', 'Admin@123');
  const emp1 = await loginAs('emp101', 'Employee@123');

  // Guard searches vehicle number
  const lookup = await reqJson('/api/safety/lookup?q=MH12AB1011', { cookie: guard.cookie });
  assert.equal(lookup.status, 200);
  assert.equal(lookup.data.results[0].emp_code, '101');

  // Helmet Worn (compliant)
  const helmetOk = await reqJson('/api/safety/verify', {
    method: 'POST',
    cookie: guard.cookie,
    body: {
      employee_code: '101',
      vehicle_number: 'MH12AB1011',
      vehicle_type: 'bike',
      check_type: 'helmet',
      compliant: true
    }
  });
  assert.equal(helmetOk.status, 201);
  assert.equal(helmetOk.data.verification.status_label, 'Helmet Worn');
  assert.equal(helmetOk.data.penalty, null);

  // Helmet Not Worn (violation -> pending penalty, NO auto-deduction)
  const helmetFail = await reqJson('/api/safety/verify', {
    method: 'POST',
    cookie: guard.cookie,
    body: {
      employee_code: '101',
      vehicle_number: 'MH12AB1011',
      vehicle_type: 'bike',
      check_type: 'helmet',
      compliant: false,
      remarks: 'No helmet at main gate'
    }
  });
  assert.equal(helmetFail.status, 201);
  assert.equal(helmetFail.data.verification.status_label, 'Helmet Not Worn');
  assert.equal(helmetFail.data.penalty.status, 'pending');

  // Car Seat Belt Not Worn (violation)
  const beltFail = await reqJson('/api/safety/verify', {
    method: 'POST',
    cookie: guard.cookie,
    body: {
      employee_code: '102',
      vehicle_number: 'MH12CD2022',
      vehicle_type: 'car',
      check_type: 'seatbelt',
      compliant: false
    }
  });
  assert.equal(beltFail.status, 201);
  assert.equal(beltFail.data.verification.status_label, 'Seat Belt Not Worn');
  assert.equal(beltFail.data.penalty.status, 'pending');

  // Admin reviews & adjusts penalty
  const penId = helmetFail.data.penalty.id;
  const rev = await reqJson(`/api/penalties/${penId}/review`, {
    method: 'PATCH',
    cookie: admin.cookie,
    body: {
      decision: 'adjust',
      adjusted_amount: 350,
      admin_notes: 'First helmet warning reduced'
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
