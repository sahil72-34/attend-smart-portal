const { app, ensureInitialized } = require('../app');

module.exports = async (req, res) => {
  await ensureInitialized();
  return app(req, res);
};
