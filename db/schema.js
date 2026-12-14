const { exec, all, getDbDriver } = require('./index');

async function ensureColumn(tableName, colName, colDef) {
  const isPg = getDbDriver() === 'postgres';
  if (isPg) {
    await exec(`ALTER TABLE ${tableName} ADD COLUMN IF NOT EXISTS ${colName} ${colDef};`);
    return;
  }
  const cols = await all(`PRAGMA table_info(${tableName})`);
  const exists = cols.some((c) => c.name === colName);
  if (!exists) {
    await exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef};`);
  }
}

async function createSchema() {
  const isPg = getDbDriver() === 'postgres';
  const idCol = isPg ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  const tsDefault = isPg ? 'CURRENT_TIMESTAMP' : "(datetime('now'))";

  await exec(`
    CREATE TABLE IF NOT EXISTS roles_permissions (
      role TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      permissions_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS employees (
      id ${idCol},
      emp_code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      department TEXT NOT NULL,
      designation TEXT NOT NULL DEFAULT 'Staff',
      phone TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      usual_lat DOUBLE PRECISION DEFAULT NULL,
      usual_lng DOUBLE PRECISION DEFAULT NULL,
      usual_location_label TEXT NOT NULL DEFAULT '',
      usual_radius_meters REAL NOT NULL DEFAULT 500,
      live_lat DOUBLE PRECISION DEFAULT NULL,
      live_lng DOUBLE PRECISION DEFAULT NULL,
      live_accuracy REAL DEFAULT NULL,
      live_location_label TEXT NOT NULL DEFAULT '',
      live_location_is_different INTEGER NOT NULL DEFAULT 0,
      live_location_distance_m REAL DEFAULT NULL,
      live_updated_at TEXT DEFAULT NULL,
      work_mode TEXT NOT NULL DEFAULT 'both',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT ${tsDefault}
    );

    CREATE TABLE IF NOT EXISTS users (
      id ${idCol},
      username TEXT NOT NULL UNIQUE,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      full_name TEXT NOT NULL,
      employee_code TEXT DEFAULT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      last_login TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT ${tsDefault}
    );

    CREATE TABLE IF NOT EXISTS office_settings (
      id INTEGER PRIMARY KEY,
      company_name TEXT NOT NULL DEFAULT 'AttendX Technologies',
      office_start_time TEXT NOT NULL DEFAULT '09:00',
      office_end_time TEXT NOT NULL DEFAULT '18:00',
      grace_period_minutes INTEGER NOT NULL DEFAULT 10,
      timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
      office_wifi_label TEXT NOT NULL DEFAULT 'AttendX-Corp-5G',
      authorized_ips TEXT NOT NULL DEFAULT '["127.0.0.1/32","::1/128","192.168.0.0/16","10.0.0.0/8"]',
      enforce_office_network INTEGER NOT NULL DEFAULT 1,
      strict_wifi_only INTEGER NOT NULL DEFAULT 0,
      currency_symbol TEXT NOT NULL DEFAULT '₹',
      late_penalty_amount REAL NOT NULL DEFAULT 200,
      helmet_penalty_amount REAL NOT NULL DEFAULT 500,
      seatbelt_penalty_amount REAL NOT NULL DEFAULT 500,
      repeat_violation_threshold INTEGER NOT NULL DEFAULT 3,
      email_enabled INTEGER NOT NULL DEFAULT 0,
      whatsapp_enabled INTEGER NOT NULL DEFAULT 1,
      webhook_url TEXT NOT NULL DEFAULT '',
      company_whatsapp_number TEXT NOT NULL DEFAULT '9104630598',
      auto_waive_first_penalty INTEGER NOT NULL DEFAULT 1,
      whatsapp_on_second_penalty INTEGER NOT NULL DEFAULT 1,
      whatsapp_on_third_penalty INTEGER NOT NULL DEFAULT 1,
      auto_mark_absent_enabled INTEGER NOT NULL DEFAULT 0,
      auto_mark_absent_after TEXT NOT NULL DEFAULT '12:00',
      auto_checkout_enabled INTEGER NOT NULL DEFAULT 0,
      auto_checkout_time TEXT NOT NULL DEFAULT '19:30',
      working_days TEXT NOT NULL DEFAULT 'Mon,Tue,Wed,Thu,Fri,Sat',
      updated_at TEXT NOT NULL DEFAULT ${tsDefault}
    );

    CREATE TABLE IF NOT EXISTS attendance (
      id ${idCol},
      employee_code TEXT NOT NULL,
      date TEXT NOT NULL,
      check_in_time TEXT DEFAULT NULL,
      check_out_time TEXT DEFAULT NULL,
      check_in_hhmm TEXT DEFAULT NULL,
      check_out_hhmm TEXT DEFAULT NULL,
      marked_time TEXT DEFAULT NULL,
      attendance_mode TEXT NOT NULL DEFAULT 'offline',
      location_lat DOUBLE PRECISION DEFAULT NULL,
      location_lng DOUBLE PRECISION DEFAULT NULL,
      location_accuracy REAL DEFAULT NULL,
      location_label TEXT NOT NULL DEFAULT '',
      location_is_different INTEGER NOT NULL DEFAULT 0,
      location_distance_m REAL DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'P',
      late_minutes INTEGER NOT NULL DEFAULT 0,
      working_hours REAL NOT NULL DEFAULT 0,
      network_verified INTEGER NOT NULL DEFAULT 0,
      client_ip TEXT NOT NULL DEFAULT '',
      network_rule TEXT NOT NULL DEFAULT '',
      marked_by TEXT NOT NULL DEFAULT 'self',
      notes TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ${tsDefault},
      updated_at TEXT NOT NULL DEFAULT ${tsDefault},
      UNIQUE(employee_code, date)
    );

    CREATE TABLE IF NOT EXISTS vehicles (
      id ${idCol},
      employee_code TEXT NOT NULL,
      vehicle_type TEXT NOT NULL,
      vehicle_number TEXT NOT NULL UNIQUE,
      model_name TEXT NOT NULL DEFAULT '',
      color TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT ${tsDefault}
    );

    CREATE TABLE IF NOT EXISTS safety_verifications (
      id ${idCol},
      employee_code TEXT NOT NULL,
      vehicle_id INTEGER DEFAULT NULL,
      vehicle_number TEXT NOT NULL DEFAULT '',
      vehicle_type TEXT NOT NULL DEFAULT 'bike',
      check_type TEXT NOT NULL,
      compliant INTEGER NOT NULL DEFAULT 1,
      status_label TEXT NOT NULL,
      verification_date TEXT NOT NULL,
      verification_time TEXT NOT NULL,
      guard_user_id INTEGER NOT NULL,
      guard_name TEXT NOT NULL,
      photo_evidence TEXT DEFAULT NULL,
      remarks TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ${tsDefault}
    );

    CREATE TABLE IF NOT EXISTS penalties (
      id ${idCol},
      employee_code TEXT NOT NULL,
      category TEXT NOT NULL,
      reference_type TEXT NOT NULL DEFAULT '',
      reference_id INTEGER DEFAULT NULL,
      violation_date TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      adjusted_amount REAL DEFAULT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      repeat_count INTEGER NOT NULL DEFAULT 1,
      is_repeat_offender INTEGER NOT NULL DEFAULT 0,
      tier_action TEXT NOT NULL DEFAULT 'pending_review',
      whatsapp_dispatched INTEGER NOT NULL DEFAULT 0,
      whatsapp_message TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      admin_notes TEXT NOT NULL DEFAULT '',
      reviewed_by TEXT DEFAULT NULL,
      reviewed_at TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT ${tsDefault}
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id ${idCol},
      user_id INTEGER DEFAULT NULL,
      target_role TEXT DEFAULT NULL,
      employee_code TEXT DEFAULT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'info',
      is_read INTEGER NOT NULL DEFAULT 0,
      email_status TEXT NOT NULL DEFAULT 'disabled',
      whatsapp_status TEXT NOT NULL DEFAULT 'disabled',
      created_at TEXT NOT NULL DEFAULT ${tsDefault}
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id ${idCol},
      user_id INTEGER DEFAULT NULL,
      username TEXT NOT NULL DEFAULT 'system',
      role TEXT NOT NULL DEFAULT 'system',
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL DEFAULT '',
      entity_id TEXT NOT NULL DEFAULT '',
      details TEXT NOT NULL DEFAULT '',
      ip_address TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ${tsDefault}
    );

    CREATE TABLE IF NOT EXISTS backups (
      id ${idCol},
      filename TEXT NOT NULL,
      created_by TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      record_summary TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT ${tsDefault}
    );

    CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(date);
    CREATE INDEX IF NOT EXISTS idx_attendance_emp_date ON attendance(employee_code, date);
    CREATE INDEX IF NOT EXISTS idx_safety_date ON safety_verifications(verification_date);
    CREATE INDEX IF NOT EXISTS idx_safety_emp ON safety_verifications(employee_code);
    CREATE INDEX IF NOT EXISTS idx_penalties_emp ON penalties(employee_code);
    CREATE INDEX IF NOT EXISTS idx_penalties_status ON penalties(status);
    CREATE INDEX IF NOT EXISTS idx_notifications_role ON notifications(target_role, is_read);
    CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read);
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);
  `);

  // Safe incremental column migrations for existing databases
  await ensureColumn('office_settings', 'company_whatsapp_number', "TEXT NOT NULL DEFAULT '9104630598'");
  await ensureColumn('office_settings', 'auto_waive_first_penalty', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumn('office_settings', 'whatsapp_on_second_penalty', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumn('office_settings', 'whatsapp_on_third_penalty', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumn('office_settings', 'auto_mark_absent_enabled', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('office_settings', 'auto_mark_absent_after', "TEXT NOT NULL DEFAULT '12:00'");
  await ensureColumn('office_settings', 'auto_checkout_enabled', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('office_settings', 'auto_checkout_time', "TEXT NOT NULL DEFAULT '19:30'");
  await ensureColumn('office_settings', 'working_days', "TEXT NOT NULL DEFAULT 'Mon,Tue,Wed,Thu,Fri,Sat'");
  await ensureColumn('attendance', 'marked_time', 'TEXT DEFAULT NULL');
  await ensureColumn('attendance', 'attendance_mode', "TEXT NOT NULL DEFAULT 'offline'");
  await ensureColumn('attendance', 'location_lat', 'DOUBLE PRECISION DEFAULT NULL');
  await ensureColumn('attendance', 'location_lng', 'DOUBLE PRECISION DEFAULT NULL');
  await ensureColumn('attendance', 'location_accuracy', 'REAL DEFAULT NULL');
  await ensureColumn('attendance', 'location_label', "TEXT NOT NULL DEFAULT ''");
  await ensureColumn('attendance', 'location_is_different', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('attendance', 'location_distance_m', 'REAL DEFAULT NULL');
  await ensureColumn('employees', 'usual_lat', 'DOUBLE PRECISION DEFAULT NULL');
  await ensureColumn('employees', 'usual_lng', 'DOUBLE PRECISION DEFAULT NULL');
  await ensureColumn('employees', 'usual_location_label', "TEXT NOT NULL DEFAULT ''");
  await ensureColumn('employees', 'usual_radius_meters', 'REAL NOT NULL DEFAULT 500');
  await ensureColumn('employees', 'live_lat', 'DOUBLE PRECISION DEFAULT NULL');
  await ensureColumn('employees', 'live_lng', 'DOUBLE PRECISION DEFAULT NULL');
  await ensureColumn('employees', 'live_accuracy', 'REAL DEFAULT NULL');
  await ensureColumn('employees', 'live_location_label', "TEXT NOT NULL DEFAULT ''");
  await ensureColumn('employees', 'live_location_is_different', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('employees', 'live_location_distance_m', 'REAL DEFAULT NULL');
  await ensureColumn('employees', 'live_updated_at', 'TEXT DEFAULT NULL');
  await ensureColumn('employees', 'work_mode', "TEXT NOT NULL DEFAULT 'both'");
  await ensureColumn('office_settings', 'strict_wifi_only', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('penalties', 'tier_action', "TEXT NOT NULL DEFAULT 'pending_review'");
  await ensureColumn('penalties', 'whatsapp_dispatched', 'INTEGER NOT NULL DEFAULT 0');
  await ensureColumn('penalties', 'whatsapp_message', "TEXT NOT NULL DEFAULT ''");
}

module.exports = { createSchema };
