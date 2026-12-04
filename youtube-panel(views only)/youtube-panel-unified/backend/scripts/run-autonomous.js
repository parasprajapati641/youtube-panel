'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const dns = require('dns');
try { dns.setServers(['8.8.8.8', '1.1.1.1']); } catch (_) {}
const mongoose = require('mongoose');
const autonomousSmm = require('../bot/services/autonomous-smm.service');

(async () => {
  const mode = (process.argv[2] || 'accounts').toLowerCase();
  const arg3 = process.argv[3] || '20';
  const arg4 = process.argv[4] || '';
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!mongoUri) { console.error('MONGO_URI missing in .env'); process.exit(1); }
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 15000 });
  console.log('[DB] Connected');
  try {
    if (mode === 'accounts') {
      const res = await autonomousSmm.harvestAccounts(parseInt(arg3, 10) || 20);
      console.log('[DONE] Accounts:', res);
    } else {
      const res = await autonomousSmm.runOrder({ type: mode, url: arg3, count: parseInt(arg4, 10) || 10 });
      console.log('[DONE] Order result:', Array.isArray(res) ? res.length + ' items' : res);
    }
  } finally {
    await mongoose.disconnect().catch(() => {});
    process.exit(0);
  }
})();
