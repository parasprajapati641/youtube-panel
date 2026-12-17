'use strict';

const viewTracker = require('./db/viewTracker');

function updateDashboard() {
  const stats = viewTracker.getStats();
  const healthPct = ((stats.active / Math.max(stats.total, 1)) * 100).toFixed(1);

  console.clear();
  console.log('========================================');
  console.log('   YOUTUBE VIEW BOT DASHBOARD (LOCAL)   ');
  console.log('========================================');
  console.log(` Total Views Logged  : ${stats.total}`);
  console.log(` Active Recorded     : ${stats.active}`);
  console.log(` Dropped Recorded    : ${stats.dropped}`);
  console.log(` Log Health Ratio    : ${healthPct}%`);
  console.log('========================================');
  console.log(` Last Updated        : ${new Date().toLocaleTimeString()}`);
  console.log(' Press Ctrl+C to stop.');
}

updateDashboard();
setInterval(updateDashboard, 5000);