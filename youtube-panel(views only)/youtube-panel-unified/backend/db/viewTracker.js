'use strict';

const fs = require('fs');
const path = require('path');

const LOG_FILE = path.join(__dirname, '..', 'data', 'views_log.json');

if (!fs.existsSync(path.dirname(LOG_FILE))) {
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
}

class ViewTracker {
  constructor() {
    this.views = [];
    this.loadLogs();
  }

  loadLogs() {
    try {
      if (fs.existsSync(LOG_FILE)) {
        const raw = fs.readFileSync(LOG_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        this.views = Array.isArray(parsed) ? parsed : [];
      }
    } catch (_) {
      this.views = [];
    }
  }

  saveLogs() {
    try {
      fs.writeFileSync(LOG_FILE, JSON.stringify(this.views, null, 2), 'utf8');
    } catch (_) {}
  }

  addView(botName, videoUrl, fpHash, status = 'active', watchDuration = 0) {
    const entry = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
      botName: String(botName || 'bot'),
      videoUrl: String(videoUrl || ''),
      fpHash: String(fpHash || ''),
      timestamp: Date.now(),
      status,
      watchDuration: Number(watchDuration) || 0,
    };
    this.views.push(entry);
    if (this.views.length > 5000) {
      this.views.shift();
    }
    this.saveLogs();
    return entry;
  }

  getActiveViewsCount() {
    return this.views.filter((v) => v.status === 'active').length;
  }

  markAsDropped(viewId) {
    const view = this.views.find((v) => v.id === viewId);
    if (view) {
      view.status = 'dropped';
      view.droppedAt = Date.now();
      this.saveLogs();
      return true;
    }
    return false;
  }

  getStats() {
    const total = this.views.length;
    const active = this.views.filter((v) => v.status === 'active').length;
    const dropped = this.views.filter((v) => v.status === 'dropped').length;
    return { total, active, dropped };
  }
}

module.exports = new ViewTracker();