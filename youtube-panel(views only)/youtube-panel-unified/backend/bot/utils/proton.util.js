'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const CONFIG_DIR = process.env.PROTON_CONFIG_DIR || path.join(process.cwd(), 'wg-configs');
const SLOT_COUNT = Math.max(1, parseInt(process.env.PROTON_SLOTS || '20', 10) || 20);
const IFACE_PREFIX = process.env.PROTON_IFACE_PREFIX || 'wgp';
const VIDEO_IP_COOLDOWN_MS = Math.max(60, parseInt(process.env.IP_VIDEO_COOLDOWN_MIN || '30', 10) || 30) * 60 * 1000;

const slots = [];
const serverCooldown = new Map();
const serverVideoCooldown = new Map();
const ipCooldown = new Map();

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', timeout: opts.timeout || 30000, ...opts });
}

function ifaceIp(iface) {
  try {
    return sh('curl', ['-s', '--max-time', '8', '--interface', iface, 'https://api.ipify.org']).trim();
  } catch (_) {
    return null;
  }
}

function ifaceYoutubeOk(iface) {
  try {
    const body = sh('curl', ['-s', '--max-time', '12', '--interface', iface, 'https://www.youtube.com/'], { timeout: 15000 });
    if (!body || body.length < 2000) return false;
    if (/unusual traffic|captcha|confirm you/i.test(body)) return false;
    return true;
  } catch (_) {
    return false;
  }
}

function listConfigs() {
  if (!fs.existsSync(CONFIG_DIR)) return [];
  return fs.readdirSync(CONFIG_DIR)
    .filter((f) => f.endsWith('.conf') && !f.startsWith(IFACE_PREFIX))
    .map((f) => {
      const full = path.join(CONFIG_DIR, f);
      const head = fs.readFileSync(full, 'utf8').split('\n').slice(0, 6).join('\n');
      const server = (head.match(/#\s*server:\s*(\S+)/i) || [])[1] || f.replace(/\.conf$/, '');
      const country = ((head.match(/#\s*country:\s*([A-Z]{2})/i) || [])[1] || 'US').toUpperCase();
      return { file: full, server, country };
    });
}

const ALLOWED_COUNTRIES = (process.env.PROTON_COUNTRIES || 'US,GB,CA')
  .split(',')
  .map((c) => c.trim().toUpperCase())
  .filter(Boolean);

function usable(config, videoId) {
  if (serverCooldown.get(config.server) > Date.now()) return false;
  if (videoId && serverVideoCooldown.get(`${config.server}|${videoId}`) > Date.now()) return false;
  if (slots.some((s) => s.server === config.server)) return false;
  return true;
}

function pickConfig(videoId) {
  const all = listConfigs().filter((c) => ALLOWED_COUNTRIES.includes(c.country));
  const free = all.filter((c) => usable(c, videoId));
  if (!free.length) return null;
  return free[Math.floor(Math.random() * free.length)];
}

function bringUp(slot, config) {
  const target = path.join(CONFIG_DIR, `${slot.iface}.conf`);
  fs.copyFileSync(config.file, target);
  try {
    sh('sudo', ['wg-quick', 'down', target]);
  } catch (_) {}
  sh('sudo', ['wg-quick', 'up', target]);
  slot.configFile = config.file;
  slot.server = config.server;
  slot.country = config.country;
  slot.ip = ifaceIp(slot.iface);
  slot.busy = true;
  slot.since = Date.now();
}

function bringDown(slot) {
  const target = path.join(CONFIG_DIR, `${slot.iface}.conf`);
  try {
    sh('sudo', ['wg-quick', 'down', target]);
  } catch (_) {}
  if (slot.server) {
    serverCooldown.set(slot.server, Date.now() + 5 * 60 * 1000);
    if (slot.ip) ipCooldown.set(slot.ip, Date.now() + 10 * 60 * 1000);
  }
  slot.server = null;
  slot.ip = null;
  slot.busy = false;
  slot.configFile = null;
}

function init() {
  if (!fs.existsSync(CONFIG_DIR)) {
    throw new Error(`Proton config dir missing: ${CONFIG_DIR}`);
  }
  if (!slots.length) {
    for (let i = 0; i < SLOT_COUNT; i++) {
      slots.push({
        idx: i,
        iface: `${IFACE_PREFIX}${i}`,
        server: null,
        ip: null,
        country: null,
        busy: false,
        fails: 0,
        since: 0,
      });
    }
  }
  console.log(`[PROTON] ${SLOT_COUNT} slots ready | countries=${ALLOWED_COUNTRIES.join(',')}`);
}

async function lease(botId, videoId) {
  if (!slots.length) init();
  for (let attempt = 0; attempt < 12; attempt++) {
    const slot = slots.find((s) => !s.busy);
    if (!slot) {
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }

    const config = pickConfig(videoId);
    if (!config) {
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }

    slot.busy = true;
    try {
      bringUp(slot, config);
      if (!slot.ip || ipCooldown.get(slot.ip) > Date.now() || !ifaceYoutubeOk(slot.iface)) {
        throw new Error('exit unusable');
      }
      if (videoId) {
        serverVideoCooldown.set(`${slot.server}|${videoId}`, Date.now() + VIDEO_IP_COOLDOWN_MS);
      }
      console.log(`[PROTON] lease ${botId} -> slot ${slot.idx} ${slot.server} ${slot.ip} (${slot.country})`);
      return {
        iface: slot.iface,
        server: slot.server,
        ip: slot.ip,
        country: slot.country,
        slotIdx: slot.idx,
      };
    } catch (err) {
      slot.fails++;
      console.warn(`[PROTON] slot ${slot.idx} fail: ${err.message}`);
      bringDown(slot);
      if (slot.fails > 20) slot.fails = 0;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  throw new Error('No Proton exit available');
}

function release(slotIdx) {
  const slot = slots[slotIdx];
  if (!slot) return;
  bringDown(slot);
}

function stats() {
  return { slots: slots.length, busy: slots.filter((s) => s.busy).length };
}

module.exports = { init, lease, release, stats, CONFIG_DIR };