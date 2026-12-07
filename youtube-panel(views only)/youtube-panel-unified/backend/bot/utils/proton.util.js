'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const WG_DIR = (() => {
  const raw = (process.env.PROTON_CONFIG_DIR || process.env.WG_CONFIGS_DIR || 'wg-configs').trim();
  return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
})();

const MAX_SLOTS = Math.max(1, Math.min(10, parseInt(process.env.PROTON_SLOTS || '10', 10) || 10));
const IFACE_PREFIX = (process.env.PROTON_IFACE_PREFIX || 'wgp').trim();
const BASE_PORT = parseInt(process.env.PROTON_SOCKS_PORT_BASE || '20000', 10) || 20000;
const ALLOWED_COUNTRIES = (process.env.PROTON_COUNTRIES || '')
  .split(',')
  .map((c) => c.trim().toUpperCase())
  .filter(Boolean);
const IP_VID_COOLDOWN_MS =
  Math.max(1, parseInt(process.env.IP_VIDEO_COOLDOWN_MIN || '30', 10) || 30) * 60 * 1000;

const slots = [];
const serverCooldown = new Map();
const serverVideoCooldown = new Map();
const ipCooldown = new Map();
let initialized = false;
let cleanupHooked = false;

const USE_SUDO_WG = String(process.env.USE_SUDO_WG || '').toLowerCase() === 'true';

function runCmd(cmd, args, timeout = 30000) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function wgCmd(args, timeout = 30000) {
  if (USE_SUDO_WG) {
    return runCmd('sudo', ['-n', 'wg-quick', ...args], timeout);
  }
  return runCmd('wg-quick', args, timeout);
}

function isPublicIp(ip) {
  if (!ip || !/^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip).trim())) return false;
  const parts = String(ip).trim().split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => isNaN(n) || n < 0 || n > 255)) return false;
  if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return false;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return false;
  if (parts[0] === 192 && parts[1] === 168) return false;
  if (parts[0] === 169 && parts[1] === 254) return false;
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return false;
  return true;
}

function getInterfaceIp(iface) {
  for (let i = 0; i < 3; i++) {
    try {
      const out = runCmd('curl', ['-s', '--max-time', '8', '--interface', iface, 'https://api.ipify.org'], 12000).trim();
      if (isPublicIp(out)) return out;
    } catch (_) {}
    try {
      execFileSync('sleep', ['1.5'], { stdio: 'ignore', timeout: 4000 });
    } catch (_) {}
  }
  return null;
}

function isInterfaceHealthy(iface) {
  try {
    const html = runCmd('curl', ['-s', '--max-time', '12', '--interface', iface, 'https://www.youtube.com/'], 16000);
    if (!html || html.length < 1500) return false;
    if (/unusual traffic|confirm you.re not a robot/i.test(html)) return false;
    return true;
  } catch (_) {
    return false;
  }
}

