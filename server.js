const { app, ensureInitialized } = require('./app');
const { createDatabaseBackup } = require('./routes/admin');
const { runAttendanceAutomation } = require('./services/automation');
const { getDbDriver } = require('./db');

const PORT = parseInt(process.env.PORT || '3000', 10);

async function start() {
  await ensureInitialized();

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`AttendX Pro Smart Portal running on http://localhost:${PORT} (DB: ${getDbDriver()})`);
  });

  // Regular attendance automation every 5 minutes in persistent server mode
  const autoTimer = setInterval(async () => {
    try {
      await runAttendanceAutomation('auto-scheduler');
    } catch (err) {
      console.error('[AttendanceAutomation Error]', err.message);
    }
  }, 5 * 60 * 1000);
  if (autoTimer.unref) autoTimer.unref();

  // Automatic periodic backup every 24 hours (when running as persistent server)
  const BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;
  const timer = setInterval(async () => {
    try {
      await createDatabaseBackup('auto-scheduler');
      console.log('[AutoBackup] Daily database snapshot saved.');
    } catch (err) {
      console.error('[AutoBackup Error]', err.message);
    }
  }, BACKUP_INTERVAL_MS);
  if (timer.unref) timer.unref();

  return server;
}

if (require.main === module) {
  start().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

app.start = start;
module.exports = app;
