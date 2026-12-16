require('dotenv').config();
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
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdnjs.cloudflare.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com', 'https://cdnjs.cloudflare.com', 'data:'],
        imgSrc: ["'self'", 'data:', 'blob:'],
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
app.use('/api', adminRoutes);

// Explicitly serve allowed frontend assets only (never expose server/db/config files)
const ROOT_DIR = __dirname;
const ALLOWED_ROOT_FILES = new Set([
  'index.html',
  'style.css',
  'script.js',
  'ai-workspace.js',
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
