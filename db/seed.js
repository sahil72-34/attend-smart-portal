const bcrypt = require('bcryptjs');
const { get, all, run, insert } = require('./index');

const ROLE_DEFINITIONS = [
  {
    role: 'super_admin',
    label: 'Super Admin',
    description: 'Full platform governance, backups, audit logs, and user role administration',
    permissions: [
      'attendance:read', 'attendance:write', 'attendance:checkin',
      'employees:read', 'employees:write',
      'vehicles:read', 'vehicles:write',
      'safety:read', 'safety:verify',
      'penalties:read', 'penalties:manage', 'penalties:approve',
      'reports:read', 'reports:export',
      'settings:read', 'settings:write',
      'users:manage', 'backups:manage', 'audit:read'
    ]
  },
  {
    role: 'admin',
    label: 'Admin',
    description: 'Manage employees, office timings, network rules, safety monitoring, penalties, and reports',
    permissions: [
      'attendance:read', 'attendance:write', 'attendance:checkin',
      'employees:read', 'employees:write',
      'vehicles:read', 'vehicles:write',
      'safety:read', 'safety:verify',
      'penalties:read', 'penalties:manage', 'penalties:approve',
      'reports:read', 'reports:export',
      'settings:read', 'settings:write',
      'audit:read', 'backups:manage'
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
    description: 'Self check-in/out on authorized office network, view attendance, safety & penalty records',
    permissions: [
      'attendance:self', 'attendance:checkin',
      'vehicles:self', 'safety:self', 'penalties:self'
    ]
  }
];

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

  // Preserve original AttendX demo employees if employees table is empty
  const empCountRow = await get('SELECT COUNT(*) AS cnt FROM employees');
  const empCount = Number(empCountRow?.cnt || 0);
  const defaultEmployees = [
    { code: '101', name: 'Aarav Sharma', dept: 'Sales', desig: 'Sales Executive', phone: '+91-9876543101', email: 'aarav@attendx.local' },
    { code: '102', name: 'Priya Patel', dept: 'Accounts', desig: 'Senior Accountant', phone: '+91-9876543102', email: 'priya@attendx.local' },
    { code: '103', name: 'Rohan Verma', dept: 'Operations', desig: 'Operations Lead', phone: '+91-9876543103', email: 'rohan@attendx.local' },
    { code: '104', name: 'Sneha Joshi', dept: 'Support', desig: 'Support Specialist', phone: '+91-9876543104', email: 'sneha@attendx.local' },
    { code: '105', name: 'Karan Mehta', dept: 'Logistics', desig: 'Fleet Coordinator', phone: '+91-9876543105', email: 'karan@attendx.local' }
  ];

  if (empCount === 0) {
    for (const emp of defaultEmployees) {
      await insert(
        `INSERT INTO employees (emp_code, name, department, designation, phone, email)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (emp_code) DO NOTHING`,
        [emp.code, emp.name, emp.dept, emp.desig, emp.phone, emp.email]
      );
    }
  }

  // Company Employees (always ensured by emp_code without overwriting existing edits)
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
    { code: '123', name: 'Shreya', dept: 'General', desig: 'Employee', email: 'shreya@attendx.local' }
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
  const existingUserRows = await all('SELECT username FROM users');
  const existingUsernames = new Set(existingUserRows.map((r) => r.username.toLowerCase()));
  let empHash = null;
  const getEmpHash = async () => {
    if (!empHash) empHash = await bcrypt.hash('Employee@123', 10);
    return empHash;
  };

  if (existingUsernames.size === 0) {
    const adminHash = await bcrypt.hash('Admin@123', 10);
    const superHash = await bcrypt.hash('SuperAdmin@123', 10);
    const guardHash = await bcrypt.hash('Guard@123', 10);
    const baseEmpHash = await getEmpHash();

    const initialUsers = [
      { username: 'superadmin', email: 'superadmin@attendx.local', hash: superHash, role: 'super_admin', name: 'Vikram Singhania', empCode: null },
      { username: 'admin', email: 'admin@attendx.local', hash: adminHash, role: 'admin', name: 'Ananya Kapoor', empCode: null },
      { username: 'guard1', email: 'guard1@attendx.local', hash: guardHash, role: 'guard', name: 'Rajesh Kumar (Gate-1)', empCode: null },
      { username: 'emp101', email: 'aarav@attendx.local', hash: baseEmpHash, role: 'employee', name: 'Aarav Sharma', empCode: '101' },
      { username: 'emp102', email: 'priya@attendx.local', hash: baseEmpHash, role: 'employee', name: 'Priya Patel', empCode: '102' },
      { username: 'emp103', email: 'rohan@attendx.local', hash: baseEmpHash, role: 'employee', name: 'Rohan Verma', empCode: '103' }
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

  for (const emp of companyEmployees) {
    const uname = `emp${emp.code}`;
    if (!existingUsernames.has(uname)) {
      const existsUser = await get('SELECT id FROM users WHERE username = ? OR email = ?', [uname, emp.email]);
      if (!existsUser) {
        await insert(
          `INSERT INTO users (username, email, password_hash, role, full_name, employee_code)
           VALUES (?, ?, ?, 'employee', ?, ?)`,
          [uname, emp.email, await getEmpHash(), emp.name, emp.code]
        );
      }
    }
  }

  // Seed initial vehicles if vehicles table is empty
  const vehCountRow = await get('SELECT COUNT(*) AS cnt FROM vehicles');
  if (Number(vehCountRow?.cnt || 0) === 0) {
    const defaultVehicles = [
      { code: '101', type: 'bike', num: 'MH12AB1011', model: 'Honda Activa 6G', color: 'Matte Grey' },
      { code: '102', type: 'car', num: 'MH12CD2022', model: 'Hyundai i20', color: 'White' },
      { code: '103', type: 'bike', num: 'MH14EF3033', model: 'Royal Enfield Classic', color: 'Black' },
      { code: '104', type: 'car', num: 'MH12GH4044', model: 'Maruti Swift', color: 'Blue' },
      { code: '105', type: 'other', num: 'MH12JK5055', model: 'Ather 450X EV', color: 'Green' }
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

module.exports = { seedDatabase, ROLE_DEFINITIONS };
