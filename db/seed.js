const bcrypt = require('bcryptjs');
const { get, all, run, insert } = require('./index');

const SUPPORTED_DEPARTMENTS = [
  'AI & Machine Learning',
  'Data Science',
  'Data Analytics',
  'Python Development',
  'Web Development',
  'Frontend Development',
  'Backend Development',
  'Full Stack Development',
  'App Development',
  'UI/UX Design',
  'Graphic Design',
  'Video Editing',
  'Digital Marketing',
  'Software Testing',
  'Cybersecurity',
  'Database Management',
  'Cloud Computing',
  'General'
];

const ROLE_DEFINITIONS = [
  {
    role: 'super_admin',
    label: 'Super Admin',
    description: 'Full platform governance, backups, audit logs, AI oversight, and user role administration',
    permissions: [
      'attendance:read', 'attendance:write', 'attendance:checkin',
      'employees:read', 'employees:write',
      'vehicles:read', 'vehicles:write',
      'safety:read', 'safety:verify',
      'penalties:read', 'penalties:manage', 'penalties:approve',
      'tasks:read', 'tasks:write', 'tasks:verify', 'projects:manage', 'documents:manage',
      'reports:read', 'reports:export',
      'settings:read', 'settings:write',
      'users:manage', 'backups:manage', 'audit:read'
    ]
  },
  {
    role: 'admin',
    label: 'Company Admin',
    description: 'Manage employees, projects, AI tasks, attendance, safety, penalties, documents, and reports',
    permissions: [
      'attendance:read', 'attendance:write', 'attendance:checkin',
      'employees:read', 'employees:write',
      'vehicles:read', 'vehicles:write',
      'safety:read', 'safety:verify',
      'penalties:read', 'penalties:manage', 'penalties:approve',
      'tasks:read', 'tasks:write', 'tasks:verify', 'projects:manage', 'documents:manage',
      'reports:read', 'reports:export',
      'settings:read', 'settings:write',
      'audit:read', 'backups:manage'
    ]
  },
  {
    role: 'manager',
    label: 'Manager',
    description: 'Assign AI tasks, manage team projects, verify deliverables, override AI decisions, and review performance',
    permissions: [
      'attendance:read', 'attendance:write', 'attendance:checkin',
      'employees:read', 'employees:write',
      'tasks:read', 'tasks:write', 'tasks:verify', 'projects:manage', 'documents:manage',
      'penalties:read',
      'reports:read', 'reports:export',
      'audit:read'
    ]
  },
  {
    role: 'hr',
    label: 'HR Manager',
    description: 'Handle penalties, 3-tier warnings & WhatsApp notices, employee attendance automation, and reports',
    permissions: [
      'attendance:read', 'attendance:write', 'attendance:checkin',
      'employees:read', 'employees:write',
      'vehicles:read',
      'safety:read',
      'tasks:read', 'documents:manage',
      'penalties:read', 'penalties:manage', 'penalties:approve',
      'reports:read', 'reports:export',
      'settings:read', 'settings:write'
    ]
  },
  {
    role: 'guard',
    label: 'Security Guard',
    description: 'Search employees & vehicles, verify helmet & seat belt compliance, log safety violations',
    permissions: [
      'employees:read',
      'vehicles:read', 'vehicles:write',
      'safety:read', 'safety:verify'
    ]
  },
  {
    role: 'employee',
    label: 'Employee',
    description: 'Self check-in/out, complete assigned AI tasks, upload work & view verification reports',
    permissions: [
      'attendance:self', 'attendance:checkin',
      'tasks:self', 'tasks:submit', 'documents:read',
      'vehicles:self', 'safety:self', 'penalties:self'
    ]
  },
  {
    role: 'remote_employee',
    label: 'Remote Employee',
    description: '100% digital remote workflow — online tasks, GitHub/file submissions, AI checks & optional GPS check-in',
    permissions: [
      'attendance:self', 'attendance:checkin',
      'tasks:self', 'tasks:submit', 'documents:read', 'remote:work',
      'penalties:self', 'reports:read'
    ]
  }
];

function makeEmployeeSlug(name, empCode = '') {
  const slug = String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return slug || `emp${String(empCode || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase()}`;
}

