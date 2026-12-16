const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const POSTGRES_CONN_STR =
  process.env.DATABASE_URL ||
  process.env.POSTGRES_URL ||
  process.env.POSTGRES_PRISMA_URL ||
  process.env.NEON_DATABASE_URL ||
  '';
const USE_POSTGRES = Boolean(POSTGRES_CONN_STR);
let sqliteDb = null;
let pgPool = null;

function toPgPlaceholders(sql) {
  let index = 0;
  let inSingleQuote = false;
  let result = '';
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && sql[i - 1] !== '\\') {
      inSingleQuote = !inSingleQuote;
      result += ch;
    } else if (ch === '?' && !inSingleQuote) {
      index += 1;
      result += `$${index}`;
    } else {
      result += ch;
    }
  }
  return result;
}

function getDbDriver() {
  return USE_POSTGRES ? 'postgres' : 'sqlite';
}

function sanitizePgConnectionString(connStr) {
  if (!connStr || process.env.DATABASE_SSL === 'false') return connStr;
  try {
    const parsed = new URL(connStr);
    // Strip sslmode so our explicit ssl: { rejectUnauthorized: false } option is respected for Supabase pooler
    parsed.searchParams.delete('sslmode');
    return parsed.toString();
  } catch {
    return connStr;
  }
}

function initConnection() {
  if (USE_POSTGRES) {
    if (!pgPool) {
      const { Pool } = require('pg');
      pgPool = new Pool({
        connectionString: sanitizePgConnectionString(POSTGRES_CONN_STR),
        ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false },
        keepAlive: true,
        max: process.env.VERCEL ? 5 : 15,
        idleTimeoutMillis: 20000,
        connectionTimeoutMillis: 20000
      });
      // Prevent idle Supabase/PG socket resets (ECONNRESET) from crashing the Node process
      pgPool.on('error', (err) => {
        console.warn('[PG Pool Idle Error]', err.message);
      });
    }
    return { driver: 'postgres', pool: pgPool };
  }

  if (!sqliteDb) {
    const { DatabaseSync } = require('node:sqlite');
    const isServerless = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
    const dataDir = process.env.DATA_DIR || (isServerless ? path.join(os.tmpdir(), 'attendx-data') : path.join(__dirname, '..', 'data'));
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    const dbPath = path.join(dataDir, 'attendx.db');
    sqliteDb = new DatabaseSync(dbPath);
    sqliteDb.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  }
  return { driver: 'sqlite', db: sqliteDb };
}

async function pgQueryWithRetry(pool, sql, params = []) {
  try {
    return await pool.query(sql, params);
  } catch (err) {
    const msg = String(err?.message || '');
    const transient = /timeout|ECONNRESET|ETIMEDOUT|terminated|Connection ended/i.test(msg);
    if (!transient) throw err;
    await new Promise((r) => setTimeout(r, 250));
    return pool.query(sql, params);
  }
}

async function exec(sql) {
  const conn = initConnection();
  if (conn.driver === 'postgres') {
    await pgQueryWithRetry(conn.pool, sql);
    return;
  }
  conn.db.exec(sql);
}

async function get(sql, params = []) {
  const conn = initConnection();
  if (conn.driver === 'postgres') {
    const res = await pgQueryWithRetry(conn.pool, toPgPlaceholders(sql), params);
    return res.rows[0] || null;
  }
  const row = conn.db.prepare(sql).get(...params);
  return row || null;
}

async function all(sql, params = []) {
  const conn = initConnection();
  if (conn.driver === 'postgres') {
    const res = await pgQueryWithRetry(conn.pool, toPgPlaceholders(sql), params);
    return res.rows;
  }
  return conn.db.prepare(sql).all(...params);
}

async function run(sql, params = []) {
  const conn = initConnection();
  if (conn.driver === 'postgres') {
    const res = await pgQueryWithRetry(conn.pool, toPgPlaceholders(sql), params);
    return { changes: res.rowCount || 0, lastInsertRowid: res.rows[0]?.id ?? null };
  }
  const info = conn.db.prepare(sql).run(...params);
  return {
    changes: info.changes,
    lastInsertRowid: Number(info.lastInsertRowid || 0)
  };
}

async function insert(sql, params = []) {
  const conn = initConnection();
  if (conn.driver === 'postgres') {
    const hasReturning = /\bRETURNING\b/i.test(sql);
    const finalSql = hasReturning ? sql : `${sql.trim().replace(/;$/, '')} RETURNING id`;
    const res = await pgQueryWithRetry(conn.pool, toPgPlaceholders(finalSql), params);
    return {
      changes: res.rowCount || 0,
      id: res.rows[0]?.id ?? null
    };
  }
  const info = conn.db.prepare(sql).run(...params);
  return {
    changes: info.changes,
    id: Number(info.lastInsertRowid || 0)
  };
}

async function closeDb() {
  if (pgPool) {
    await pgPool.end();
    pgPool = null;
  }
  if (sqliteDb) {
    sqliteDb.close();
    sqliteDb = null;
  }
}

module.exports = {
  getDbDriver,
  initConnection,
  exec,
  get,
  all,
  run,
  insert,
  closeDb
};
