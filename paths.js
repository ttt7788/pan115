'use strict';
const path = require('path');
const DATA_ROOT = process.env.PAN115_DATA_DIR ? path.resolve(process.env.PAN115_DATA_DIR) : __dirname;
module.exports = {
  DATA_ROOT,
  configPath: path.join(DATA_ROOT, 'config.json'),
  dataDir: path.join(DATA_ROOT, 'data'),
  logDir: process.env.PAN115_LOG_DIR || path.join(DATA_ROOT, 'logs'),
  strmDir: path.join(DATA_ROOT, 'strm'),
  imgCacheDir: path.join(DATA_ROOT, 'data', 'imgcache')
};
