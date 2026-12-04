'use strict';

require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const dns = require('dns');
try { dns.setServers(['8.8.8.8', '1.1.1.1']); } catch (_) {}
const mongoose = require('mongoose');
const autonomousSmm = require('../bot/services/autonomous-smm.service');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const videoUrl = process.argv[2];
  const totalTarget = Math.max(1, parseInt(process.argv[3] || '500', 10) || 500);
  if (!videoUrl) { console.error('Usage: node scripts/run-500-safe.js <VIDEO_URL> 500'); process.exit(1); }
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!mongoUri) { console.error('MONGO_URI missing in .env'); process.exit(1); }
  await mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 15000 });
  console.log('[DB] Connected | Target:', totalTarget);
  let completed = 0, batchNo = 0;
  try {
    while (completed < totalTarget) {
      batchNo++;
      const batchSize = Math.min(totalTarget - completed, 75 + Math.floor(Math.random() * 21));
      console.log('[BATCH ' + batchNo + '] Running ' + batchSize + ' views (' + completed + '/' + totalTarget + ')');
      await autonomousSmm.runOrder({ type: 'views', url: videoUrl, count: batchSize });
      completed += batchSize;
      if (completed < totalTarget) {
        const waitMin = 30 + Math.floor(Math.random() * 16);
        console.log('[WAIT] ' + waitMin + ' minutes...');
        await sleep(waitMin * 60 * 1000);
      }
    }
    console.log('[COMPLETE] Total:', completed);
  } finally {
    await mongoose.disconnect().catch(() => {});
    process.exit(0);
  }
})();
