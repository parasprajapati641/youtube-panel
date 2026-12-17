'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IS_WIN = process.platform === 'win32';

const WG_DIR = (() => {
  const raw = (process.env.PROTON_CONFIG_DIR || process.env.WG_CONFIGS_DIR || 'wg-configs').trim();
  return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
})();

const RUNTIME_DIR = (() => {
  const raw = (process.env.WIREPROXY_RUNTIME_DIR || '.wireproxy-runtime').trim();
  return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
})();

const WIREPROXY_EXE = (() => {
  const raw = (process.env.WIREPROXY_EXE || path.join('bin', 'wireproxy.exe')).trim();
  return path.isAbsolute(raw) ? raw : path.resolve(process.cwd(), raw);
})();

const STATE_FILE = path.join(RUNTIME_DIR, '.proton-state.json');

const MAX_SLOTS = IS_WIN
  ? Math.max(1, Math.min(3, parseInt(process.env.PROTON_SLOTS || '3', 10) || 3))
  : Math.max(1, Math.min(10, parseInt(process.env.PROTON_SLOTS || '10', 10) || 10));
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
let rotationCursor = 0;
let initialized = false;
let cleanupHooked = false;

const USE_SUDO_WG = String(process.env.USE_SUDO_WG || '').toLowerCase() === 'true';

function loadState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8') || '{}');
    if (typeof raw.cursor === 'number' && raw.cursor >= 0) {
      rotationCursor = raw.cursor;
    }
    const now = Date.now();
    if (raw.serverCooldown && typeof raw.serverCooldown === 'object') {
      for (const [k, exp] of Object.entries(raw.serverCooldown)) {
        if (exp > now) serverCooldown.set(k, exp);
      }
    }
  } catch (_) {}
}

function saveState() {
  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    const now = Date.now();
    const sc = {};
    for (const [k, exp] of serverCooldown.entries()) {
      if (exp > now) sc[k] = exp;
    }
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify({ cursor: rotationCursor, serverCooldown: sc }, null, 2),
      'utf8'
    );
  } catch (_) {}
}

