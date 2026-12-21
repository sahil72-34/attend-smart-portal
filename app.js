require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const helmet = require('helmet');
const compression = require('compression');
const cookieParser = require('cookie-parser');

const { getDbDriver } = require('./db');
const { createSchema } = require('./db/schema');
const { seedDatabase } = require('./db/seed');

const authRoutes = require('./routes/auth');
const employeeRoutes = require('./routes/employees');
const attendanceRoutes = require('./routes/attendance');
const safetyRoutes = require('./routes/safety');
const penaltyRoutes = require('./routes/penalties');
const reportRoutes = require('./routes/reports');
const { router: adminRoutes } = require('./routes/admin');
const projectRoutes = require('./routes/projects');
const taskRoutes = require('./routes/tasks');
const documentRoutes = require('./routes/documents');
const gpsRoutes = require('./routes/gps');
const leaveRoutes = require('./routes/leaves');

const app = express();

// Trust reverse proxies (Vercel, Render, Railway, Cloudflare, Nginx)
app.set('trust proxy', true);

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://cdnjs.cloudflare.com'],
        scriptSrcAttr: ["'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'https://cdnjs.cloudflare.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:', 'https://server.arcgisonline.com', 'https://*.tile.openstreetmap.org'],
        frameSrc: ["'self'", 'https://www.openstreetmap.org'],
        connectSrc: ["'self'"]
      }
    },
    crossOriginEmbedderPolicy: false
  })
);
app.use(compression());
app.use(cookieParser());
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Global lightweight API rate limiter (protects against abuse across web & mobile clients)
const apiRateBuckets = new Map();
app.use('/api', (req, res, next) => {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const now = Date.now();
  let bucket = apiRateBuckets.get(ip);
  if (!bucket || now > bucket.resetAt) {
    bucket = { count: 0, resetAt: now + 60000 };
    apiRateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (bucket.count > 400) {
    return res.status(429).json({ error: 'API rate limit exceeded. Please retry shortly.' });
  }
  next();
});

let initPromise = null;
function ensureInitialized() {
  if (!initPromise) {
    initPromise = (async () => {
      await createSchema();
      await seedDatabase();
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

app.use('/api', async (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  try {
    await ensureInitialized();
    next();
  } catch (err) {
    console.error('[DB Init Error]', err);
    res.status(500).json({ error: 'Database initialization error.' });
  }
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'AttendX Pro Smart Portal',
    driver: getDbDriver(),
    timestamp: new Date().toISOString()
  });
});

app.use('/api/auth', authRoutes);
app.use('/api/employees', employeeRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/safety', safetyRoutes);
app.use('/api/penalties', penaltyRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/projects', projectRoutes);
app.use('/api/tasks', taskRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/gps', gpsRoutes);
app.use('/api/leaves', leaveRoutes);
app.use('/api', adminRoutes);

// Android APK catalog endpoint
const ANDROID_BUILDS_DIR = path.join(__dirname, 'android-builds');
app.get('/api/app-downloads', (_req, res) => {
  const expected = [
    { id: 'employee', name: 'TEJASKP Employee App', file: 'tejaskp-employee-release.apk', package_id: 'com.tejaskp.employee' },
    { id: 'admin', name: 'TEJASKP Admin App', file: 'tejaskp-admin-release.apk', package_id: 'com.tejaskp.admin' },
    { id: 'manager', name: 'TEJASKP Manager App', file: 'tejaskp-manager-release.apk', package_id: 'com.tejaskp.manager' }
  ];
  const apps = expected.map((a) => {
    const fp = path.join(ANDROID_BUILDS_DIR, a.file);
    const exists = fs.existsSync(fp);
    const sizeBytes = exists ? fs.statSync(fp).size : 0;
    return { ...a, available: exists, size_bytes: sizeBytes, download_url: exists ? `/downloads/${a.file}` : null };
  });
  res.json({ apps });
});

app.get('/downloads/:file', (req, res, next) => {
  const safeName = path.basename(String(req.params.file || ''));
  if (!/^tejaskp-(employee|admin|manager)-release\.apk$/.test(safeName)) return next();
  const fp = path.join(ANDROID_BUILDS_DIR, safeName);
  if (!fs.existsSync(fp)) return res.status(404).json({ error: 'APK build not found.' });
  res.setHeader('Content-Type', 'application/vnd.android.package-archive');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(fp);
});

// Explicitly serve allowed frontend assets only (never expose server/db/config files)
const ROOT_DIR = __dirname;
const ALLOWED_ROOT_FILES = new Set([
  'index.html',
  'style.css',
  'script.js',
  'ai-workspace.js',
  'gps-portal.js',
  'manifest.json',
  'sw.js'
]);

app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(path.join(ROOT_DIR, 'index.html'));
});

app.use('/icons', express.static(path.join(ROOT_DIR, 'icons'), { maxAge: '1h' }));

app.get('/:file', (req, res, next) => {
  if (ALLOWED_ROOT_FILES.has(req.params.file)) {
    const filePath = path.join(ROOT_DIR, req.params.file);
    res.setHeader('Cache-Control', 'no-cache, must-revalidate');
    return res.sendFile(filePath);
  }
  next();
});

app.use('/api/*', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

// SPA fallback to index.html for unknown frontend routes
app.get('*', (req, res) => {
  res.sendFile(path.join(ROOT_DIR, 'index.html'));
});

module.exports = { app, ensureInitialized };