async function seedDatabase() {
  for (const r of ROLE_DEFINITIONS) {
    await run(
      `INSERT INTO roles_permissions (role, label, description, permissions_json)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (role) DO UPDATE SET label = excluded.label, description = excluded.description, permissions_json = excluded.permissions_json`,
      [r.role, r.label, r.description, JSON.stringify(r.permissions)]
    ).catch(async () => {
      // Fallback for PostgreSQL upsert syntax (`EXCLUDED`)
      await run(
        `INSERT INTO roles_permissions (role, label, description, permissions_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (role) DO NOTHING`,
        [r.role, r.label, r.description, JSON.stringify(r.permissions)]
      );
    });
  }

  const existingSettings = await get('SELECT id FROM office_settings WHERE id = 1');
  if (!existingSettings) {
    await run(
      `INSERT INTO office_settings (
        id, company_name, office_start_time, office_end_time, grace_period_minutes,
        timezone, office_wifi_label, authorized_ips, enforce_office_network,
        currency_symbol, late_penalty_amount, helmet_penalty_amount,
        seatbelt_penalty_amount, repeat_violation_threshold, whatsapp_enabled,
        company_whatsapp_number, auto_waive_first_penalty, whatsapp_on_second_penalty, whatsapp_on_third_penalty
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '9104630598', 1, 1, 1)`,
      [
        'AttendX Technologies',
        '09:00',
        '18:00',
        10,
        process.env.OFFICE_TIMEZONE || 'Asia/Kolkata',
        'AttendX-Office-WiFi',
        JSON.stringify(['127.0.0.1/32', '::1/128', '192.168.0.0/16', '10.0.0.0/8']),
        1,
        '₹',
        200,
        500,
        500,
        3
      ]
    );
  }

  // Remove old demo employees (101-105) if present, per user roster specification
  await run("DELETE FROM employees WHERE emp_code IN ('101', '102', '103', '104', '105')");
  await run("DELETE FROM users WHERE username IN ('emp101', 'emp102', 'emp103', 'emp104', 'emp105')");
  await run("DELETE FROM vehicles WHERE employee_code IN ('101', '102', '103', '104', '105')");

  // Company Employees (24 active roster)
  const companyEmployees = [
    { code: '106', name: 'Dhanashree', dept: 'General', desig: 'Employee', email: 'dhanashree@attendx.local' },
    { code: '107', name: 'Disha', dept: 'General', desig: 'Employee', email: 'disha@attendx.local' },
    { code: '108', name: 'Manav', dept: 'General', desig: 'Employee', email: 'manav@attendx.local' },
    { code: '109', name: 'Dhyan', dept: 'General', desig: 'Employee', email: 'dhyan@attendx.local' },
    { code: '110', name: 'Mayur', dept: 'General', desig: 'Employee', email: 'mayur@attendx.local' },
    { code: '111', name: 'Chandresh', dept: 'General', desig: 'Employee', email: 'chandresh@attendx.local' },
    { code: '112', name: 'Aastha', dept: 'General', desig: 'Employee', email: 'aastha@attendx.local' },
    { code: '113', name: 'Mudra', dept: 'General', desig: 'Employee', email: 'mudra@attendx.local' },
    { code: '114', name: 'Aneri', dept: 'General', desig: 'Employee', email: 'aneri@attendx.local' },
    { code: '115', name: 'Hamza', dept: 'General', desig: 'Employee', email: 'hamza@attendx.local' },
    { code: '116', name: 'Pratibha', dept: 'General', desig: 'Employee', email: 'pratibha@attendx.local' },
    { code: '117', name: 'Priti', dept: 'General', desig: 'Employee', email: 'priti@attendx.local' },
    { code: '118', name: 'Janvi', dept: 'General', desig: 'Employee', email: 'janvi@attendx.local' },
    { code: '119', name: 'Hemant', dept: 'General', desig: 'Employee', email: 'hemant@attendx.local' },
    { code: '120', name: 'Ankit', dept: 'General', desig: 'Employee', email: 'ankit@attendx.local' },
    { code: '121', name: 'Mehul', dept: 'General', desig: 'Employee', email: 'mehul@attendx.local' },
    { code: '122', name: 'Manali', dept: 'General', desig: 'Employee', email: 'manali@attendx.local' },
    { code: '123', name: 'Shreya', dept: 'General', desig: 'Employee', email: 'shreya@attendx.local' },
    { code: '124', name: 'Sahil', dept: 'General', desig: 'Employee', email: 'sahil@attendx.local' },
    { code: '125', name: 'Rina', dept: 'General', desig: 'Employee', email: 'rina@attendx.local' },
    { code: '126', name: 'Saniya Malek', dept: 'General', desig: 'Employee', email: 'saniyamalek@attendx.local' },
    { code: '127', name: 'Dipak Padhiyar', dept: 'General', desig: 'Employee', email: 'dipakpadhiyar@attendx.local' },
    { code: '128', name: 'Raj', dept: 'General', desig: 'Employee', email: 'raj@attendx.local' },
    { code: '129', name: 'Dishant', dept: 'General', desig: 'Employee', email: 'dishant@attendx.local' }
  ];

  const existingEmpRows = await all('SELECT emp_code FROM employees');
  const existingEmpCodes = new Set(existingEmpRows.map((r) => r.emp_code));
  for (const emp of companyEmployees) {
    if (!existingEmpCodes.has(emp.code)) {
      await insert(
        `INSERT INTO employees (emp_code, name, department, designation, phone, email)
         VALUES (?, ?, ?, ?, '', ?)
         ON CONFLICT (emp_code) DO NOTHING`,
        [emp.code, emp.name, emp.dept, emp.desig, emp.email]
      );
    }
  }

  // Seed initial users & ensure HR user exists
  const existingUserRows = await all('SELECT id, username, role, employee_code FROM users');
  const existingUsernames = new Set(existingUserRows.map((r) => r.username.toLowerCase()));
  const existingByEmpCode = new Map(
    existingUserRows
      .filter((r) => r.role === 'employee' && r.employee_code)
      .map((r) => [r.employee_code, r])
  );

  if (existingUsernames.size === 0) {
    const adminHash = await bcrypt.hash('Admin@123', 10);
    const superHash = await bcrypt.hash('SuperAdmin@123', 10);
    const guardHash = await bcrypt.hash('Guard@123', 10);

    const initialUsers = [
      { username: 'superadmin', email: 'superadmin@attendx.local', hash: superHash, role: 'super_admin', name: 'Vikram Singhania', empCode: null },
      { username: 'admin', email: 'admin@attendx.local', hash: adminHash, role: 'admin', name: 'Ananya Kapoor', empCode: null },
      { username: 'guard1', email: 'guard1@attendx.local', hash: guardHash, role: 'guard', name: 'Rajesh Kumar (Gate-1)', empCode: null }
    ];

    for (const u of initialUsers) {
      await insert(
        `INSERT INTO users (username, email, password_hash, role, full_name, employee_code)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (username) DO NOTHING`,
        [u.username, u.email, u.hash, u.role, u.name, u.empCode]
      );
      existingUsernames.add(u.username.toLowerCase());
    }
  }

  // Ensure HR Manager account always exists
  if (!existingUsernames.has('hr')) {
    const hrHash = await bcrypt.hash('Hr@123', 10);
    await insert(
      `INSERT INTO users (username, email, password_hash, role, full_name, employee_code)
       VALUES ('hr', 'hr@attendx.local', ?, 'hr', 'HR Manager', NULL)
       ON CONFLICT (username) DO NOTHING`,
      [hrHash]
    );
    existingUsernames.add('hr');
  }

  // Ensure Department Manager account exists
  if (!existingUsernames.has('manager')) {
    const mgrHash = await bcrypt.hash('Manager@123', 10);
    await insert(
      `INSERT INTO users (username, email, password_hash, role, full_name, employee_code)
       VALUES ('manager', 'manager@attendx.local', ?, 'manager', 'Project Manager', NULL)
       ON CONFLICT (username) DO NOTHING`,
      [mgrHash]
    );
    existingUsernames.add('manager');
  }

  for (const emp of companyEmployees) {
    const nameSlug = makeEmployeeSlug(emp.name, emp.code);
    const defaultPassword = `${nameSlug}@1234`;
    const legacyUname = `emp${emp.code}`;

    // Check if an account already exists for this employee (either legacy emp<code> or name-based)
    const existingByCode = existingByEmpCode.get(emp.code) || null;

    if (existingByCode) {
      // One-time migration from legacy emp<code> username / Employee@123 password to <name> / <name>@1234
      if (existingByCode.username.toLowerCase() === legacyUname.toLowerCase() && !existingUsernames.has(nameSlug)) {
        const hash = await bcrypt.hash(defaultPassword, 10);
        await run(
          `UPDATE users SET username = ?, full_name = ?, password_hash = ? WHERE id = ?`,
          [nameSlug, emp.name, hash, existingByCode.id]
        );
        existingUsernames.delete(existingByCode.username.toLowerCase());
        existingUsernames.add(nameSlug);
      }
      continue;
    }

    if (!existingUsernames.has(nameSlug)) {
      const existsUser = await get('SELECT id FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)', [nameSlug, emp.email]);
      if (!existsUser) {
        const hash = await bcrypt.hash(defaultPassword, 10);
        await insert(
          `INSERT INTO users (username, email, password_hash, role, full_name, employee_code)
           VALUES (?, ?, ?, 'employee', ?, ?)`,
          [nameSlug, emp.email, hash, emp.name, emp.code]
        );
        existingUsernames.add(nameSlug);
      }
    }
  }

  // Seed initial vehicles if vehicles table is empty
  const vehCountRow = await get('SELECT COUNT(*) AS cnt FROM vehicles');
  if (Number(vehCountRow?.cnt || 0) === 0) {
    const defaultVehicles = [
      { code: '106', type: 'bike', num: 'GJ01AB1066', model: 'Honda Activa 6G', color: 'Grey' },
      { code: '107', type: 'car', num: 'GJ01CD1077', model: 'Hyundai i20', color: 'White' },
      { code: '124', type: 'bike', num: 'GJ01EF1244', model: 'Royal Enfield', color: 'Black' }
    ];
    for (const v of defaultVehicles) {
      await insert(
        `INSERT INTO vehicles (employee_code, vehicle_type, vehicle_number, model_name, color)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (vehicle_number) DO NOTHING`,
        [v.code, v.type, v.num, v.model, v.color]
      );
    }
  }
}

module.exports = { seedDatabase, ROLE_DEFINITIONS, SUPPORTED_DEPARTMENTS, makeEmployeeSlug };