function listConfigs() {
  if (!fs.existsSync(WG_DIR)) return [];
  const regexSlotConf = new RegExp(`^${IFACE_PREFIX}\\d+\\.conf$`, 'i');

  return fs
    .readdirSync(WG_DIR)
    .filter((f) => f.endsWith('.conf') && !regexSlotConf.test(f))
    .map((fileName) => {
      const fullPath = path.join(WG_DIR, fileName);
      let header = '';
      try {
        header = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/).slice(0, 8).join('\n');
      } catch (_) {}

      const serverMatch = header.match(/#\s*server:\s*(\S+)/i);
      const countryMatch = header.match(/#\s*country:\s*([A-Za-z]{2})/i);

      const server = (serverMatch && serverMatch[1]) || fileName.replace(/\.conf$/i, '');
      const country = ((countryMatch && countryMatch[1]) || 'US').toUpperCase();

      return { file: fullPath, fileName, server, country };
    })
    .filter((cfg) => (ALLOWED_COUNTRIES.length ? ALLOWED_COUNTRIES.includes(cfg.country) : true));
}

function pickFreeConfig(videoId) {
  const now = Date.now();
  const configs = listConfigs();
  const available = configs.filter((cfg) => {
    if ((serverCooldown.get(cfg.server) || 0) > now) return false;
    if (videoId && (serverVideoCooldown.get(`${cfg.server}|${videoId}`) || 0) > now) return false;
    if (slots.some((s) => s.busy && s.server === cfg.server)) return false;
    return true;
  });

  if (!available.length) return null;
  return available[Math.floor(Math.random() * available.length)];
}

function stopGost(slot) {
  if (slot.gostProc) {
    try {
      slot.gostProc.kill('SIGTERM');
    } catch (_) {}
    try {
      slot.gostProc.kill('SIGKILL');
    } catch (_) {}
    slot.gostProc = null;
  }
}

async function bringUpSlot(slot, cfg) {
  const slotConfPath = path.join(WG_DIR, `${slot.iface}.conf`);
  fs.copyFileSync(cfg.file, slotConfPath);

  try {
    wgCmd(['down', slot.iface], 20000);
  } catch (_) {}

  wgCmd(['up', slotConfPath], 30000);

  stopGost(slot);
  slot.gostProc = spawn(
    'gost',
    ['-L', `socks5://127.0.0.1:${slot.port}?interface=${slot.iface}`],
    { stdio: 'ignore', detached: false }
  );

  slot.gostProc.on('error', (err) => {
    console.error(`[PROTON] gost error on ${slot.iface}:${slot.port}: ${err.message}`);
  });

  await sleep(1000);

  const ip = getInterfaceIp(slot.iface);
  const now = Date.now();
  if (!ip) {
    throw new Error(`private ip none on ${slot.iface}`);
  }
  if ((ipCooldown.get(ip) || 0) > now || !isInterfaceHealthy(slot.iface)) {
    throw new Error(`unhealthy exit on ${slot.iface} (${ip})`);
  }

  slot.server = cfg.server;
  slot.country = cfg.country;
  slot.ip = ip;
  slot.socks = `socks5://127.0.0.1:${slot.port}`;
}

function bringDownSlot(slot) {
  stopGost(slot);
  try {
    wgCmd(['down', slot.iface], 20000);
  } catch (_) {}

  const slotConfPath = path.join(WG_DIR, `${slot.iface}.conf`);
  try {
    if (fs.existsSync(slotConfPath)) fs.unlinkSync(slotConfPath);
  } catch (_) {}

  if (slot.server) serverCooldown.set(slot.server, Date.now() + 5 * 60 * 1000);
  if (slot.ip) ipCooldown.set(slot.ip, Date.now() + 10 * 60 * 1000);

  slot.server = null;
  slot.country = null;
  slot.ip = null;
  slot.socks = null;
  slot.busy = false;
}

function ensureInit() {
  if (initialized) return;
  if (!fs.existsSync(WG_DIR)) {
    throw new Error(`Proton config folder not found: ${WG_DIR}`);
  }
  const configs = listConfigs();
  if (!configs.length) {
    throw new Error(`No valid Proton .conf files found in ${WG_DIR}`);
  }

  for (let i = 0; i < MAX_SLOTS; i++) {
    slots.push({
      slotIdx: i,
      iface: `${IFACE_PREFIX}${i}`,
      port: BASE_PORT + i,
      server: null,
      country: null,
      ip: null,
      socks: null,
      busy: false,
      gostProc: null,
    });
  }

  initialized = true;
  console.log(`[PROTON] Ready | slots=${MAX_SLOTS} | configs=${configs.length} | dir=${WG_DIR}`);

  if (!cleanupHooked) {
    cleanupHooked = true;
    const onExit = () => cleanupAll();
    process.once('SIGINT', onExit);
    process.once('SIGTERM', onExit);
  }
}

async function lease(botName = 'bot', videoId = '') {
  ensureInit();

  for (let attempt = 0; attempt < 20; attempt++) {
    const slot = slots.find((s) => !s.busy);
    if (!slot) {
      await sleep(1500);
      continue;
    }

    const cfg = pickFreeConfig(videoId);
    if (!cfg) {
      await sleep(1500);
      continue;
    }

    slot.busy = true;
    try {
      await bringUpSlot(slot, cfg);
      if (videoId) {
        serverVideoCooldown.set(`${slot.server}|${videoId}`, Date.now() + IP_VID_COOLDOWN_MS);
      }
      console.log(`[PROTON] ${botName} -> slot=${slot.slotIdx} (${slot.iface}) server=${slot.server} ip=${slot.ip} country=${slot.country} socks=${slot.socks}`);
      return {
        slotIdx: slot.slotIdx,
        iface: slot.iface,
        server: slot.server,
        ip: slot.ip,
        country: slot.country,
        socks: slot.socks,
      };
    } catch (err) {
      if (/private ip/i.test(err.message) && cfg?.server) {
        serverCooldown.set(cfg.server, Date.now() + 12 * 3600 * 1000);
      }
      console.warn(`[PROTON] slot=${slot.slotIdx} failed for ${cfg.server}: ${err.message}`);
      bringDownSlot(slot);
      await sleep(700);
    }
  }

  throw new Error('No healthy Proton WireGuard exit slot available');
}

function release(slotIdx) {
  const slot = slots[slotIdx];
  if (!slot) return;
  bringDownSlot(slot);
}

function cleanupAll() {
  for (const slot of slots) {
    bringDownSlot(slot);
  }
}

module.exports = {
  lease,
  release,
  cleanupAll,
};