function runCmd(cmd, args, timeout = 12000) {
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

function getInterfaceIp(ifaceOrPort) {
  const bin = IS_WIN ? 'curl.exe' : 'curl';
  for (let i = 0; i < 2; i++) {
    try {
      const args = IS_WIN
        ? ['-s', '--max-time', '5', '--socks5-hostname', `127.0.0.1:${ifaceOrPort}`, 'https://api.ipify.org']
        : ['-s', '--max-time', '5', '--interface', ifaceOrPort, 'https://api.ipify.org'];
      const out = runCmd(bin, args, 7000).trim();
      if (isPublicIp(out)) return out;
    } catch (_) {}
  }
  return null;
}

function isInterfaceHealthy(ifaceOrPort) {
  const bin = IS_WIN ? 'curl.exe' : 'curl';
  try {
    const args = IS_WIN
      ? ['-s', '--max-time', '7', '--socks5-hostname', `127.0.0.1:${ifaceOrPort}`, 'https://www.youtube.com/']
      : ['-s', '--max-time', '7', '--interface', ifaceOrPort, 'https://www.youtube.com/'];
    const html = runCmd(bin, args, 9000);
    if (!html || html.length < 1000) return false;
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
    .sort()
    .map((fileName) => {
      const fullPath = path.join(WG_DIR, fileName);
      let header = '';
      try {
        header = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/).slice(0, 8).join('\n');
      } catch (_) {}

      const serverMatch = header.match(/#\s*server:\s*(\S+)/i);
      const countryMatch = header.match(/#\s*country:\s*([A-Za-z]{2})/i);

      const server = (serverMatch && serverMatch[1]) || fileName.replace(/\.conf$/i, '');
      const country = ((countryMatch && countryMatch[1]) || fileName.slice(0, 2) || 'US').toUpperCase();

      return { file: fullPath, fileName, server, country };
    })
    .filter((cfg) => (ALLOWED_COUNTRIES.length ? ALLOWED_COUNTRIES.includes(cfg.country) : true));
}

function pickFreeConfig(videoId) {
  const now = Date.now();
  const configs = listConfigs();
  if (!configs.length) return null;

  const total = configs.length;
  for (let offset = 0; offset < total; offset++) {
    const idx = (rotationCursor + offset) % total;
    const cfg = configs[idx];
    if ((serverCooldown.get(cfg.server) || 0) > now) continue;
    if (videoId && (serverVideoCooldown.get(`${cfg.server}|${videoId}`) || 0) > now) continue;
    if (total > 1 && slots.some((s) => s.busy && s.server === cfg.server)) continue;

    rotationCursor = (idx + 1) % total;
    saveState();
    return cfg;
  }

  // Fallback when only 1 config exists and no slot is busy on it
  if (total === 1 && !slots.some((s) => s.busy)) {
    return configs[0];
  }

  return null;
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

function stopWinWireproxy(slot) {
  if (slot.wpProc) {
    try {
      slot.wpProc.kill('SIGTERM');
    } catch (_) {}
    try {
      slot.wpProc.kill('SIGKILL');
    } catch (_) {}
    slot.wpProc = null;
  }
}

async function bringUpSlot(slot, cfg) {
  if (IS_WIN) {
    if (!cfg || !cfg.file) {
      throw new Error('no available WireGuard .conf file in config dir');
    }
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    const slotCfgPath = path.join(RUNTIME_DIR, `slot_${slot.slotIdx}.conf`);
    slot.slotCfgPath = slotCfgPath;

    stopWinWireproxy(slot);
    await sleep(250);

    const content = `WGConfig = ${cfg.file}\r\n[Socks5]\r\nBindAddress = 127.0.0.1:${slot.port}\r\n`;
    fs.writeFileSync(slotCfgPath, content, 'ascii');

    if (!fs.existsSync(WIREPROXY_EXE)) {
      throw new Error(`wireproxy.exe not found at ${WIREPROXY_EXE}`);
    }

    slot.wpProc = spawn(WIREPROXY_EXE, ['-c', slotCfgPath], {
      cwd: process.cwd(),
      stdio: 'ignore',
      windowsHide: true,
      detached: false,
    });
    slot.wpProc.on('error', () => {});

    await sleep(1500);

    const ip = getInterfaceIp(slot.port);
    const now = Date.now();
    if (!ip) {
      throw new Error(`socks ip none on 127.0.0.1:${slot.port} (${cfg.fileName})`);
    }
    if ((ipCooldown.get(ip) || 0) > now || !isInterfaceHealthy(slot.port)) {
      throw new Error(`unhealthy exit on port ${slot.port} (${ip})`);
    }

    slot.server = cfg.server;
    slot.country = cfg.country || 'AUTO';
    slot.ip = ip;
    slot.socks = `socks5://127.0.0.1:${slot.port}`;
    return;
  }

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
  if (IS_WIN) {
    const totalConfigs = listConfigs().length;
    if (totalConfigs > 1) {
      if (slot.ip) ipCooldown.set(slot.ip, Date.now() + 5 * 60 * 1000);
      if (slot.server) {
        serverCooldown.set(slot.server, Date.now() + 5 * 60 * 1000);
        saveState();
      }
    }
    slot.server = null;
    slot.country = null;
    slot.ip = null;
    slot.socks = null;
    slot.busy = false;
    return;
  }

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
  saveState();

  slot.server = null;
  slot.country = null;
  slot.ip = null;
  slot.socks = null;
  slot.busy = false;
}

function ensureInit() {
  if (initialized) return;
  loadState();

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
      wpProc: null,
      slotCfgPath: path.join(RUNTIME_DIR, `slot_${i}.conf`),
      retryAfter: 0,
    });
  }

  initialized = true;
  console.log(
    `[PROTON] Ready | slots=${MAX_SLOTS} | mode=${IS_WIN ? 'wireproxy-win32' : 'wg-gost-linux'} | configs=${configs.length} | dir=${WG_DIR}`
  );

  if (!cleanupHooked) {
    cleanupHooked = true;
    const onExit = () => cleanupAll();
    process.once('SIGINT', onExit);
    process.once('SIGTERM', onExit);
  }
}

async function lease(botName = 'bot', videoId = '') {
  ensureInit();
  const totalConfigs = listConfigs().length;
  const maxAttempts = totalConfigs <= 1 ? 4 : 15;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const nowMs = Date.now();
    const slot = slots.find((s) => !s.busy && (!s.retryAfter || s.retryAfter <= nowMs));
    if (!slot) {
      await sleep(600);
      continue;
    }

    const cfg = pickFreeConfig(videoId);
    if (!cfg) {
      await sleep(600);
      continue;
    }

    slot.busy = true;
    try {
      await bringUpSlot(slot, cfg);
      slot.retryAfter = 0;
      if (videoId && totalConfigs > 1) {
        serverVideoCooldown.set(`${cfg.server}|${videoId}`, Date.now() + IP_VID_COOLDOWN_MS);
      }
      console.log(
        `[PROTON] ${botName} -> slot=${slot.slotIdx} (${slot.iface}) server=${slot.server} ip=${slot.ip} country=${slot.country} socks=${slot.socks}`
      );
      return {
        slotIdx: slot.slotIdx,
        iface: slot.iface,
        server: slot.server,
        ip: slot.ip,
        country: slot.country,
        socks: slot.socks,
      };
    } catch (err) {
      if (cfg?.server && totalConfigs > 1) {
        serverCooldown.set(cfg.server, Date.now() + 15 * 60 * 1000);
        saveState();
      }
      slot.retryAfter = Date.now() + 1500;
      console.warn(
        `[PROTON] slot=${slot.slotIdx} failed for ${cfg?.server || 'none'} (attempt ${attempt + 1}/${maxAttempts}): ${err.message}`
      );
      bringDownSlot(slot);
      await sleep(300);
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
    if (IS_WIN) stopWinWireproxy(slot);
  }
}

module.exports = {
  lease,
  release,
  cleanupAll,
};