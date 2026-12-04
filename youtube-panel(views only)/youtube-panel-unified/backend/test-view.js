'use strict';

require('dotenv').config();
const mongoose = require('mongoose');
const botService = require('./bot/services/bot.service');

const VIDEO_URL = 'https://youtu.be/VBwUBPuVshE?si=cx1r7a1Ihe7_y94O'; // અહીં તમારો અસલી Video ID મૂકો

(async () => {
  try {
    const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI || process.env.DB_URI;
    if (mongoUri) {
      await mongoose.connect(mongoUri).catch((e) => {
        console.warn('MongoDB skip for local test:', e.message);
      });
    }

    const res = await botService.processViews(VIDEO_URL, {
      botCount: 1,
      onProgress: (r) => console.log('PROGRESS:', JSON.stringify(r)),
    });

    console.log('RESULT:', JSON.stringify(res, null, 2));
  } catch (err) {
    console.error('TEST_ERR:', err.message);
  } finally {
    await mongoose.disconnect().catch(() => {});
    process.exit(0);
  }
})();