'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { chromium } = require('patchright');
const Bot = require('../models/bot.model');
const BotLike = require('../models/botLike.model');
const ViewBot = require('../models/viewBot.model');
const { normalizeCookies, hasAuthCookies } = require('../utils/cookie.util');
const viewTracker = require('../../db/viewTracker');
const { findChromePath, vmwareArgs } = require('../utils/browser.util');
const {
  buildFingerprint,
  contextOptionsFromFp,
  fingerprintInitScript,
  logFingerprint,
  clientHintHeaders,
  initScriptPayload,
  simulateHumanBehavior,
  humanClick,
  humanScroll,
} = require('../utils/fingerprint.util');
const { adPolicy, midRollTargets } = require('../utils/adPolicy.util');
const proton = require('../utils/proton.util');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const navTimeout = () => parseInt(process.env.NAV_TIMEOUT_MS || '45000', 10) || 45000;
const actionTimeout = () => parseInt(process.env.ACTION_TIMEOUT_MS || '25000', 10) || 25000;

const ROUTE_WEIGHTS = {
  search: 28,
  channel: 24,
  browse: 20,
  other: 16,
  external: 12,
};

const recentRoutesBySeed = new Map();
const burnedServerUntil = new Map();

function seededRng(seedStr) {
  let h = crypto.createHash('sha256').update(String(seedStr)).digest();
  let i = 0;
  return () => {
    if (i + 4 > h.length) {
      h = crypto.createHash('sha256').update(h).digest();
      i = 0;
    }
    const v = h.readUInt32BE(i) / 0xffffffff;
    i += 4;
    return v;
  };
}

function getBotConcurrency(totalBots) {
  const IS_WIN = process.platform === 'win32';
  const total = Math.max(1, parseInt(totalBots, 10) || 1);
  const envSlots = parseInt(process.env.PROTON_SLOTS || '0', 10) || 0;
  const defaultCap = IS_WIN ? 3 : 10;
  const envCap = envSlots > 0 ? Math.min(envSlots, defaultCap) : defaultCap;

  const minRaw = process.env.BOT_CONCURRENCY_MIN;
  const maxRaw = process.env.BOT_CONCURRENCY_MAX;
  const percentRaw = process.env.BOT_CONCURRENCY_PERCENT || process.env.BOT_CONCURRENCY_PER_100;

  const min = Math.max(1, parseInt(minRaw !== undefined && minRaw !== '' ? minRaw : '1', 10) || 1);
  const max = Math.max(1, parseInt(maxRaw !== undefined && maxRaw !== '' ? maxRaw : '2', 10) || 2);
  const percent = Math.max(1, parseInt(percentRaw !== undefined && percentRaw !== '' ? percentRaw : '10', 10) || 10);

  let c = Math.round((total * percent) / 100);
  if (c < min) c = min;
  if (c > max) c = max;
  c = Math.min(c, envCap);
  return Math.min(Math.max(1, c), total);
}

async function runWithConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const i = nextIndex++;
      if (i >= items.length) return;
      try {
        results[i] = await workerFn(items[i], i);
      } catch (err) {
        results[i] = { success: false, error: err?.message || String(err) };
      }
    }
  }

  const n = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: n }, () => worker()));
  return results;
}

const DEFAULT_COMMENTS = [
  'Nice video! 🔥',
  'Great content, keep it up!',
  'Really enjoyed this 👍',
  'Awesome, thanks for sharing!',
  'Love this video ❤️',
  'Very informative and helpful!',
];

function resolveProfilesRoot() {
  const envRoot = (process.env.PROFILES_ROOT || '').trim();
  if (!envRoot || envRoot === '/profiles' || envRoot === '\\profiles' || envRoot === '/profiles/' || envRoot === 'profiles') {
    return path.join(process.cwd(), 'profiles');
  }
  return path.isAbsolute(envRoot) ? envRoot : path.resolve(process.cwd(), envRoot);
}

const PROFILES_ROOT = resolveProfilesRoot();
if (!fs.existsSync(PROFILES_ROOT)) {
  fs.mkdirSync(PROFILES_ROOT, { recursive: true });
}

function profileDir(botName) {
  let safe = String(botName).replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!/^view_bot_/i.test(safe)) {
    safe = !safe.toLowerCase().startsWith('bot_') && !safe.toLowerCase().startsWith('bot-')
      ? `bot_${safe}`
      : safe.replace(/^bot[-_]/i, 'bot_');
  }
  const dir = path.join(PROFILES_ROOT, safe);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const viewProfileName = (n) => `view_bot_${String(Math.max(1, parseInt(n, 10) || 1)).padStart(6, '0')}`;

const VIEW_COOLDOWN_MS = () => {
  const h = parseInt(process.env.VIEW_COOLDOWN_HOURS || '48', 10);
  return Math.max(1, isNaN(h) ? 48 : h) * 3600 * 1000;
};

function viewCooldownPath(profileName) {
  return path.join(profileDir(profileName), '.view_cooldown.json');
}

function loadViewCooldown(profileName) {
  try {
    const p = viewCooldownPath(profileName);
    if (!fs.existsSync(p)) return {};
    return JSON.parse(fs.readFileSync(p, 'utf8') || '{}') || {};
  } catch (_) {
    return {};
  }
}

function saveViewCooldown(profileName, data) {
  try {
    fs.writeFileSync(viewCooldownPath(profileName), JSON.stringify(data, null, 2), 'utf8');
  } catch (_) {}
}

function isViewProfileOnCooldown(profileName, videoId) {
  if (!videoId) return false;
  const ts = loadViewCooldown(profileName)[videoId];
  return !!ts && Date.now() - ts < VIEW_COOLDOWN_MS();
}

function markViewProfileWatched(profileName, videoId) {
  if (!videoId) return;
  const data = loadViewCooldown(profileName);
  const cutoff = Date.now() - 30 * 86400 * 1000;
  for (const k of Object.keys(data)) {
    if (data[k] < cutoff) delete data[k];
  }
  data[videoId] = Date.now();
  saveViewCooldown(profileName, data);
}

function extractYoutubeVideoId(url) {
  try {
    const u = String(url || '');
    const m =
      u.match(/[?&]v=([a-zA-Z0-9_-]{6,})/) ||
      u.match(/youtu\.be\/([a-zA-Z0-9_-]{6,})/) ||
      u.match(/\/shorts\/([a-zA-Z0-9_-]{6,})/) ||
      u.match(/\/live\/([a-zA-Z0-9_-]{6,})/) ||
      u.match(/\/embed\/([a-zA-Z0-9_-]{6,})/);
    return m ? m[1] : null;
  } catch (_) {
    return null;
  }
}

async function pickGuestViewProfiles(count, videoId) {
  const need = Math.max(1, parseInt(count, 10) || 1);
  const total = Math.max(need * 3, parseInt(process.env.VIEW_PROFILE_POOL_MAX || '100000', 10) || 100000);
  const picked = new Map();

  const dbWarmed = await ViewBot.find({ sessionExpired: { $ne: true }, warmed: true })
    .select('profileName warmed')
    .limit(need * 2)
    .lean()
    .catch(() => []);

  for (const row of dbWarmed) {
    if (picked.size >= need) break;
    const name = row?.profileName;
    if (!name || picked.has(name)) continue;
    if (isViewProfileOnCooldown(name, videoId)) continue;
    const dir = profileDir(name);
    const isWarmed = Boolean(row?.warmed) || fs.existsSync(path.join(dir, '.warmed_ok.json'));
    picked.set(name, { name, warmed: isWarmed });
  }

  let guard = 0;
  while (picked.size < need && guard < need * 35) {
    guard++;
    const idx = 1 + Math.floor(Math.random() * total);
    const name = viewProfileName(idx);
    if (picked.has(name)) continue;
    if (isViewProfileOnCooldown(name, videoId)) continue;

    const db = await ViewBot.findOne({ profileName: name })
      .select('profileName warmed sessionExpired')
      .lean()
      .catch(() => null);
    if (db && db.sessionExpired) continue;

    const dir = profileDir(name);
    const isWarmed = !!(db && db.warmed) || fs.existsSync(path.join(dir, '.warmed_ok.json'));
    picked.set(name, { name, warmed: isWarmed });
  }

  return [...picked.values()]
    .sort((a, b) => Number(b.warmed) - Number(a.warmed))
    .map((p) => p.name);
}

async function persistProfile(profileName, context, extra = {}, incTotalViews = false) {
  const dir = profileDir(profileName);
  let cookies = [];
  try {
    cookies = normalizeCookies((await context?.cookies?.()) || []);
  } catch (_) {}

  try {
    if (cookies.length) {
      fs.writeFileSync(path.join(dir, 'cookies.json'), JSON.stringify(cookies));
      fs.writeFileSync(path.join(dir, 'cookies.meta.json'), JSON.stringify({ at: Date.now(), n: cookies.length }));
    }
  } catch (_) {}

  try {
    const updateDoc = {
      $set: {
        ...(cookies.length ? { cookies, cookieCount: cookies.length } : {}),
        ...extra,
        updatedAt: new Date(),
      },
      $setOnInsert: { createdAt: new Date() },
    };
    if (incTotalViews) {
      updateDoc.$inc = { totalViews: 1 };
    }
    await ViewBot.findOneAndUpdate({ profileName }, updateDoc, { upsert: true });
  } catch (_) {}
}

function startCookieTicker(profileName, context, stopRef) {
  const timer = setInterval(() => {
    if (stopRef.stopped) return;
    persistProfile(profileName, context).catch(() => {});
  }, 45000);
  return () => {
    stopRef.stopped = true;
    clearInterval(timer);
  };
}

function normalizeCommentList(comments) {
  const list = Array.isArray(comments) && comments.length > 0
    ? comments.filter((c) => typeof c === 'string' && c.trim()).map((c) => c.trim())
    : [...DEFAULT_COMMENTS];
  return list.length ? list : [...DEFAULT_COMMENTS];
}

function pickRandomComment(comments) {
  const list = normalizeCommentList(comments);
  return list[Math.floor(Math.random() * list.length)];
}

async function attachBotGuards(page) {
  if (!page) return;
  try {
    page.on('dialog', async (d) => {
      try {
        await d.accept();
      } catch (_) {}
    });
  } catch (_) {}

  try {
    await page.addInitScript(() => {
      const kill = () => {
        const btns = [...document.querySelectorAll('button, yt-button-shape button, tp-yt-paper-button, a')];
        for (const el of btns) {
          const label = `${el.getAttribute('aria-label') || ''} ${el.id || ''} ${el.textContent || ''}`.trim();
          if (/^cancel$|^close$|^dismiss$|^no thanks$/i.test(label) && el.offsetParent !== null) {
            try {
              el.click();
            } catch (_) {}
          }
        }
      };
      if (document.documentElement) {
        new MutationObserver(kill).observe(document.documentElement, { childList: true, subtree: true });
      }
      setInterval(kill, 1200);
    });
  } catch (_) {}
}

async function verifyViewServerSide(videoId) {
  if (!videoId) return null;
  try {
    const res = await fetch(
      'https://www.youtube.com/youtubei/v1/player?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoId,
          context: {
            client: {
              clientName: 'ANDROID',
              clientVersion: '19.09.37',
              androidSdkVersion: 30,
            },
          },
        }),
        signal: AbortSignal.timeout(8000),
      }
    );
    const j = await res.json().catch(() => ({}));
    const raw = j?.videoDetails?.viewCount ?? null;
    if (raw == null) return null;
    const num = parseInt(String(raw).replace(/[^\d]/g, ''), 10);
    return Number.isFinite(num) ? num : null;
  } catch (_) {
    return null;
  }
}

async function watchAd(page, policy, label) {
  const started = Date.now();
  let sawAd = false;
  let skipClicked = false;
  const deadline = started + 42000;

  while (Date.now() < deadline) {
    if (!page || page.isClosed()) break;
    const state = await page
      .evaluate(() => {
        const showing = !!document.querySelector('.ad-showing, .ytp-ad-player-overlay');
        const skipBtn = document.querySelector(
          '.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button'
        );
        return { showing, skipReady: !!(skipBtn && skipBtn.offsetParent) };
      })
      .catch(() => ({ showing: false, skipReady: false }));

    if (state.showing) sawAd = true;

    if (state.skipReady && !skipClicked) {
      const elapsed = (Date.now() - started) / 1000;
      const wantSkip =
        policy.mode === 'skip_after' ? elapsed >= policy.secs
        : policy.mode === 'watch' ? elapsed >= policy.secs
        : false;

      if (wantSkip) {
        await page
          .evaluate(() => {
            const b = document.querySelector(
              '.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button'
            );
            if (b) b.click();
          })
          .catch(() => {});
        skipClicked = true;
      }
    }

    if (policy.mode === 'click' && state.showing && !skipClicked) {
      const box = await page
        .locator('.ytp-ad-player-overlay-layout, .video-ads')
        .first()
        .boundingBox()
        .catch(() => null);
      if (box) {
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
        skipClicked = true;
        await sleep(policy.dwell * 1000);
        if (page.context().pages().length > 1) {
          const extra = page.context().pages().slice(-1)[0];
          await extra.close().catch(() => {});
        }
      }
    }

    if (!state.showing && sawAd) break;
    if (!state.showing && !sawAd && Date.now() - started > 12000) break;

    await sleep(600);
  }

  const secs = Math.round((Date.now() - started) / 1000);
  console.log(`[${label}] AD ${sawAd ? 'shown' : 'none'} ${secs}s mode=${policy.mode}`);
  return { sawAd, secs };
}

function ip24Key(serverOrIp) {
  const host = String(serverOrIp || '').split(':')[0].trim();
  const parts = host.split('.');
  if (parts.length === 4 && parts.every((n) => /^\d+$/.test(n))) {
    return `${parts[0]}.${parts[1]}.${parts[2]}.0`;
  }
  return host;
}

function burnProtonServer(server, durationMs = 6 * 3600 * 1000) {
  if (!server) return;
  const k = ip24Key(server);
  const prev = burnedServerUntil.get(k) || 0;
  burnedServerUntil.set(k, Math.max(prev, Date.now() + durationMs));
  burnedServerUntil.set(String(server), Math.max(burnedServerUntil.get(String(server)) || 0, Date.now() + durationMs));
}

function isProtonServerBurned(server) {
  if (!server) return false;
  const now = Date.now();
  const k24 = ip24Key(server);
  const u24 = burnedServerUntil.get(k24) || 0;
  const uExact = burnedServerUntil.get(String(server)) || 0;
  if (u24 <= now) burnedServerUntil.delete(k24);
  if (uExact <= now) burnedServerUntil.delete(String(server));
  return u24 > now || uExact > now;
}

async function handleCaptchaAndErrors(page, fp = {}) {
  const botName = fp?.botName || 'bot';
  if (!page || page.isClosed()) {
    return { ok: false, reason: 'closed' };
  }

  const captchaSelector =
    'iframe[title*="Recaptcha" i], iframe[src*="recaptcha"], div[class*="captcha" i], div[class*="confirm-not-robot" i]';
  const errorSelector =
    'div[class*="error-message" i], div[class*="snackbar" i], .ytp-error-content-wrap-reason';

  try {
    await page.waitForSelector(captchaSelector, { timeout: 2500 }).catch(() => {});

    const isCaptcha = await page.$(captchaSelector).catch(() => null);
    if (isCaptcha) {
      console.log(`[BOT] ${botName}: CAPTCHA detected. Humanizing click...`);
      const vp = page.viewportSize() || fp?.viewport || { width: 1366, height: 768 };
      const jitterX = Math.max(40, Math.min(vp.width - 40, vp.width / 2 + (Math.random() * 140 - 70)));
      const jitterY = Math.max(40, Math.min(vp.height - 40, vp.height / 2 + (Math.random() * 140 - 70)));

      await page.mouse.move(jitterX, jitterY, { steps: 10 }).catch(() => {});
      await sleep(500 + Math.random() * 1000);
      await page
        .mouse.move(jitterX + (Math.random() * 30 - 15), jitterY + (Math.random() * 30 - 15), { steps: 5 })
        .catch(() => {});
      await sleep(300 + Math.random() * 500);

      await page.click(captchaSelector, { timeout: 4000 }).catch(async () => {
        await page.mouse.click(jitterX, jitterY).catch(() => {});
      });

      await sleep(2500);
      const stillCaptcha = await page.$(captchaSelector).catch(() => null);
      if (stillCaptcha) {
        return { ok: false, reason: 'yt_botcheck' };
      }
      return { ok: true, reason: 'captcha_handled' };
    }

    const isError = await page.$(errorSelector).catch(() => null);
    if (isError) {
      const errText = await isError.innerText().catch(() => '');
      if (/sign in to confirm|not a robot|unusual traffic/i.test(errText)) {
        return { ok: false, reason: 'yt_botcheck' };
      }
      console.log(`[BOT] ${botName}: Error popup detected. Refreshing...`);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
      await sleep(1800);
      return { ok: false, reason: 'player_error' };
    }
  } catch (_) {}

  return { ok: true, reason: 'ok' };
}

function buildImpressionQueries(meta = {}) {
  const clean = (s) =>
    String(s || '')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const titleWords = clean(meta.title)
    .split(' ')
    .filter((w) => w.length > 1);
  const ch = clean(meta.channelName || meta.channel);
  const h = meta.handle ? (meta.handle.startsWith('@') ? meta.handle : `@${meta.handle}`) : '';
  const queries = [];

  if (titleWords.length >= 3) {
    const start = Math.floor(Math.random() * Math.max(1, titleWords.length - 2));
    queries.push(titleWords.slice(start, start + 3).join(' '));
  }
  if (titleWords.length >= 2) {
    queries.push(titleWords.slice(0, 2).join(' '));
  }
  if (ch) queries.push(ch);
  if (h) queries.push(h);

  return [...new Set(queries.filter(Boolean))].slice(0, 2);
}

function buildQueryVariants(title, channelName, handle, seedExtra = '') {
  const clean = (s) =>
    String(s || '')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const words = clean(title)
    .split(' ')
    .filter((w) => w.length > 1);
  const ch = clean(channelName);
  const h = handle ? (handle.startsWith('@') ? handle : `@${handle}`) : '';
  const seedStr = `${title}|${ch}|${h}|${seedExtra}|${Date.now()}|${Math.random()}`;
  const rng = seededRng(seedStr);
  const out = [];

  if (h) out.push({ route: 'search_handle', q: h });
  if (ch) out.push({ route: 'search_channel', q: ch });

  if (words.length >= 2) {
    const i = Math.floor(rng() * (words.length - 1));
    out.push({ route: 'search_2w', q: `${words[i]} ${words[i + 1]}` });
  }

  if (words.length >= 3) {
    const s = Math.floor(rng() * (words.length - 2));
    out.push({ route: 'search_3w', q: `${words[s]} ${words[s + 1]} ${words[s + 2]}` });
  }

  if (words.length && ch) {
    const wIdx = Math.floor(rng() * words.length);
    out.push({ route: 'search_title_channel', q: `${words[wIdx]} ${ch}` });
  }

  if (words.length >= 2) {
    const start = Math.floor(rng() * Math.max(1, words.length - 1));
    out.push({ route: 'search_partial', q: words.slice(start, start + 2).join(' ') });
  } else if (words.length === 1) {
    out.push({ route: 'search_word', q: words[0] });
  }

  const seen = new Set();
  const unique = [];
  for (const item of out) {
    const key = `${item.route}:${item.q.toLowerCase()}`;
    if (item.q && !seen.has(key)) {
      seen.add(key);
      unique.push(item);
    }
  }

  for (let i = unique.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [unique[i], unique[j]] = [unique[j], unique[i]];
  }

  return unique;
}

const ERROR_PATTERNS = [
  /confirm you.re not a robot/i,
  /unusual traffic/i,
  /sign in to confirm/i,
  /something went wrong/i,
  /please refresh or try again/i,
  /An error occurred/i,
  /Try again later/i,
  /playback error/i,
  /Error code/i,
  /Connect to the Internet/i,
  /You.re offline/i,
];

class BotService {
  async _enableSafeDataSaver(context) {
    return;
  }

  async _injectConsentCookies(context, fp) {
    if (!context) return;
    const tz = fp?.timezoneId || 'America/New_York';
    const cookies = [
      {
        name: 'SOCS',
        value: 'CAI',
        domain: '.youtube.com',
        path: '/',
        secure: true,
        sameSite: 'None',
      },
      {
        name: 'PREF',
        value: `tz=${encodeURIComponent(tz)}&hl=en`,
        domain: '.youtube.com',
        path: '/',
        secure: true,
        sameSite: 'None',
      },
      {
        name: 'CONSENT',
        value: 'YES+cb',
        domain: '.youtube.com',
        path: '/',
        secure: true,
        sameSite: 'None',
      },
      {
        name: 'CONSENT',
        value: 'YES+cb',
        domain: '.google.com',
        path: '/',
        secure: true,
        sameSite: 'None',
      },
    ];
    await context.addCookies(cookies).catch(() => {});
  }

 async _launchWithProfile(
    botName,
    { headless = false, forLogin = false, country = 'US', proxyServer = null } = {}
  ) {
    const userDataDir = profileDir(botName);
    const chromePath = findChromePath();
    const { args: baseArgs, width, height, lowMem } = vmwareArgs();
    let args = [...baseArgs].filter((a) => !String(a).startsWith('--host-resolver-rules'));
    if (!args.includes('--hide-crash-restore-bubble')) {
      args.push('--hide-crash-restore-bubble');
    }

    if (forLogin) {
      args = args.filter(
        (a) =>
          a !== '--single-process' &&
          a !== '--no-zygote' &&
          a !== '--disable-gpu' &&
          a !== '--disable-software-rasterizer' &&
          a !== '--in-process-gpu' &&
          !String(a).startsWith('--js-flags')
      );
      args.push('--disable-blink-features=AutomationControlled', '--force-color-profile=srgb');
    }

    const fpLowMem = lowMem || process.env.LOW_MEMORY === 'true' || process.env.VMWARE === 'true';
    const fp = buildFingerprint(botName, {
      lowMem: fpLowMem,
      browserBrand: 'Google Chrome',
      country,
      allowMobile: false,
    });
    logFingerprint(fp);
    const fpOpts = contextOptionsFromFp(fp);

    if (!headless && !fpLowMem && !fp.isMobile) args.push('--start-maximized');
    if (fp.viewport && fp.viewport.width && fp.viewport.height) {
      args.push(`--window-size=${fp.viewport.width},${fp.viewport.height}`);
    }

    const launchOpts = {
      headless: !!headless,
      args,
      ignoreDefaultArgs: ['--enable-automation'],
      ...fpOpts,
      viewport:
        fpLowMem && !fp.isMobile
          ? { width: width || 1024, height: height || 576 }
          : fpOpts.viewport,
    };

    if (proxyServer) {
      launchOpts.proxy =
        typeof proxyServer === 'string' ? { server: proxyServer } : proxyServer;
    }

    if (chromePath) launchOpts.executablePath = chromePath;
    else if (forLogin && process.env.USE_CHANNEL_CHROME !== 'false') launchOpts.channel = 'chrome';

    const context = await chromium.launchPersistentContext(userDataDir, launchOpts);
    if (typeof this._injectConsentCookies === 'function') {
      await this._injectConsentCookies(context, fp);
    }
    await context.addInitScript(fingerprintInitScript(), initScriptPayload(fp));
    await context.setExtraHTTPHeaders(clientHintHeaders(fp)).catch(() => {});

    const page = context.pages()[0] || (await context.newPage());
    return { browser: context, context, page, fingerprint: fp, userDataDir };
  }

  async monitorAndRefill(targetViews, runBatchFn) {
  const stats = viewTracker.getStats();
  const desired = Math.max(0, parseInt(targetViews, 10) || 0);
  if (stats.active >= desired || typeof runBatchFn !== 'function') {
    return { stats, triggered: 0 };
  }

  const deficit = desired - stats.active;
  const batchCap = Math.min(20, deficit);
  console.log(`[REFILL] active=${stats.active}/${desired}, deficit=${deficit} -> queuing ${batchCap} views`);
  await runBatchFn(batchCap);
  return { stats: viewTracker.getStats(), triggered: batchCap };
}

async _watchVideo(pageOrState, botNameOrOpts = '', opts = {}) {
    const isStateObj =
      pageOrState &&
      typeof pageOrState === 'object' &&
      'page' in pageOrState &&
      'context' in pageOrState;

    const state = isStateObj
      ? pageOrState
      : {
          page: pageOrState,
          context: pageOrState?.context?.(),
          fp: botNameOrOpts?.fp || {},
          meta: opts.meta || {},
          videoId: opts.videoId || '',
          label: typeof botNameOrOpts === 'string' ? botNameOrOpts : (opts.botName || 'bot'),
          stats: opts.stats || { watchtime: 0 },
        };

    const effectiveOpts = isStateObj ? (botNameOrOpts || {}) : opts;
    const botName = state.label;
    const watchHours = !!effectiveOpts.watchHours;
    const viewOnly = !!effectiveOpts.viewOnly;
    const countAsView = viewOnly || watchHours;
    const fp = state.fp || {};
    const beh = fp.behaviour || {};
    const rng = this._botWatchRng(`${botName}|${fp.seed || ''}|${state.videoId || ''}`);
    const actRng = this._botWatchRng(`${botName}|actions|${fp.seed || ''}|${state.videoId || ''}`);

    const isPageAlive = () => {
      try {
        return Boolean(
          state.page &&
            !state.page.isClosed() &&
            (!state.context || typeof state.context.pages === 'function')
        );
      } catch (_) {
        return false;
      }
    };

    const targetVolume = fp.volumeLevel
      ? Number(Math.min(0.95, Math.max(0.2, fp.volumeLevel + (rng() - 0.5) * 0.25)).toFixed(2))
      : Number((0.25 + rng() * 0.7).toFixed(2));
    const targetPlaybackRate = fp.playbackRate || [1, 1, 1, 1.25, 1.5][Math.floor(actRng() * 5)];

    const getPlayerCtx = () => {
      if (!isPageAlive()) return null;
      return state.page.frames().find((f) => f.url().includes('youtube.com/embed/')) || state.page;
    };

    if (isPageAlive()) {
      await state.page.locator('#movie_player').first().scrollIntoViewIfNeeded({ timeout: 6000 }).catch(() => {});
      await sleep(1500 + Math.floor(rng() * 1500));

      const pCtx = getPlayerCtx();
      if (pCtx) {
        await pCtx
          .evaluate(
            ({ vol, rate }) => {
              const v = document.querySelector('video');
              if (!v) return;
              const isAd = !!document.querySelector('.ad-showing, .ytp-ad-player-overlay');
              v.muted = false;
              v.volume = vol;
              if (!isAd && rate && v.playbackRate !== rate) {
                v.playbackRate = rate;
              }
              if (v.paused) {
                v.play().catch(() => {
                  v.muted = true;
                  v.play().catch(() => {});
                });
              }
            },
            { vol: targetVolume, rate: targetPlaybackRate }
          )
          .catch(() => {});
      }
    }

    const policy = adPolicy(seededRng(`${fp.seed || botName}|ad|${Date.now()}|${rng()}`));
    await sleep(1200 + Math.floor(rng() * 800));
    const adResult = isPageAlive()
      ? await watchAd(state.page, policy, botName).catch(() => ({ sawAd: false, secs: 0 }))
      : { sawAd: false, secs: 0 };
    let totalAdSecs = adResult.secs || 0;
    let anyAdShown = !!adResult.sawAd;

    const durCtx = getPlayerCtx();
    let dur = durCtx
      ? await durCtx
          .evaluate(() => {
            const v = document.querySelector('video');
            return v && isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
          })
          .catch(() => 0)
      : 0;

    if (!dur && isPageAlive()) {
      for (let w = 0; w < 6; w++) {
        await sleep(800);
        const c = getPlayerCtx();
        dur = c
          ? await c
              .evaluate(() => {
                const v = document.querySelector('video');
                return v && isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
              })
              .catch(() => 0)
          : 0;
        if (dur > 0) break;
      }
    }

    const maxCapSec = Math.max(
      45,
      parseInt(process.env.MAX_WATCH_SEC || (watchHours ? '600' : '300'), 10) || (watchHours ? 600 : 300)
    );

    let targetSec;
    if (typeof effectiveOpts.targetSec === 'number' && effectiveOpts.targetSec >= 45) {
      targetSec = Math.round(effectiveOpts.targetSec);
    } else if (dur > 45) {
      const upper = Math.min(maxCapSec, Math.floor(dur * (0.55 + rng() * 0.4)));
      const lower = Math.min(45, upper);
      targetSec = lower + Math.floor(rng() * Math.max(1, upper - lower + 1));
    } else if (dur > 0 && dur <= 45) {
      const minShort = Math.max(5, Math.floor(dur * 0.65));
      const maxShort = Math.max(minShort, Math.floor(dur * 0.95));
      targetSec = minShort + Math.floor(rng() * Math.max(1, maxShort - minShort + 1));
    } else {
      const upper = Math.min(maxCapSec, 95);
      targetSec = 45 + Math.floor(rng() * Math.max(1, upper - 45 + 1));
    }

    let maxPlayed = 0;
    let lastObservedPlayed = 0;
    let stalledTicks = 0;
    const wall = Date.now() + (targetSec + 45) * 1000;
    let step = 0;
    let zeroPlayRecovers = 0;

    const pauseAt = 6 + Math.floor(actRng() * 20);
    const seekAt = 8 + Math.floor(actRng() * 24);
    const scrollAt = 5 + Math.floor(actRng() * 22);
    let paused = false;
    const doPause = beh.doPause !== undefined ? !!beh.doPause && actRng() < 0.55 : actRng() < 0.35;
    const doSeek = beh.doSeek !== undefined ? !!beh.doSeek && actRng() < 0.55 : actRng() < 0.25;
    const doScrollComments =
      beh.doScrollComments !== undefined
        ? !!beh.doScrollComments && actRng() < 0.6
        : actRng() < 0.45;
    const moveModulo = 2 + Math.floor(actRng() * 4);

    while (maxPlayed < targetSec && Date.now() < wall) {
      step++;
      if (!isPageAlive()) {
        if (maxPlayed >= Math.min(45, targetSec)) break;
        throw new Error('Target page or context closed during playback');
      }

      if (step % 3 === 0 && isPageAlive()) {
        const hasSomethingWrong = await state.page
          .evaluate(() => {
            const txt = (document.body?.innerText || '').toLowerCase();
            return (
              txt.includes('something went wrong') ||
              txt.includes('refresh or try again later')
            );
          })
          .catch(() => false);

        if (hasSomethingWrong) {
          state._lastErrorKind = 'player_error';
          throw new Error('player_error: something went wrong');
        }
      }

      if (step % 4 === 0) {
        const errKind = await this._classifyBotError(state.page).catch(() => null);

        if (errKind === 'yt_botcheck' || errKind === 'google_captcha' || errKind === 'offline') {
          const pCtx = getPlayerCtx();
          const stillPlaying = pCtx
            ? await pCtx
                .evaluate(() => {
                  const v = document.querySelector('video');
                  return !!v && !v.paused && !v.ended && v.currentTime > 0.5;
                })
                .catch(() => false)
            : false;

          if (maxPlayed >= Math.min(45, targetSec) || stillPlaying) {
            console.log(`[${botName}] watched ${maxPlayed.toFixed(1)}s before ${errKind} -> done (no refresh loop)`);
            break;
          }
          state._lastErrorKind = errKind;
          throw new Error(`${errKind} during playback`);
        }

        if (errKind === 'player_error') {
          const recovered = await this._recoverFromError(state, 1).catch(() => false);
          if (!recovered) {
            if (maxPlayed >= Math.min(45, targetSec)) break;
            state._lastErrorKind = 'player_error';
            throw new Error('player_error unrecovered');
          }
          await sleep(1200 + Math.floor(rng() * 800));
          continue;
        }

        if (errKind) {
          if (maxPlayed >= Math.min(45, targetSec)) break;
          state._lastErrorKind = errKind;
          throw new Error(`unrecovered ${errKind}`);
        }
      }

      if (step % 2 === 0 && isPageAlive()) {
        const showing = await state.page
          .evaluate(() => !!document.querySelector('.ad-showing'))
          .catch(() => false);
        if (showing) {
          const midAd = await watchAd(state.page, policy, botName).catch(() => ({ sawAd: false, secs: 0 }));
          if (midAd.sawAd) anyAdShown = true;
          totalAdSecs += midAd.secs || 0;
        }
      }

      const pCtx = getPlayerCtx();
      const playerInfo = pCtx
        ? await pCtx
            .evaluate(
              ({ vol, rate }) => {
                const v = document.querySelector('video');
                if (!v) return { cur: 0, ended: false, videoDur: 0 };
                const isAd = !!document.querySelector('.ad-showing, .ytp-ad-player-overlay');
                if (v.muted) {
                  v.muted = false;
                  v.volume = vol;
                }
                if (!isAd && rate && v.playbackRate !== rate) {
                  v.playbackRate = rate;
                }
                if (v.paused && !v.ended) v.play().catch(() => {});
                return {
                  cur: isFinite(v.currentTime) ? v.currentTime : 0,
                  ended: !!v.ended,
                  videoDur: isFinite(v.duration) && v.duration > 0 ? v.duration : 0,
                };
              },
              { vol: targetVolume, rate: targetPlaybackRate }
            )
            .catch(() => ({ cur: 0, ended: false, videoDur: 0 }))
        : { cur: 0, ended: false, videoDur: 0 };

      if (playerInfo.videoDur > 0 && !dur) {
        dur = playerInfo.videoDur;
      }

      if (playerInfo.cur > maxPlayed) {
        maxPlayed = Math.min(playerInfo.cur, targetSec);
      }

      if (maxPlayed > lastObservedPlayed + 0.2) {
        lastObservedPlayed = maxPlayed;
        stalledTicks = 0;
      } else {
        stalledTicks++;
      }

      if (stalledTicks >= 12) {
        if (maxPlayed >= Math.min(45, targetSec)) {
          console.log(`[${botName}] playback stalled after ${maxPlayed.toFixed(1)}s -> finishing cleanly`);
          break;
        }
        throw new Error(`playback stalled at ${maxPlayed.toFixed(1)}s`);
      }

      if (playerInfo.ended && maxPlayed > 0) {
        targetSec = Math.min(targetSec, Math.max(1, Math.floor(maxPlayed)));
        break;
      }

      const targetVid = state.videoId || state.meta?.videoId || '';
      if (step >= 5 && maxPlayed === 0 && zeroPlayRecovers < 2 && targetVid && isPageAlive()) {
        zeroPlayRecovers++;
        const startCtx = getPlayerCtx();
        const started = startCtx
          ? await startCtx
              .evaluate(async () => {
                const v = document.querySelector('video');
                if (!v) return false;
                try {
                  v.muted = true;
                  await v.play();
                } catch (_) {}
                for (let k = 0; k < 10; k++) {
                  await new Promise((r) => setTimeout(r, 400));
                  if (v.currentTime > 0.4) return true;
                }
                return false;
              })
              .catch(() => false)
          : false;

        if (started) {
          await sleep(1500);
          continue;
        }

        const searchQuery = state.meta?.channelName || state.meta?.handle || '';
        if (searchQuery && state.context) {
          console.warn(`[${botName}] playback stuck at 0.0s -> opening new tab with search "${searchQuery}"`);
          const oldPage = state.page;
          const freshPage = await state.context.newPage().catch(() => null);
          if (freshPage) {
            if (typeof this._injectConsentCookies === 'function') {
              await this._injectConsentCookies(freshPage.context(), fp).catch(() => {});
            }
            await freshPage.setExtraHTTPHeaders(clientHintHeaders(fp)).catch(() => {});
            const opened = await this._gotoSearchResultsSafe(freshPage, searchQuery).catch(() => false);
            const clicked = opened ? await this._clickTargetVideo(freshPage, targetVid, fp, 6).catch(() => false) : false;
            if (clicked) {
              state.page = freshPage;
              if (oldPage && !oldPage.isClosed()) await oldPage.close().catch(() => {});
              await sleep(1200 + Math.floor(rng() * 700));
              continue;
            }
            if (!freshPage.isClosed()) await freshPage.close().catch(() => {});
          }
        }
      }

      if (maxPlayed >= targetSec) {
        console.log(`[${botName}] reached ${maxPlayed.toFixed(1)}s (target=${targetSec}s) -> finishing cleanly`);
        break;
      }

      if (isPageAlive()) {
        if (step % moveModulo === 0) {
          await state.page.mouse
            .move(80 + rng() * 760, 100 + rng() * 420, { steps: 3 + Math.floor(actRng() * 5) })
            .catch(() => {});
        }
        if (doPause && !paused && step >= pauseAt && maxPlayed >= 12) {
          paused = true;
          await state.page.keyboard.press('k').catch(() => {});
          await sleep(800 + Math.floor(actRng() * 1800));
          await state.page.keyboard.press('k').catch(() => {});
        }
        if (doSeek && step === seekAt && maxPlayed + 5 < targetSec) {
          await state.page.keyboard.press('ArrowRight').catch(() => {});
        }
        if (doScrollComments && step === scrollAt) {
          await humanScroll(state.page, 160 + Math.floor(actRng() * 480)).catch(() => {});
        }
      }

      await sleep(1100 + Math.floor(rng() * 900));
    }

    const finalSecs = Math.min(targetSec, Math.max(maxPlayed, 0));
    const pings = state.stats?.watchtime ?? 0;
    console.log(
      `[${botName}] watched ${finalSecs.toFixed(1)}s (target=${targetSec}s, dur=${Math.round(dur || 0)}s) | pings=${pings} | adShown=${anyAdShown} (${totalAdSecs}s) -> DONE`
    );

    const minReq = dur > 0 && dur < 45 ? Math.max(5, Math.floor(dur * 0.6)) : Math.min(45, targetSec);
    if (countAsView && finalSecs < minReq) {
      throw new Error(`short watch ${finalSecs.toFixed(1)}s (needed ${minReq}s)`);
    }

    return {
      seconds: Math.round(finalSecs),
      targetSeconds: targetSec,
      durationSeconds: Math.round(dur || 0),
      adShown: anyAdShown,
      adSeconds: totalAdSecs,
      watchtimePings: pings,
    };
  }

  async _isLoggedIn(page) {
    try {
      return await page.evaluate(() => {
        const hasAvatar = !!(
          document.querySelector('#avatar-btn') ||
          document.querySelector('button#avatar-btn') ||
          document.querySelector('yt-img-shadow#avatar')
        );
        const signIn = document.querySelector('a[aria-label="Sign in"], a[aria-label="Sign In"]');
        return hasAvatar && !signIn;
      });
    } catch (_) {
      return false;
    }
  }

  async _getCookies(context) {
    try {
      return (await context.cookies()) || [];
    } catch (_) {
      return [];
    }
  }

  async _dismissBanners(page) {
    try {
      if (!page || page.isClosed()) return;
      if (/consent\.(youtube|google)\.com/.test(page.url())) {
        const all = page.locator('button:has-text("Accept all"), button[aria-label*="Accept all"]').first();
        if (await all.isVisible({ timeout: 4000 }).catch(() => false)) {
          await all.click().catch(() => {});
          await sleep(1800);
        } else {
          const any = page.locator('button[aria-label*="Accept"]').first();
          if (await any.isVisible({ timeout: 2500 }).catch(() => false)) {
            await any.click().catch(() => {});
            await sleep(1500);
          }
        }
        await page
          .evaluate(() => {
            document.cookie = 'SOCS=CAI; domain=.youtube.com; path=/; max-age=31536000';
          })
          .catch(() => {});
        return;
      }

      await page.evaluate(() => {
        const texts = ['Got it', 'Accept all', 'I agree', 'Accept', 'Dismiss', 'No thanks'];
        const candidates = [...document.querySelectorAll('button, yt-button-shape button, tp-yt-paper-button')];
        for (const t of texts) {
          const btn = candidates.find(
            (b) => (b.innerText || b.textContent || '').trim().toLowerCase() === t.toLowerCase()
          );
          if (btn && btn.offsetParent !== null) {
            btn.click();
            break;
          }
        }
      });
    } catch (_) {}
  }

  async _detectPageError(page) {
    if (!page || page.isClosed()) return 'page_closed';
    try {
      const info = await page.evaluate(() => {
        const ytpError = !!document.querySelector('.ytp-error-content-wrap-reason, .ytp-error');
        const bodyText = document.body ? document.body.innerText.slice(0, 1600) : '';
        return { ytpError, bodyText };
      });
      if (info.ytpError) return 'player_error';
      for (const re of ERROR_PATTERNS) {
        if (re.test(info.bodyText)) return 'error_popup';
      }
      return null;
    } catch (_) {
      return 'page_glitch';
    }
  }

  async _hasYoutubeReferrer(page) {
    try {
      if (!page || page.isClosed()) return false;
      const ref = await page.evaluate(() => document.referrer || '');
      return Boolean(ref && /youtube\.com/i.test(ref));
    } catch (_) {
      return false;
    }
  }

 async _classifyBotError(page) {
    if (!page || page.isClosed()) return 'closed';
    const u = page.url() || '';

    if (u.includes('google.com/sorry') || u.includes('/sorry/index')) {
      return 'google_captcha';
    }
    if (u.startsWith('chrome-error://')) {
      return 'offline';
    }

    const s = await page
      .evaluate(() => {
        const t = (document.body && document.body.innerText) || '';
        const player = document.querySelector('#movie_player, video');
        const v = document.querySelector('video');
        return {
          txt: t.slice(0, 4000),
          hasPlayer: !!player,
          videoT: v && isFinite(v.currentTime) ? v.currentTime : 0,
          videoPlaying: !!(v && !v.paused && !v.ended),
        };
      })
      .catch(() => ({ txt: '', hasPlayer: false, videoT: 0, videoPlaying: false }));

    if (/Sign in to confirm you.re not a bot|confirm you.re not a robot/i.test(s.txt)) {
      return 'yt_botcheck';
    }
    if (/unusual traffic|Our systems have detected unusual traffic/i.test(s.txt)) {
      return 'google_captcha';
    }
    if (/Something went wrong|Try watching this video on www\.youtube\.com|please refresh or try again/i.test(s.txt) && !s.hasPlayer) {
      return 'player_error';
    }
    if (s.hasPlayer && s.videoPlaying && s.videoT > 0.5) return null;
    if (s.hasPlayer && s.videoT > 0.5) return null;
    if (/ERR_PROXY|something is wrong with the proxy|ERR_PROXY_CONNECTION_FAILED/i.test(s.txt)) {
      return 'proxy_failed';
    }
    return null;
  }

  async _solveRecaptchaAudio(bframe) {
    const btn = bframe.locator('#recaptcha-audio-button').first();
    if (await btn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await btn.click({ delay: 50 }).catch(() => {});
      await sleep(2500);
      const audioUrl = await bframe.locator('#audio-source').getAttribute('src').catch(() => null);
      if (!audioUrl) return false;
      return false;
    }
    return false;
  }

  async _solveRecaptcha(page) {
    const frame = page.frames().find((f) => f.url().includes('recaptcha/api2/anchor'));
    if (!frame) return false;

    const anchor = frame.locator('#recaptcha-anchor');
    await anchor.click({ timeout: 8000, delay: 60 }).catch(() => {});

    for (let i = 0; i < 6; i++) {
      await sleep(1000);
      const ok = await anchor
        .getAttribute('aria-checked')
        .then((v) => v === 'true')
        .catch(() => false);
      if (ok) {
        console.log('[RECAPTCHA] solved');
        return true;
      }

      const challenge = page.frames().find((f) => f.url().includes('recaptcha/api2/bframe'));
      if (challenge) {
        const solved = await this._solveRecaptchaAudio(challenge).catch(() => false);
        if (solved) return true;
      }
    }
    return false;
  }

  async _recoverFromError(state, maxTries = 2) {
    const page = state?.page;
    const tries = Math.min(2, Math.max(1, maxTries));

    for (let t = 0; t < tries; t++) {
      if (!page || page.isClosed()) {
        if (state) state._lastErrorKind = 'closed';
        return false;
      }

      const popupClosed = await page
        .evaluate(() => {
          const selectors = [
            'button[aria-label="Cancel"]',
            '#dismiss-button',
            'ytd-button-renderer#dismiss-button button',
            'button[aria-label="Close"]',
            'tp-yt-paper-button[id="dismiss-button"]',
          ];
          let closed = false;
          for (const s of selectors) {
            const el = document.querySelector(s);
            if (el && el.offsetParent !== null) {
              try {
                el.click();
                closed = true;
              } catch (_) {}
            }
          }
          const dismissMatch = [...document.querySelectorAll('button, yt-button-shape button, a')].find(
            (b) =>
              b.offsetParent !== null &&
              /dismiss|no thanks|got it|cancel/i.test((b.textContent || b.getAttribute('aria-label') || '').trim())
          );
          if (dismissMatch) {
            try {
              dismissMatch.click();
              closed = true;
            } catch (_) {}
          }
          return closed;
        })
        .catch(() => false);

      if (popupClosed) {
        await sleep(1100 + Math.floor(Math.random() * 900));
      }

      const kind = await this._classifyBotError(page);
      if (state) state._lastErrorKind = kind;
      if (!kind) return true;

      if (kind === 'yt_botcheck') {
        const playing = await page
          .evaluate(() => {
            const v = document.querySelector('video');
            return !!v && !v.paused && v.currentTime > 0.5;
          })
          .catch(() => false);
        if (playing) return true;
        return false;
      }

      if (kind === 'google_captcha') {
        const ok = await this._solveRecaptcha(page).catch(() => false);
        if (ok) {
          const fallbackQuery =
            state.meta?.channelName || state.meta?.handle || state.meta?.title || '';
          const opened = fallbackQuery
            ? await this._gotoSearchResultsSafe(page, fallbackQuery)
            : false;
          if (opened && state.videoId) {
            await this._clickTargetVideo(page, state.videoId, state.fp, 6);
          }
          await sleep(1800);
          const k2 = await this._classifyBotError(page);
          if (!k2) return true;
        }
        return false;
      }

      if (kind === 'player_error') {
        if (t > 0) return false;
        await page.reload({ waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
        await sleep(2200 + Math.floor(Math.random() * 1200));
        continue;
      }

      if (kind === 'offline' || kind === 'proxy_failed' || kind === 'closed') {
        return false;
      }
    }
    return false;
  }

  async _skipAdsIfPresent(page, botName = '') {
    try {
      const skipped = await page.evaluate(() => {
        const adShowing = document.querySelector('.ad-showing') || document.querySelector('.ytp-ad-player-overlay');
        if (!adShowing) return false;

        const skipSelectors = [
          '.ytp-ad-skip-button',
          '.ytp-ad-skip-button-modern',
          '.ytp-skip-ad-button',
          'button.ytp-ad-skip-button-modern',
        ];
        for (const sel of skipSelectors) {
          const el = document.querySelector(sel);
          if (el && el.offsetParent !== null) {
            el.click();
            return 'skip-btn';
          }
        }
        return 'ad-present';
      });

      if (skipped === 'skip-btn') {
        if (botName) console.log(`[${botName}] Ad skipped`);
        await sleep(500);
        return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  async _forceLowestQuality(page) {
    return;
  }

  async _clickGoogleNext(page) {
    const selectors = ['#identifierNext button', '#passwordNext button', 'button:has-text("Next")'];
    for (const sel of selectors) {
      const loc = page.locator(sel).first();
      if (await loc.isVisible({ timeout: 800 }).catch(() => false)) {
        await loc.click({ timeout: 3000 }).catch(() => {});
        return true;
      }
    }
    await page.keyboard.press('Enter').catch(() => {});
    return false;
  }

  async _autoGoogleLogin(page, botName, email, password) {
    await page.goto(
      'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F&hl=en',
      { waitUntil: 'domcontentloaded', timeout: navTimeout() }
    );
    await sleep(2000);
    const emailSel = 'input[type="email"], input[name="identifier"]';
    await page.waitForSelector(emailSel, { timeout: 25000, state: 'visible' });
    await page.type(emailSel, email, { delay: 40 });
    await this._clickGoogleNext(page);
    await sleep(3000);

    const passSel = 'input[type="password"], input[name="Passwd"]';
    await page.waitForSelector(passSel, { timeout: 25000, state: 'visible' });
    await page.type(passSel, password, { delay: 35 });
    await this._clickGoogleNext(page);
    await sleep(4000);
    return await this._isLoggedIn(page);
  }

  async registerAndLoginBot(botName, opts = {}) {
    const email = (opts.email || '').trim();
    const password = opts.password || '';
    if (!(email && password)) return this._registerManualCloseToSave(botName);

    const lease = await proton.lease(botName, 'signup');
    const { browser, page } = await this._launchWithProfile(botName, {
      headless: false,
      forLogin: true,
      country: lease.country,
      proxyServer: lease.socks || null,
    });
    try {
      await this._autoGoogleLogin(page, botName, email, password);
      const cookies = normalizeCookies(await this._getCookies(browser));
      if (!hasAuthCookies(cookies)) throw new Error('No auth cookies found');

      let bot = await Bot.findOne({ botName });
      if (bot) {
        bot.cookies = cookies;
        bot.updatedAt = new Date();
        await bot.save();
      } else {
        bot = await Bot.create({ botName, cookies });
      }
      await persistProfile(botName, browser, { lastCountry: lease.country, lastIp: lease.ip });
      return bot;
    } finally {
      await browser.close().catch(() => {});
      proton.release(lease.slotIdx);
    }
  }

  async _registerManualCloseToSave(botName) {
    const lease = await proton.lease(botName, 'signup');
    const { browser, page } = await this._launchWithProfile(botName, {
      headless: false,
      forLogin: true,
      country: lease.country,
      proxyServer: lease.socks || null,
    });
    try {
      await page.goto('about:blank').catch(() => {});
      await new Promise((resolve) => browser.on('close', resolve));

      const { browser: browser2 } = await this._launchWithProfile(botName, {
        headless: true,
        forLogin: true,
        country: lease.country,
        proxyServer: lease.socks || null,
      });
      const cookies = normalizeCookies(await this._getCookies(browser2));
      await browser2.close().catch(() => {});

      if (!hasAuthCookies(cookies)) throw new Error('No YouTube auth cookies found.');
      let bot = await Bot.findOne({ botName });
      if (bot) {
        bot.cookies = cookies;
        bot.updatedAt = new Date();
        await bot.save();
      } else {
        bot = await Bot.create({ botName, cookies });
      }
      return bot;
    } finally {
      proton.release(lease.slotIdx);
    }
  }

  async registerBotsFromCsv(csvText) {
    const lines = String(csvText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const results = { ok: [], failed: [] };
    for (let i = 0; i < lines.length; i++) {
      const [email, password, botName] = lines[i].split(',').map((s) => (s || '').trim());
      if (!email || !password) continue;
      const finalName = botName || email.split('@')[0];
      try {
        const bot = await this.registerAndLoginBot(finalName, { email, password });
        results.ok.push({ botName: bot.botName, email });
      } catch (err) {
        results.failed.push({ email, error: err.message });
      }
    }
    return results;
  }

  async _typeQuery(page, q, fp) {
    try {
      const cleanQ = String(q || '').trim().slice(0, 60);
      if (!cleanQ) return false;

      const u = page.url() || '';
      if (!u.includes('youtube.com')) {
        await page
          .goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() })
          .catch(() => {});
        await sleep(900 + Math.random() * 1100);
        await this._dismissBanners(page).catch(() => {});
      }

      const openBtns = [
        'button#search-icon-legacy',
        'button#search-icon',
        'yt-searchbox button[aria-label="Search"]',
        'button[aria-label="Search YouTube"]',
        'button[aria-label="Search"]',
      ];

      const inputSelectors = [
        'input#search',
        'yt-searchbox input[name="search_query"]',
        'input.search-input',
        'input[name="search_query"]',
        'input[type="search"]',
        'form[action="/results"] input',
      ];

      let input = page.locator(inputSelectors.join(', ')).first();
      if (!(await input.isVisible({ timeout: 1400 }).catch(() => false))) {
        for (const btnSel of openBtns) {
          const btn = page.locator(btnSel).first();
          if (await btn.isVisible({ timeout: 900 }).catch(() => false)) {
            await humanClick(page, btn, fp).catch(() => {});
            await sleep(500);
            input = page.locator(inputSelectors.join(', ')).first();
            if (await input.isVisible({ timeout: 1400 }).catch(() => false)) break;
          }
        }
      }

      if (!(await input.isVisible({ timeout: 1500 }).catch(() => false))) {
        console.warn(`[SEARCH] Search input not visible on ${page.url()} -> search fallback`);
        await page
          .goto(`https://www.youtube.com/results?search_query=${encodeURIComponent(cleanQ)}`, {
            waitUntil: 'domcontentloaded',
            timeout: navTimeout(),
          })
          .catch(() => {});
        await sleep(1400);
        await this._dismissBanners(page).catch(() => {});
        return await page
          .locator('a[href*="/watch?v="]')
          .first()
          .isVisible({ timeout: 4500 })
          .catch(() => false);
      }

      await humanClick(page, input, fp);
      await page.keyboard.press('Control+A').catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});

      const seedStr = String(fp?.seed || fp?.botName || 'bot');
      const seedSum = seedStr.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0);
      const baseDelay = 25 + (seedSum % 35);
      const jitterRange = 55 + ((seedSum * 7) % 65);
      const spacePauseChance = 0.2 + ((seedSum % 5) * 0.05);
      const typoRate = fp?.behaviour?.typoChance ?? fp?.typoChance ?? 0.05;
      const typoKeys = ['e', 'a', 'r', 's', 't', 'n', 'o', 'i'];

      for (let i = 0; i < cleanQ.length; i++) {
        const ch = cleanQ[i];
        const charDelay = baseDelay + Math.random() * jitterRange;
        await page.keyboard.type(ch, { delay: charDelay });

        if (ch === ' ' && Math.random() < spacePauseChance) {
          await sleep(130 + Math.random() * 240);
        }

        if (/[a-zA-Z0-9]/.test(ch) && Math.random() < typoRate) {
          const wrongChar = typoKeys[Math.floor(Math.random() * typoKeys.length)];
          await page.keyboard.type(wrongChar, { delay: 35 + Math.random() * 65 });
          await sleep(100 + Math.random() * 180);
          await page.keyboard.press('Backspace');
          await sleep(70 + Math.random() * 120);
        }
      }

      await sleep(350 + Math.random() * 550);
      await page.keyboard.press('Enter');
      await page
        .waitForSelector('ytd-video-renderer, yt-lockup-view-model, a[href*="/watch?v="]', {
          timeout: actionTimeout(),
        })
        .catch(() => {});
      await sleep(1100 + Math.random() * 1100);
      return true;
    } catch (_) {
      return false;
    }
  }

  async _clickTargetVideo(page, videoId, fp, maxScrolls = 9) {
    for (let s = 0; s < maxScrolls; s++) {
      const loc = page.locator(`a[href*="v=${videoId}"]`).first();
      if (await loc.isVisible({ timeout: 1200 }).catch(() => false)) {
        const box = await loc.boundingBox().catch(() => null);
        if (box) {
          const startX = Math.max(10, box.x + box.width / 2 + (Math.random() * 160 - 80));
          const startY = Math.max(10, box.y + box.height / 2 + (Math.random() * 160 - 80));
          await page.mouse.move(startX, startY, { steps: 4 + Math.floor(Math.random() * 5) }).catch(() => {});
          await page.mouse
            .move(
              box.x + 15 + Math.random() * Math.max(20, box.width - 30),
              box.y + 12 + Math.random() * Math.max(16, box.height - 24),
              { steps: 6 + Math.floor(Math.random() * 8) }
            )
            .catch(() => {});
          await sleep(500 + Math.random() * 2200);
        }
        await humanClick(page, loc, fp);
        await page.waitForSelector('video, #movie_player', { timeout: actionTimeout() }).catch(() => {});
        return true;
      }
      await humanScroll(page, 180 + Math.random() * 650);
      await sleep(550 + Math.random() * 2400);
    }
    return false;
  }

  async _openChannelThenVideos(page, channelName, handle, videoId, fp) {
    const cleanHandle = handle ? handle.replace(/^@/, '') : '';
    const selector = cleanHandle
      ? `a[href*="/@${cleanHandle}"], a[href*="/${cleanHandle}"]`
      : 'a#channel-name, a.ytd-channel-name, ytm-channel-name a';

    const loc = page.locator(selector).first();
    if (await loc.isVisible({ timeout: 2500 }).catch(() => false)) {
      await humanClick(page, loc, fp);
    } else if (channelName) {
      const alt = page.locator(`a:has-text("${channelName}")`).first();
      if (await alt.isVisible({ timeout: 2000 }).catch(() => false)) {
        await humanClick(page, alt, fp);
      } else {
        return false;
      }
    } else {
      return false;
    }

    await sleep(2500 + Math.random() * 2000);
    const tab = page.locator('a[href$="/videos"], tp-yt-paper-tab:has-text("Videos"), button:has-text("Videos")').first();
    if (await tab.isVisible({ timeout: 3000 }).catch(() => false)) {
      await humanClick(page, tab, fp);
      await sleep(1800 + Math.random() * 1200);
    }

    return this._clickTargetVideo(page, videoId, fp);
  }

  /* 5 Trusted Routes (direct / unknown નહીં): search, channel, browse, other, external */
  async _routeSearch(page, { videoId, title, channelName, handle }, fp) {
    const variants = buildQueryVariants(title, channelName, handle);
    let hiddenSearchCount = 0;

    for (const v of variants) {
      console.log(`[NAV] Trying route=search:${v.route} query="${v.q}"`);
      const ok = await this._typeQuery(page, v.q, fp);
      if (!ok) {
        hiddenSearchCount++;
        if (await this._clickTargetVideo(page, videoId, fp, 2)) {
          return `search:${v.route}`;
        }
        if (hiddenSearchCount >= 2) break;
        continue;
      }

      if (await this._clickTargetVideo(page, videoId, fp)) {
        return `search:${v.route}`;
      }
      if (await this._openChannelThenVideos(page, channelName, handle, videoId, fp)) {
        return `search:${v.route}>channel`;
      }
    }
    return null;
  }

  async _routeChannel(page, { videoId, title, channelName, handle }, fp) {
    const cleanHandle = handle ? handle.replace(/^@/, '') : '';
    await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() });
    await sleep(1100 + Math.random() * 900);
    await this._dismissBanners(page);

    let opened = false;
    if (cleanHandle) {
      await page.goto(`https://www.youtube.com/@${cleanHandle}`, { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
      opened = true;
    } else if (channelName) {
      const searched = await this._typeQuery(page, channelName, fp);
      if (searched) {
        const l = page.locator(`a:has-text("${channelName}")`).first();
        if (await l.isVisible({ timeout: 2500 }).catch(() => false)) {
          await humanClick(page, l, fp);
          opened = true;
        }
      }
    }
    if (!opened) return null;

    await sleep(2300 + Math.random() * 1800);
    const tab = page.locator('a[href$="/videos"], tp-yt-paper-tab:has-text("Videos"), button:has-text("Videos")').first();
    if (await tab.isVisible({ timeout: 3200 }).catch(() => false)) {
      await humanClick(page, tab, fp);
      await sleep(1600 + Math.random() * 1200);
    }
    if (await this._clickTargetVideo(page, videoId, fp)) return 'channel:videos';
    return null;
  }

  async _routeBrowse(page, { videoId }, fp) {
    await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() });
    await sleep(1600 + Math.random() * 1400);
    await this._dismissBanners(page);

    for (let i = 0; i < 5; i++) {
      await humanScroll(page, 320 + Math.random() * 440);
      await sleep(850 + Math.random() * 900);
      if (await this._clickTargetVideo(page, videoId, fp, 1)) return 'browse:home';
    }

    const chips = page.locator('yt-chip-cloud-chip-renderer, #chips yt-chip-cloud-chip-renderer');
    const n = await chips.count().catch(() => 0);
    if (n > 0) {
      const chip = chips.nth(Math.floor(Math.random() * Math.min(n, 10)));
      await humanClick(page, chip, fp).catch(() => {});
      await sleep(2000 + Math.random() * 1400);
      if (await this._clickTargetVideo(page, videoId, fp, 6)) return 'browse:chip';
    }
    return null;
  }

  async _routeOther(page, { videoId, title, channelName }, fp) {
    const mode = Math.floor(Math.random() * 3);
    if (mode === 0) {
      await page.goto('https://www.youtube.com/feed/trending', { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
      await sleep(1600 + Math.random() * 1200);
      await this._dismissBanners(page);
      if (await this._clickTargetVideo(page, videoId, fp, 8)) return 'other:trending';
    } else if (mode === 1) {
      await page.goto('https://www.youtube.com/feed/explore', { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
      await sleep(1600 + Math.random() * 1200);
      if (await this._clickTargetVideo(page, videoId, fp, 8)) return 'other:explore';
    } else {
      const tagSeed = String(title || channelName || '')
        .replace(/[^\p{L}\p{N}\s]/gu, ' ')
        .split(' ')
        .find((w) => w.length > 2);
      if (tagSeed) {
        await page
          .goto(`https://www.youtube.com/hashtag/${encodeURIComponent(tagSeed.toLowerCase())}`, {
            waitUntil: 'domcontentloaded',
            timeout: navTimeout(),
          })
          .catch(() => {});
        await sleep(1600 + Math.random() * 1200);
        if (await this._clickTargetVideo(page, videoId, fp, 8)) return 'other:hashtag';
      }
    }
    return null;
  }

 async _routeExternal(page, { videoId, title, channelName }, fp) {
    const queryBase = String(title || channelName || '')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .slice(0, 5)
      .join(' ');
    if (!queryBase) return null;

    await page
      .goto('https://www.google.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() })
      .catch(() => {});
    await sleep(1100 + Math.random() * 800);
    await this._dismissBanners(page);

    if (/google\.com\/sorry/i.test(page.url())) {
      const ok = await this._gotoSearchResultsSafe(page, queryBase);
      if (ok && (await this._clickTargetVideo(page, videoId, fp, 6))) {
        return 'external:sorry_to_yt_search';
      }
      return null;
    }

    const box = page.locator('textarea[name="q"], input[name="q"]').first();
    if (!(await box.isVisible({ timeout: 3500 }).catch(() => false))) return null;

    await humanClick(page, box, fp);
    await page.keyboard.type(`${queryBase} youtube`, { delay: 40 + Math.random() * 60 });
    await page.keyboard.press('Enter');
    await page.waitForSelector('a h3, div#search a', { timeout: 10000 }).catch(() => {});
    await sleep(800 + Math.random() * 700);

    if (/google\.com\/sorry/i.test(page.url())) {
      const ok = await this._gotoSearchResultsSafe(page, queryBase);
      if (ok && (await this._clickTargetVideo(page, videoId, fp, 6))) {
        return 'external:sorry_to_yt_search';
      }
      return null;
    }

    const links = page.locator('a[href*="youtube.com/watch"]');
    const n = await links.count().catch(() => 0);
    if (!n) return null;

    const pickLink = links.nth(Math.floor(Math.random() * Math.min(n, 5)));
    await humanClick(page, pickLink, fp).catch(() => {});
    await sleep(2000 + Math.random() * 1400);

    if (!page.url().includes('youtube.com')) return null;
    if (page.url().includes(`v=${videoId}`)) return 'external:google';
    if (await this._clickTargetVideo(page, videoId, fp, 5)) return 'external:google_list';
    return null;
  }

  _pickNextRoute(seedKey) {
    const recent = recentRoutesBySeed.get(seedKey) || [];
    const candidates = Object.keys(ROUTE_WEIGHTS).filter((k) => !recent.includes(k));
    const pool = candidates.length ? candidates : Object.keys(ROUTE_WEIGHTS);
    const totalW = pool.reduce((sum, k) => sum + ROUTE_WEIGHTS[k], 0);
    let r = Math.random() * totalW;
    for (const k of pool) {
      r -= ROUTE_WEIGHTS[k];
      if (r <= 0) return k;
    }
    return pool[pool.length - 1];
  }

 async _hasVisibleFeedOrResults(page, timeoutMs = 8000) {
    if (!page || page.isClosed()) return false;
    return await page
      .locator(
        'ytd-video-renderer, yt-lockup-view-model, ytm-video-with-context-renderer, ytd-rich-item-renderer, a[href*="/watch?v="]'
      )
      .first()
      .isVisible({ timeout: timeoutMs })
      .catch(() => false);
  }

  async _gotoSearchResultsSafe(page, query) {
    const cleanQ = String(query || '').trim();
    if (!cleanQ || !page || page.isClosed()) return false;
    const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(cleanQ)}`;

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
    await sleep(1500 + Math.random() * 1100);
    await this._dismissBanners(page);

    const k = await this._classifyBotError(page);
    if (k === 'google_captcha') {
      const solved = await this._solveRecaptcha(page).catch(() => false);
      if (!solved) return false;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
      await sleep(1500);
      await this._dismissBanners(page);
    }

    return await this._hasVisibleFeedOrResults(page, 6000);
  }

  async _warmupProfile(page, fp, label) {
    const topics = [
      'cooking recipe quick', 'cricket highlights', 'tech review phone', 'street food',
      'motivation speech', 'travel vlog', 'study tips exam', 'comedy sketch',
      'football skills', 'news today', 'music cover acoustic', 'gaming gameplay',
      'fitness home workout', 'finance basics', 'documentary nature', 'diy craft',
    ];
    const topic = topics[Math.floor(Math.random() * topics.length)];
    const seconds = 30 + Math.floor(Math.random() * 95);
    console.log(`[WARMUP] [${label}] topic="${topic}" duration=${seconds}s`);

    await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
    await sleep(1500 + Math.random() * 1400);
    await this._dismissBanners(page);

    let feedReady = await this._hasVisibleFeedOrResults(page, 7000);
    if (!feedReady) {
      console.warn(`[WARMUP] [${label}] home skeleton stalled -> opening search results for "${topic}"`);
      feedReady = await this._gotoSearchResultsSafe(page, topic);
    }

    if (feedReady) {
      const modeRoll = Math.random();
      if (modeRoll < 0.45) {
        await humanScroll(page, 300 + Math.random() * 450);
      } else if (modeRoll < 0.85) {
        const typedOk = await this._typeQuery(page, topic, fp).catch(() => false);
        if (!typedOk && !/\/results\?/i.test(page.url())) {
          await this._gotoSearchResultsSafe(page, topic);
        }
      } else {
        await page.goto('https://www.youtube.com/feed/trending', { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
        await sleep(1200 + Math.random() * 1000);
        await this._dismissBanners(page);
        if (!(await this._hasVisibleFeedOrResults(page, 6000))) {
          await this._gotoSearchResultsSafe(page, topic);
        } else {
          await humanScroll(page, 250 + Math.random() * 350);
        }
      }
    }

    const cards = page.locator('a[href*="/watch?v="]');
    const n = await cards.count().catch(() => 0);
    if (n > 0) {
      const pick = cards.nth(Math.floor(Math.random() * Math.min(n, 8)));
      await humanClick(page, pick, fp).catch(() => {});
      await page.waitForSelector('video', { timeout: 12000 }).catch(() => {});
      await sleep(1500 + Math.random() * 1200);

      const vol = fp?.volumeLevel || 0.5;
      const endAt = Date.now() + seconds * 1000;
      while (Date.now() < endAt) {
        if (page.isClosed()) break;
        await page
          .evaluate((vLevel) => {
            const v = document.querySelector('video');
            if (!v) return;
            if (v.muted) { v.muted = false; v.volume = vLevel; }
            if (v.paused && !v.ended) v.play().catch(() => {});
          }, vol)
          .catch(() => {});
        if (Math.random() < 0.25) await humanScroll(page, 120 + Math.random() * 220);
        await sleep(2400 + Math.random() * 2200);
      }
    }
  }

  async _navigateTrusted(pageOrState, targetOrMeta, maybeFp) {
    const isState =
      pageOrState &&
      typeof pageOrState === 'object' &&
      'page' in pageOrState &&
      'context' in pageOrState;

    const state = isState ? pageOrState : null;
    let page = isState ? state.page : pageOrState;
    const { videoId, title, channelName, handle } = isState
      ? (state.meta || targetOrMeta || {})
      : (targetOrMeta || {});
    const fp = isState ? (state.fp || maybeFp) : maybeFp;

    if (!videoId) throw new Error('Missing target videoId for Search/Channel navigation');
    const variants = buildQueryVariants(title, channelName, handle);
    console.log(`[NAV] Target=${videoId} | variants=${variants.map((v) => v.q).join(' | ') || 'NONE'}`);

    if (!variants.length) {
      throw new Error(`No search queries generated (title="${title}", channel="${channelName}")`);
    }

    const seedKey = fp?.seed || fp?.botName || 'default';
    const recent = recentRoutesBySeed.get(seedKey) || [];
    const tried = new Set();

    const inspectPageState = async (p) => {
      if (!p || p.isClosed()) {
        return { kind: 'closed', hasSearch: false, hasPlayer: false, hasFeed: false, url: '' };
      }
      const u = p.url() || '';
      if (!u || u === 'about:blank' || u.startsWith('chrome-error://')) {
        return { kind: 'chrome_error', hasSearch: false, hasPlayer: false, hasFeed: false, url: u };
      }
      const errKind = await this._classifyBotError(p).catch(() => null);
      if (
        errKind === 'yt_botcheck' ||
        errKind === 'google_captcha' ||
        errKind === 'offline' ||
        errKind === 'player_error' ||
        errKind === 'proxy_failed'
      ) {
        return { kind: errKind, hasSearch: true, hasPlayer: false, hasFeed: false, url: u };
      }
      const domInfo = await p
        .evaluate(() => ({
          hasSearch: !!document.querySelector('input#search, input[name="search_query"], button[aria-label="Search"]'),
          hasPlayer: !!document.querySelector('#movie_player, video'),
          hasFeed: !!document.querySelector(
            'ytd-rich-grid-media, ytd-video-renderer, ytd-rich-item-renderer, a[href*="/watch?v="]'
          ),
        }))
        .catch(() => ({ hasSearch: false, hasPlayer: false, hasFeed: false }));

      const visible = domInfo.hasFeed || (await this._hasVisibleFeedOrResults(p, 2500));
      return { kind: visible ? 'ok' : 'stalled', ...domInfo, url: u };
    };

    const openInNewSearchTab = async (query) => {
      const ctx = state?.context || page?.context?.();
      if (!ctx || !query) return false;
      const oldPage = page;
      const freshPage = await ctx.newPage().catch(() => null);
      if (!freshPage) return false;

      try {
        if (typeof this._injectConsentCookies === 'function') {
          await this._injectConsentCookies(freshPage.context(), fp);
        }
        await freshPage.setExtraHTTPHeaders(clientHintHeaders(fp)).catch(() => {});
        const opened = await this._gotoSearchResultsSafe(freshPage, query);
        if (!opened) throw new Error('search results not visible in new tab');

        const clicked = await this._clickTargetVideo(freshPage, videoId, fp, 5);
        if (!clicked) throw new Error('target video not clicked in new tab');

        page = freshPage;
        if (state) state.page = freshPage;
        if (oldPage && !oldPage.isClosed()) {
          await oldPage.close().catch(() => {});
        }
        return true;
      } catch (_) {
        if (!freshPage.isClosed()) {
          await freshPage.close().catch(() => {});
        }
        return false;
      }
    };

    const routeHandlers = {
      search: () => this._routeSearch(page, { videoId, title, channelName, handle }, fp),
      channel: () => this._routeChannel(page, { videoId, title, channelName, handle }, fp),
      browse: () => this._routeBrowse(page, { videoId }, fp),
      other: () => this._routeOther(page, { videoId, title, channelName }, fp),
      external: () => this._routeExternal(page, { videoId, title, channelName }, fp),
    };

    let newTabsOpened = 0;

    for (let i = 0; i < 3; i++) {
      let chosen = this._pickNextRoute(seedKey);
      if (tried.has(chosen)) {
        const rem = Object.keys(ROUTE_WEIGHTS).filter((k) => !tried.has(k));
        if (!rem.length) break;
        chosen = rem[Math.floor(Math.random() * rem.length)];
      }
      tried.add(chosen);

      try {
        const res = await routeHandlers[chosen]();
        if (res) {
          const nextRecent = [...recent.slice(-1), chosen];
          recentRoutesBySeed.set(seedKey, nextRecent);
          return res;
        }
      } catch (_) {}

      const status = await inspectPageState(page);

      if (status.kind === 'yt_botcheck' || status.kind === 'offline') {
        if (state) state._lastErrorKind = status.kind;
        throw new Error(`${status.kind} on exit`);
      }

      if (status.kind === 'google_captcha') {
        const solved = await this._solveRecaptcha(page).catch(() => false);
        if (solved) {
          const qOk = (variants[i % variants.length] || variants[0]).q;
          const opened = await this._gotoSearchResultsSafe(page, qOk);
          if (opened && (await this._clickTargetVideo(page, videoId, fp, 5))) {
            recentRoutesBySeed.set(seedKey, [...recent.slice(-1), 'search']);
            return 'search:after_captcha';
          }
        }
        if (state) state._lastErrorKind = 'google_captcha';
        throw new Error('google_captcha on current IP');
      }

      if (status.kind === 'proxy_failed') {
        if (state) state._lastErrorKind = 'proxy_failed';
        throw new Error('ERR_PROXY_CONNECTION_FAILED on current wireproxy SOCKS port');
      }

      const fallbackQ = (variants[i % variants.length] || variants[0]).q;

      if (status.kind === 'player_error') {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
        await sleep(1800);
        const k3 = await this._classifyBotError(page);
        if (!k3 && (await this._clickTargetVideo(page, videoId, fp, 5))) {
          recentRoutesBySeed.set(seedKey, [...recent.slice(-1), 'search']);
          return 'search:after_reload';
        }
      }

      if (
        newTabsOpened < 1 &&
        (status.kind === 'closed' ||
          status.kind === 'chrome_error' ||
          (status.kind === 'stalled' && !status.hasSearch && !status.hasPlayer))
      ) {
        newTabsOpened++;
        console.warn(`[NAV] status=${status.kind} -> opening single fallback tab with query="${fallbackQ}"`);
        const openedNewTab = await openInNewSearchTab(fallbackQ);
        if (openedNewTab) {
          recentRoutesBySeed.set(seedKey, [...recent.slice(-1), 'search']);
          return 'search:new_tab';
        }
      }

      if (page && !page.isClosed() && fallbackQ) {
        await this._gotoSearchResultsSafe(page, fallbackQ).catch(() => {});
        if (await this._clickTargetVideo(page, videoId, fp, 5)) {
          recentRoutesBySeed.set(seedKey, [...recent.slice(-1), 'search']);
          return 'search:fallback';
        }
      }
      await sleep(500 + Math.random() * 500);
    }

    return null;
  }

  async _openFreshSearchTab(state, query) {
    const { context, fp, videoId } = state;
    if (!context || !query) return false;

    const prevPage = state.page;
    const nextPage = await context.newPage().catch(() => null);
    if (!nextPage) return false;

    state.page = nextPage;
    await nextPage.setExtraHTTPHeaders(clientHintHeaders(fp)).catch(() => {});
    if (prevPage && !prevPage.isClosed()) {
      await prevPage.close().catch(() => {});
    }

    const opened = await this._gotoSearchResultsSafe(nextPage, query);
    if (!opened) return false;
    return await this._clickTargetVideo(nextPage, videoId, fp, 6);
  } 

 _botWatchRng(seedKey = '') {
    let digest = crypto
      .createHash('sha256')
      .update(`${seedKey}|${Date.now()}|${Math.random()}|${process.hrtime.bigint()}`)
      .digest();
    let idx = 0;
    return () => {
      if (idx + 4 > digest.length) {
        digest = crypto.createHash('sha256').update(digest).digest();
        idx = 0;
      }
      const b0 = digest[idx];
      const b1 = digest[idx + 1];
      const b2 = digest[idx + 2];
      const b3 = digest[idx + 3];
      idx += 4;
      const u32 = ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
      return u32 / 0xffffffff;
    };
  }

  _pickUniqueBotWatchSec(seedKey = '') {
    const rng = this._botWatchRng(`watch30_58|${seedKey}`);
    return 30 + Math.floor(rng() * 29);
  }

  async cleanupBotResources({ context, page, lease, stopTicker, profileName, videoId, attemptRoute, finalResult, attemptSuccess, attemptCountry, attemptIp }) {
  try {
    if (typeof stopTicker === 'function') stopTicker();
  } catch (_) {}

  try {
    if (page && typeof page.isClosed === 'function' && !page.isClosed()) {
      await page.close();
    }
  } catch (_) {}

  if (context) {
    try {
      await persistProfile(
        profileName,
        context,
        {
          lastVideoId: videoId || '',
          lastWatchedAt: new Date(),
          lastRoute: attemptRoute || finalResult?.route || '',
          lastCountry: attemptCountry || '',
          lastIp: attemptIp || '',
        },
        !!attemptSuccess
      );
    } catch (_) {}

    try {
      await context.close();
    } catch (_) {}
  }

  if (lease && typeof lease.slotIdx === 'number' && lease.slotIdx >= 0) {
    try {
      proton.release(lease.slotIdx);
    } catch (_) {}
  }
}

 async _performView(videoUrl, { profileName, videoId, title, channelName, handle }) {
    const maxAttempts = Math.max(1, parseInt(process.env.VIEW_MAX_ATTEMPTS || '2', 10) || 2);
    const useProton = process.env.USE_PROTON_VPN !== 'false';
    const meta = { videoId, title, channelName, handle };

    const finalResult = {
      botName: profileName,
      success: false,
      watchedSeconds: 0,
      adShown: false,
      adSeconds: 0,
      watchtimePings: 0,
      attempts: 0,
      error: null,
      route: null,
      country: null,
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      finalResult.attempts = attempt;
      let lease = null;
      let launched = null;
      let context = null;
      let stopTicker = null;
      const stopRef = { stopped: false };
      let attemptSuccess = false;
      let attemptRoute = null;
      let attemptCountry = null;
      let attemptIp = '';

      try {
        if (useProton) {
          lease = await this._leaseProtonWithRetry(profileName, videoId, 3);
        } else {
          lease = { iface: 'wifi', country: 'IN', ip: 'local-wifi', slotIdx: -1, socks: null };
        }
        attemptCountry = lease.country || null;
        attemptIp = lease.ip || '';
        finalResult.country = attemptCountry;

        launched = await this._launchWithProfile(profileName, {
          headless: process.env.HEADLESS === 'true',
          country: lease.country,
          proxyServer: lease.socks || null,
        });
        context = launched.context;
        const { fingerprint: fp, userDataDir } = launched;
        stopTicker = startCookieTicker(profileName, context, stopRef);

        if (launched.page && typeof launched.page.on === 'function') {
          launched.page.on('pageerror', (pErr) => {
            console.warn(`[${profileName}] pageerror: ${pErr?.message || pErr}`);
          });
        }

        const stats = { watchtime: 0, lastStatus: null, lastUrl: '' };
        context.on('response', (res) => {
          try {
            const url = res.url() || '';
            if (url.includes('/api/stats/watchtime')) {
              stats.lastStatus = res.status();
              stats.lastUrl = url;
              if (res.status() >= 200 && res.status() < 400) {
                stats.watchtime++;
              }
            }
          } catch (_) {}
        });

        const state = {
          page: launched.page,
          context,
          fp,
          meta,
          videoId,
          label: profileName,
          stats,
          _lastErrorKind: null,
        };

        const warmMarker = path.join(userDataDir, '.warmed_ok.json');
        if (!fs.existsSync(warmMarker)) {
          await this._warmupProfile(state.page, fp, profileName);
          try {
            fs.writeFileSync(warmMarker, JSON.stringify({ at: Date.now() }));
          } catch (_) {}
          await persistProfile(profileName, context, { warmed: true, warmedAt: new Date() }).catch(() => {});
        }

        let route = await this._navigateTrusted(state, meta, fp);
        const landedUrl = state.page?.url?.() || '';
        if (!route || (!landedUrl.includes('/search') && !route.startsWith('search'))) {
          const variants = buildQueryVariants(title, channelName, handle, `${profileName}|${attempt}`);
          const pick = variants[attempt % Math.max(1, variants.length)];
          const searchQ = (pick?.q || channelName || handle || '').slice(0, 45).trim();
          if (searchQ) {
            console.log(`[${profileName}] ensuring search-routed entry -> "${searchQ}"`);
            const okS = await this._typeQuery(state.page, searchQ, fp).catch(() => false);
            if (okS && (await this._clickTargetVideo(state.page, videoId, fp, 6).catch(() => false))) {
              route = 'search:forced';
            }
          }
        }
        if (!route) throw new Error('not reachable via search/trusted route');
        attemptRoute = route;
        finalResult.route = route;

        await sleep(2000 + Math.floor(Math.random() * 1000));

        const guardCheck = await handleCaptchaAndErrors(state.page, fp);
        if (!guardCheck.ok) {
          state._lastErrorKind = guardCheck.reason;
          throw new Error(`${guardCheck.reason} after navigation`);
        }

        await this._dismissBanners(state.page);
        const preErr = await this._classifyBotError(state.page);
        if (preErr === 'yt_botcheck' || preErr === 'google_captcha' || preErr === 'offline') {
          state._lastErrorKind = preErr;
          throw new Error(`${preErr} on exit`);
        }
        if (preErr) {
          const okRec = await this._recoverFromError(state, 1);
          if (!okRec) {
            const kind = state._lastErrorKind || preErr;
            throw new Error(`unrecovered ${kind}`);
          }
        }

        await simulateHumanBehavior(state.page, fp);
        await sleep(800 + Math.floor(Math.random() * 1000));

        const watched = await this._watchVideo(state, {
          viewOnly: true,
          watchHours: false,
        });
        finalResult.watchedSeconds = watched.seconds;
        finalResult.adShown = watched.adShown;
        finalResult.adSeconds = watched.adSeconds;
        finalResult.watchtimePings = state.stats?.watchtime || 0;

        const minReqSec =
          watched.durationSeconds > 0 && watched.durationSeconds < 45
            ? Math.max(5, Math.floor(watched.durationSeconds * 0.6))
            : 45;

        if (finalResult.watchedSeconds < minReqSec) {
          throw new Error(`unverified short watch ${finalResult.watchedSeconds}s < ${minReqSec}s`);
        }
        if (finalResult.watchtimePings <= 0) {
          throw new Error(`no /api/stats/watchtime ping confirmed (status=${state.stats?.lastStatus ?? 'none'})`);
        }

        if (Math.random() < 0.1 && state.page && !state.page.isClosed()) {
          const next = state.page
            .locator(`a[href*="/watch?v="]:not([href*="${videoId}"])`)
            .nth(Math.floor(Math.random() * 5));
          if (await next.isVisible({ timeout: 1200 }).catch(() => false)) {
            await humanClick(state.page, next, fp).catch(() => {});
            await sleep(4000 + Math.floor(Math.random() * 6000));
          }
        }

        markViewProfileWatched(profileName, videoId);
        viewTracker.addView(
          profileName,
          videoUrl,
          fp?.fpHash || '',
          'active',
          finalResult.watchedSeconds
        );
        attemptSuccess = true;
        finalResult.success = true;
        finalResult.error = null;
        console.log(
          `[DONE] ${profileName} watched ${finalResult.watchedSeconds}s (pings=${finalResult.watchtimePings}) on ${videoId} -> marking view DONE`
        );
      } catch (err) {
        const msg = err.message || String(err);
        finalResult.error = msg;
        console.error(`[VIEW ${attempt}/${maxAttempts}] ${profileName} fail: ${msg}`);

        const kind = /google_captcha/.test(msg)
          ? 'google_captcha'
          : /yt_botcheck|botcheck/.test(msg)
          ? 'yt_botcheck'
          : /player_error|something went wrong/i.test(msg)
          ? 'player_error'
          : /offline/.test(msg)
          ? 'offline'
          : /proxy_failed|ERR_PROXY/.test(msg)
          ? 'proxy_failed'
          : null;

        if (kind === 'yt_botcheck') {
          if (lease?.server) burnProtonServer(lease.server, 6 * 3600 * 1000);
          if (lease?.ip) burnProtonServer(lease.ip, 6 * 3600 * 1000);
        } else if (kind === 'google_captcha') {
          if (lease?.server) burnProtonServer(lease.server, 2 * 3600 * 1000);
          if (lease?.ip) burnProtonServer(lease.ip, 2 * 3600 * 1000);
        } else if (kind === 'player_error') {
          if (lease?.server) burnProtonServer(lease.server, 15 * 60 * 1000);
          if (lease?.ip) burnProtonServer(lease.ip, 15 * 60 * 1000);
        } else if (kind === 'offline') {
          if (lease?.server) burnProtonServer(lease.server, 30 * 60 * 1000);
          if (lease?.ip) burnProtonServer(lease.ip, 30 * 60 * 1000);
        }
      } finally {
        await this.cleanupBotResources({
          context,
          page: launched?.page,
          lease,
          stopTicker,
          profileName,
          videoId,
          attemptRoute,
          finalResult,
          attemptSuccess,
          attemptCountry,
          attemptIp,
        });
      }

      if (attemptSuccess) return finalResult;
      if (attempt < maxAttempts) {
        await sleep(1500 + Math.floor(Math.random() * 1500));
      }
    }

    return finalResult;
  }

  async monitorAndRefill(targetViews, runBatchFn) {
    const stats = viewTracker.getStats();
    const desired = Math.max(0, parseInt(targetViews, 10) || 0);
    if (stats.active >= desired || typeof runBatchFn !== 'function') {
      return { stats, triggered: 0 };
    }
    const deficit = desired - stats.active;
    const batchCap = Math.min(20, deficit);
    console.log(`[REFILL] active=${stats.active}/${desired}, deficit=${deficit} -> queuing ${batchCap} views`);
    await runBatchFn(batchCap);
    return { stats: viewTracker.getStats(), triggered: batchCap };
  }

  async _watchVideo(pageOrState, botNameOrOpts = '', opts = {}) {
    const isStateObj =
      pageOrState &&
      typeof pageOrState === 'object' &&
      'page' in pageOrState &&
      'context' in pageOrState;

    const state = isStateObj
      ? pageOrState
      : {
          page: pageOrState,
          context: pageOrState?.context?.(),
          fp: botNameOrOpts?.fp || {},
          meta: opts.meta || {},
          videoId: opts.videoId || '',
          label: typeof botNameOrOpts === 'string' ? botNameOrOpts : (opts.botName || 'bot'),
          stats: opts.stats || { watchtime: 0 },
        };

    const effectiveOpts = isStateObj ? (botNameOrOpts || {}) : opts;
    const botName = state.label;
    const watchHours = !!effectiveOpts.watchHours;
    const viewOnly = !!effectiveOpts.viewOnly;
    const countAsView = viewOnly || watchHours;
    const fp = state.fp || {};
    const beh = fp.behaviour || {};
    const rng = this._botWatchRng(`${botName}|${fp.seed || ''}|${state.videoId || ''}`);
    const actRng = this._botWatchRng(`${botName}|actions|${fp.seed || ''}|${state.videoId || ''}`);

    const isPageAlive = () => {
      try {
        return Boolean(
          state.page &&
            !state.page.isClosed() &&
            (!state.context || typeof state.context.pages === 'function')
        );
      } catch (_) {
        return false;
      }
    };

    const targetVolume = fp.volumeLevel
      ? Number(Math.min(0.95, Math.max(0.2, fp.volumeLevel + (rng() - 0.5) * 0.25)).toFixed(2))
      : Number((0.25 + rng() * 0.7).toFixed(2));
    const targetPlaybackRate = fp.playbackRate || [1, 1, 1, 1.25, 1.5][Math.floor(actRng() * 5)];

    const getPlayerCtx = () => {
      if (!isPageAlive()) return null;
      return state.page.frames().find((f) => f.url().includes('youtube.com/embed/')) || state.page;
    };

    if (isPageAlive()) {
      await state.page.locator('#movie_player').first().scrollIntoViewIfNeeded({ timeout: 6000 }).catch(() => {});
      await sleep(1200 + Math.floor(rng() * 1400));

      const pCtx = getPlayerCtx();
      if (pCtx) {
        await pCtx
          .evaluate(
            ({ vol, rate }) => {
              const v = document.querySelector('video');
              if (!v) return;
              const isAd = !!document.querySelector('.ad-showing, .ytp-ad-player-overlay');
              v.muted = false;
              v.volume = vol;
              if (!isAd && rate && v.playbackRate !== rate) {
                v.playbackRate = rate;
              }
              if (v.paused) {
                v.play().catch(() => {
                  v.muted = true;
                  v.play().catch(() => {});
                });
              }
            },
            { vol: targetVolume, rate: targetPlaybackRate }
          )
          .catch(() => {});
      }
    }

    const policy = adPolicy(seededRng(`${fp.seed || botName}|ad|${Date.now()}|${rng()}`));
    await sleep(1200 + Math.floor(rng() * 800));
    const adResult = isPageAlive()
      ? await watchAd(state.page, policy, botName).catch(() => ({ sawAd: false, secs: 0 }))
      : { sawAd: false, secs: 0 };
    let totalAdSecs = adResult.secs || 0;
    let anyAdShown = !!adResult.sawAd;

    const readDuration = async () => {
      const c = getPlayerCtx();
      if (!c) return 0;
      return await c
        .evaluate(() => {
          const v = document.querySelector('video');
          return v && isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
        })
        .catch(() => 0);
    };

    let dur = await readDuration();
    if (!dur && isPageAlive()) {
      for (let w = 0; w < 6; w++) {
        await sleep(800);
        dur = await readDuration();
        if (dur > 0) break;
      }
    }

    const maxCapSec = Math.max(
      45,
      parseInt(process.env.MAX_WATCH_SEC || (watchHours ? '600' : '300'), 10) || (watchHours ? 600 : 300)
    );

    let targetSec;
    if (typeof effectiveOpts.targetSec === 'number' && effectiveOpts.targetSec >= 45) {
      targetSec = Math.min(maxCapSec, Math.round(effectiveOpts.targetSec));
    } else if (dur > 45) {
      const safeMax = Math.max(45, Math.min(maxCapSec, Math.floor(dur * (0.7 + rng() * 0.25))));
      targetSec = 45 + Math.floor(rng() * Math.max(1, safeMax - 45 + 1));
    } else if (dur > 0 && dur <= 45) {
      const minShort = Math.max(5, Math.floor(dur * 0.7));
      const maxShort = Math.max(minShort, Math.floor(dur * 0.95));
      targetSec = minShort + Math.floor(rng() * Math.max(1, maxShort - minShort + 1));
    } else {
      const upper = Math.max(50, Math.min(maxCapSec, 110));
      targetSec = 45 + Math.floor(rng() * Math.max(1, upper - 45 + 1));
    }

    let maxPlayed = 0;
    const wall = Date.now() + (targetSec + 45) * 1000;
    let step = 0;
    let zeroPlayRecovers = 0;

    const pauseAt = 6 + Math.floor(actRng() * 20);
    const seekAt = 8 + Math.floor(actRng() * 24);
    const scrollAt = 5 + Math.floor(actRng() * 22);
    let paused = false;
    const doPause = beh.doPause !== undefined ? !!beh.doPause && actRng() < 0.55 : actRng() < 0.35;
    const doSeek = beh.doSeek !== undefined ? !!beh.doSeek && actRng() < 0.55 : actRng() < 0.25;
    const doScrollComments =
      beh.doScrollComments !== undefined
        ? !!beh.doScrollComments && actRng() < 0.6
        : actRng() < 0.45;
    const moveModulo = 2 + Math.floor(actRng() * 4);

    while (maxPlayed < targetSec && Date.now() < wall) {
      step++;
      if (!isPageAlive()) {
        if (maxPlayed >= Math.min(45, targetSec)) break;
        throw new Error('Target page or context closed during playback');
      }

      if (step % 4 === 0) {
        const errKind = await this._classifyBotError(state.page).catch(() => null);

        if (errKind === 'yt_botcheck' || errKind === 'google_captcha' || errKind === 'offline') {
          const pCtx = getPlayerCtx();
          const stillPlaying = pCtx
            ? await pCtx
                .evaluate(() => {
                  const v = document.querySelector('video');
                  return !!v && !v.paused && !v.ended && v.currentTime > 0.5;
                })
                .catch(() => false)
            : false;

          if (maxPlayed >= Math.min(45, targetSec) || stillPlaying) {
            console.log(`[${botName}] watched ${maxPlayed.toFixed(1)}s before ${errKind} -> done (no refresh loop)`);
            break;
          }
          state._lastErrorKind = errKind;
          throw new Error(`${errKind} during playback`);
        }

        if (errKind === 'player_error') {
          const recovered = await this._recoverFromError(state, 1).catch(() => false);
          if (!recovered) {
            if (maxPlayed >= Math.min(45, targetSec)) break;
            state._lastErrorKind = 'player_error';
            throw new Error('player_error unrecovered');
          }
          await sleep(1200 + Math.floor(rng() * 800));
          continue;
        }

        if (errKind) {
          if (maxPlayed >= Math.min(45, targetSec)) break;
          state._lastErrorKind = errKind;
          throw new Error(`unrecovered ${errKind}`);
        }
      }

      if (step % 2 === 0 && isPageAlive()) {
        const showing = await state.page
          .evaluate(() => !!document.querySelector('.ad-showing'))
          .catch(() => false);
        if (showing) {
          const midAd = await watchAd(state.page, policy, botName).catch(() => ({ sawAd: false, secs: 0 }));
          if (midAd.sawAd) anyAdShown = true;
          totalAdSecs += midAd.secs || 0;
        }
      }

      const pCtx = getPlayerCtx();
      const playerInfo = pCtx
        ? await pCtx
            .evaluate(
              ({ vol, rate }) => {
                const v = document.querySelector('video');
                if (!v) return { cur: 0, ended: false, videoDur: 0 };
                const isAd = !!document.querySelector('.ad-showing, .ytp-ad-player-overlay');
                if (v.muted) {
                  v.muted = false;
                  v.volume = vol;
                }
                if (!isAd && rate && v.playbackRate !== rate) {
                  v.playbackRate = rate;
                }
                if (v.paused && !v.ended) v.play().catch(() => {});
                return {
                  cur: isFinite(v.currentTime) ? v.currentTime : 0,
                  ended: !!v.ended,
                  videoDur: isFinite(v.duration) && v.duration > 0 ? v.duration : 0,
                };
              },
              { vol: targetVolume, rate: targetPlaybackRate }
            )
            .catch(() => ({ cur: 0, ended: false, videoDur: 0 }))
        : { cur: 0, ended: false, videoDur: 0 };

      if (playerInfo.videoDur > 0 && !dur) {
        dur = playerInfo.videoDur;
      }

      if (playerInfo.cur > maxPlayed) {
        maxPlayed = Math.min(playerInfo.cur, targetSec);
      }

      if (playerInfo.ended && maxPlayed > 0) {
        targetSec = Math.min(targetSec, Math.max(1, Math.floor(maxPlayed)));
        break;
      }

      const targetVid = state.videoId || state.meta?.videoId || '';
      if (step >= 5 && maxPlayed === 0 && zeroPlayRecovers < 2 && targetVid && isPageAlive()) {
        zeroPlayRecovers++;
        const startCtx = getPlayerCtx();
        const started = startCtx
          ? await startCtx
              .evaluate(async () => {
                const v = document.querySelector('video');
                if (!v) return false;
                try {
                  v.muted = true;
                  await v.play();
                } catch (_) {}
                for (let k = 0; k < 10; k++) {
                  await new Promise((r) => setTimeout(r, 400));
                  if (v.currentTime > 0.4) return true;
                }
                return false;
              })
              .catch(() => false)
          : false;

        if (started) {
          await sleep(1500);
          continue;
        }

        const searchQuery = state.meta?.channelName || state.meta?.handle || '';
        if (searchQuery && state.context) {
          console.warn(`[${botName}] playback stuck at 0.0s -> opening new tab with search "${searchQuery}"`);
          const oldPage = state.page;
          const freshPage = await state.context.newPage().catch(() => null);
          if (freshPage) {
            if (typeof this._injectConsentCookies === 'function') {
              await this._injectConsentCookies(freshPage.context(), fp).catch(() => {});
            }
            await freshPage.setExtraHTTPHeaders(clientHintHeaders(fp)).catch(() => {});
            const opened = await this._gotoSearchResultsSafe(freshPage, searchQuery).catch(() => false);
            const clicked = opened ? await this._clickTargetVideo(freshPage, targetVid, fp, 6).catch(() => false) : false;
            if (clicked) {
              state.page = freshPage;
              if (oldPage && !oldPage.isClosed()) await oldPage.close().catch(() => {});
              await sleep(1200 + Math.floor(rng() * 700));
              continue;
            }
            if (!freshPage.isClosed()) await freshPage.close().catch(() => {});
          }
        }
      }

      if (maxPlayed >= targetSec) {
        console.log(`[${botName}] reached ${maxPlayed.toFixed(1)}s (target=${targetSec}s) -> finishing cleanly without reload`);
        break;
      }

      if (isPageAlive()) {
        if (step % moveModulo === 0) {
          await state.page.mouse
            .move(80 + rng() * 760, 100 + rng() * 420, { steps: 3 + Math.floor(actRng() * 5) })
            .catch(() => {});
        }
        if (doPause && !paused && step >= pauseAt && maxPlayed >= 12) {
          paused = true;
          await state.page.keyboard.press('k').catch(() => {});
          await sleep(800 + Math.floor(actRng() * 1800));
          await state.page.keyboard.press('k').catch(() => {});
        }
        if (doSeek && step === seekAt && maxPlayed + 5 < targetSec) {
          await state.page.keyboard.press('ArrowRight').catch(() => {});
        }
        if (doScrollComments && step === scrollAt) {
          await humanScroll(state.page, 160 + Math.floor(actRng() * 480)).catch(() => {});
        }
      }

      await sleep(1100 + Math.floor(rng() * 900));
    }

    const finalSecs = Math.min(targetSec, Math.max(maxPlayed, 0));
    const pings = state.stats?.watchtime ?? 0;
    console.log(
      `[${botName}] watched ${finalSecs.toFixed(1)}s (target=${targetSec}s, dur=${Math.round(dur || 0)}s) | pings=${pings} | adShown=${anyAdShown} (${totalAdSecs}s) -> DONE`
    );

    const minReq = dur > 0 && dur < 45 ? Math.max(5, Math.floor(dur * 0.6)) : Math.min(45, targetSec);
    if (countAsView && finalSecs < minReq) {
      throw new Error(`short watch ${finalSecs.toFixed(1)}s (needed ${minReq}s)`);
    }

    return {
      seconds: Math.round(finalSecs),
      targetSeconds: targetSec,
      durationSeconds: Math.round(dur || 0),
      adShown: anyAdShown,
      adSeconds: totalAdSecs,
      watchtimePings: pings,
    };
  }

 async withTimeout(promise, ms, fallbackValue, label = 'op') {
  let timer = null;
  return Promise.race([
    Promise.resolve()
      .then(() => promise)
      .finally(() => {
        if (timer) clearTimeout(timer);
      }),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        console.warn(`[TIMEOUT] ${label} exceeded ${ms}ms`);
        resolve(fallbackValue);
      }, ms);
    }),
  ]);
}

 async watchAd(page, policy, label = 'bot') {
  const started = Date.now();
  let sawAd = false;
  let skipClicked = false;
  const deadline = started + 45000;

  const seedNum = String(label || 'bot')
    .split('')
    .reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
  const personalJitter = 0.35 + ((seedNum % 17) * 0.12) + Math.random() * 0.6;
  const mode = policy?.mode || (seedNum % 3 === 0 ? 'watch' : 'skip_after');
  const baseSkipSec = Math.max(5, Number(policy?.secs) || (5 + (seedNum % 4)));

  while (Date.now() < deadline) {
    if (!page || page.isClosed()) break;

    const adState = await page
      .evaluate(() => {
        const showing = !!document.querySelector(
          '.ad-showing, .ytp-ad-player-overlay, .ytp-ad-player-overlay-layout'
        );
        const skipEl = document.querySelector(
          '.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, button[aria-label*="Skip ad" i], button[aria-label*="Skip Ads" i], button[aria-label*="Skip" i]'
        );
        const skipReady = !!(
          skipEl &&
          skipEl.offsetParent !== null &&
          !skipEl.disabled &&
          getComputedStyle(skipEl).display !== 'none' &&
          getComputedStyle(skipEl).visibility !== 'hidden'
        );
        return { showing, skipReady };
      })
      .catch(() => ({ showing: false, skipReady: false }));

    if (adState.showing) {
      sawAd = true;
      if (Math.random() < 0.25) {
        const vp = page.viewportSize() || { width: 1366, height: 768 };
        await page.mouse
          .move(
            80 + Math.random() * Math.max(100, vp.width - 180),
            90 + Math.random() * Math.max(100, vp.height - 180),
            { steps: 4 + Math.floor(Math.random() * 5) }
          )
          .catch(() => {});
      }
    }

    if (adState.skipReady && !skipClicked) {
      const elapsed = (Date.now() - started) / 1000;
      const shouldSkipNow =
        mode === 'watch'
          ? elapsed >= baseSkipSec + 4 + personalJitter
          : elapsed >= baseSkipSec + personalJitter;

      if (shouldSkipNow) {
        const clicked = await page
          .evaluate(() => {
            const selectors = [
              '.ytp-ad-skip-button',
              '.ytp-ad-skip-button-modern',
              '.ytp-skip-ad-button',
              'button[aria-label*="Skip ad" i]',
              'button[aria-label*="Skip Ads" i]',
              'button[aria-label*="Skip" i]',
            ];
            for (const sel of selectors) {
              const els = [...document.querySelectorAll(sel)];
              for (const b of els) {
                if (
                  b &&
                  b.offsetParent !== null &&
                  !b.disabled &&
                  getComputedStyle(b).display !== 'none' &&
                  getComputedStyle(b).visibility !== 'hidden'
                ) {
                  b.click();
                  return true;
                }
              }
            }
            return false;
          })
          .catch(() => false);

        if (clicked) {
          skipClicked = true;
          await sleep(500 + Math.floor(Math.random() * 700));
          break;
        }
      }
    }

    if (!adState.showing && sawAd) break;
    if (!adState.showing && !sawAd && Date.now() - started > 10000) break;

    await sleep(450 + Math.floor(Math.random() * 450));
  }

  const secs = Math.round((Date.now() - started) / 1000);
  console.log(
    `[${label}] AD ${sawAd ? 'shown' : 'none'} ${secs}s mode=${mode} skipped=${skipClicked}`
  );
  return { sawAd, secs, skipped: skipClicked };
}

  async _leaseProtonWithRetry(profileName, tag, maxAttempts = 5) {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const lease = await proton.lease(profileName, tag);
        const burned =
          lease &&
          (isProtonServerBurned(lease.server) || isProtonServerBurned(lease.ip));

        if (burned) {
          if (lease.slotIdx >= 0) {
            try {
              proton.release(lease.slotIdx);
            } catch (_) {}
          }
          lastErr = new Error(`burned server/ip ${lease.server || ''} (${lease.ip || ''})`);
          await sleep(500 * attempt);
          continue;
        }

        if (lease && lease.ip && String(lease.ip).toLowerCase() !== 'no-ip') {
          return lease;
        }

        if (lease && lease.slotIdx >= 0) {
          try {
            proton.release(lease.slotIdx);
          } catch (_) {}
        }
        lastErr = new Error('no-ip on leased slot');
      } catch (err) {
        lastErr = err;
      }
      await sleep(750 * attempt);
    }
    throw lastErr || new Error('proton lease failed');
  } 
  

  async _fetchYoutubeTitle(videoUrl, videoId) {
    const id = videoId || extractYoutubeVideoId(videoUrl);
    if (!id) return { title: '', channel: '', handle: '' };

    try {
      const res = await fetch(
        `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${id}&format=json`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (res.ok) {
        const d = await res.json();
        const title = String(d.title || '').trim();
        const channel = String(d.author_name || '').trim();
        const handle = (d.author_url || '').split('/').pop() || '';
        if (title || channel) {
          console.log(`[META] ${id} -> title="${title}" | channel="${channel}" | handle="${handle}"`);
          return { title, channel, handle };
        }
      }
    } catch (_) {}

    try {
      const htmlRes = await fetch(`https://www.youtube.com/watch?v=${id}`, {
        headers: { 'accept-language': 'en-US,en;q=0.9' },
        signal: AbortSignal.timeout(10000),
      });
      const html = await htmlRes.text();
      const tMatch = html.match(/<title>(.*?) - YouTube<\/title>/i);
      const chMatch = html.match(/"ownerChannelName":"([^"]+)"/);
      const title = tMatch ? tMatch[1].trim() : '';
      const channel = chMatch ? chMatch[1].trim() : '';
      console.log(`[META-FALLBACK] ${id} -> title="${title}" | channel="${channel}"`);
      return { title, channel, handle: '' };
    } catch (_) {
      return { title: '', channel: '', handle: '' };
    }
  }

 async _impressionPass(page, meta, videoId, fp) {
    const deadline = Date.now() + 28000;
    const queries = buildImpressionQueries(meta);

    for (const q of queries) {
      if (Date.now() > deadline) break;
      const typed = await this._typeQuery(page, q, fp).catch(() => false);
      if (!typed) continue;

      for (let s = 0; s < 6; s++) {
        if (Date.now() > deadline) return false;
        const card = page.locator(`a[href*="v=${videoId}"]`).first();
        if (await card.isVisible({ timeout: 900 }).catch(() => false)) {
          const box = await card.boundingBox().catch(() => null);
          if (box) {
            const startX = Math.max(10, box.x + box.width / 2 + (Math.random() * 180 - 90));
            const startY = Math.max(10, box.y + box.height / 2 + (Math.random() * 180 - 90));
            await page.mouse.move(startX, startY, { steps: 4 + Math.floor(Math.random() * 5) }).catch(() => {});
            await page.mouse
              .move(
                box.x + 15 + Math.random() * Math.max(20, box.width - 30),
                box.y + 12 + Math.random() * Math.max(16, box.height - 24),
                { steps: 6 + Math.floor(Math.random() * 8) }
              )
              .catch(() => {});
            await sleep(450 + Math.random() * 1100);
            for (let j = 0; j < 2 + Math.floor(Math.random() * 2); j++) {
              await page.mouse
                .move(
                  box.x + 15 + Math.random() * Math.max(20, box.width - 30),
                  box.y + 12 + Math.random() * Math.max(16, box.height - 24),
                  { steps: 3 }
                )
                .catch(() => {});
              await sleep(200 + Math.random() * 450);
            }
          }
          await humanScroll(page, 200 + Math.random() * 750);
          await sleep(500 + Math.random() * 1300);
          return true;
        }
        await humanScroll(page, 220 + Math.random() * 680);
        await sleep(550 + Math.random() * 1400);
      }
    }
    return false;
  }

 async processImpressions(videoUrl, count) {
    const videoId = extractYoutubeVideoId(videoUrl);
    if (!videoId) throw new Error('bad videoUrl');
    const n = Math.max(1, parseInt(count, 10) || 1);
    const meta = await this._fetchYoutubeTitle(videoUrl, videoId);
    const profiles = await pickGuestViewProfiles(n, null);
    const concurrency = getBotConcurrency(profiles.length);
    const useProton = process.env.USE_PROTON_VPN !== 'false';

    let ok = 0;
    await runWithConcurrency(profiles, concurrency, async (profileName) => {
      let lease = null;
      let context = null;
      try {
        if (useProton) {
          lease = await this._leaseProtonWithRetry(profileName, `impr:${videoId}`, 2);
        } else {
          lease = { iface: 'wifi', country: 'IN', ip: 'local-wifi', slotIdx: -1, socks: null };
        }
        const launched = await this._launchWithProfile(profileName, {
          headless: process.env.HEADLESS === 'true',
          country: lease.country,
          proxyServer: lease.socks || null,
        });
        context = launched.context;
        await launched.page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
        await sleep(1000 + Math.random() * 1200);
        await this._dismissBanners(launched.page);

        const impQuery = buildImpressionQueries(meta)[0] || meta.channelName || meta.title;
        const typed = impQuery
          ? await this._typeQuery(launched.page, impQuery, launched.fp).catch(() => false)
          : false;
        if (typed && (await this._impressionPass(launched.page, meta, videoId, launched.fp))) {
          ok++;
        }
        await persistProfile(profileName, context, { lastImpressionAt: new Date() });
      } catch (err) {
        if (/private ip/i.test(err?.message || '') && lease?.server) {
          burnProtonServer(lease.server, 12 * 3600 * 1000);
        }
      } finally {
        if (context) await context.close().catch(() => {});
        if (lease && lease.slotIdx >= 0) proton.release(lease.slotIdx);
        await sleep(800 + Math.random() * 1800);
      }
    });

    console.log(`[IMPR] done=${profiles.length} ok=${ok}`);
    return ok;
  }

  async processViewsBatched(videoUrl, opts = {}) {
    const totalTarget = Math.max(1, parseInt(opts.botCount, 10) || 1);
    const batchSize = Math.max(1, parseInt(opts.batchSize || process.env.VIEW_BATCH_SIZE || '20', 10) || 20);
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

    if (totalTarget <= batchSize) {
      return await this.processViews(videoUrl, {
        ...opts,
        botCount: totalTarget,
        skipImpressions: true,
      });
    }

    let queuedTotal = 0;
    let completedTotal = 0;
    let batchNumber = 0;
    const allResults = [];
    const activeBatchPromises = [];

    const launchNextBatch = () => {
      if (queuedTotal >= totalTarget) return;
      const currentBatchSize = Math.min(batchSize, totalTarget - queuedTotal);
      queuedTotal += currentBatchSize;
      batchNumber += 1;

      const thisBatchNo = batchNumber;
      let batchDone = 0;
      let nextTriggered = false;

      console.log(
        `[BATCH ${thisBatchNo}] Starting ${currentBatchSize} views (${queuedTotal}/${totalTarget} queued)`
      );

      const p = this.processViews(videoUrl, {
        ...opts,
        botCount: currentBatchSize,
        skipImpressions: true,
        onProgress: async (res) => {
          batchDone += 1;
          completedTotal += 1;
          allResults.push(res);

          if (onProgress) {
            await Promise.resolve(onProgress(res)).catch(() => {});
          }

          const batchRemaining = currentBatchSize - batchDone;
          if (!nextTriggered && batchRemaining === 1 && queuedTotal < totalTarget) {
            nextTriggered = true;
            console.log(
              `[BATCH ${thisBatchNo}] 1 view remaining -> auto-triggering next batch (${queuedTotal}/${totalTarget} queued so far)`
            );
            launchNextBatch();
          }
        },
      }).then((batchResults) => {
        if (!nextTriggered && queuedTotal < totalTarget) {
          nextTriggered = true;
          console.log(
            `[BATCH ${thisBatchNo}] finished -> auto-triggering next batch (${queuedTotal}/${totalTarget} queued)`
          );
          launchNextBatch();
        }
        return batchResults;
      });

      activeBatchPromises.push(p);
    };

    launchNextBatch();

    while (activeBatchPromises.length > 0) {
      const pending = activeBatchPromises.splice(0, activeBatchPromises.length);
      await Promise.all(pending);
    }

    const ok = allResults.filter((r) => r.success).length;
    console.log(
      `[BATCH-ALL] Total done=${allResults.length}/${totalTarget} success=${ok} batches=${batchNumber}`
    );
    return allResults;
  }

  async processViews(videoUrl, opts = {}) {
    const count = Math.max(1, parseInt(opts.botCount, 10) || 1);
    const videoId = extractYoutubeVideoId(videoUrl);
    if (!videoId) throw new Error('bad videoUrl');

    const meta = await this._fetchYoutubeTitle(videoUrl, videoId);
    const perClick = Math.max(0, parseInt(process.env.IMPRESSIONS_PER_CLICK || '0', 10) || 0);
    const isSmallTest = count <= 5 && opts.forceImpressions !== true;

    const profiles = await pickGuestViewProfiles(count, videoId);
    const concurrency = getBotConcurrency(profiles.length);
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

    let idx = 0;
    const results = [];

    const worker = async () => {
      while (idx < profiles.length) {
        const name = profiles[idx++];
        let r;
        try {
          r = await this._performView(videoUrl, {
            profileName: name,
            videoId,
            title: meta.title,
            channelName: meta.channel,
            handle: meta.handle,
          });
        } catch (err) {
          r = { botName: name, success: false, error: err?.message || String(err) };
        }
        results.push(r);
        if (onProgress) await Promise.resolve(onProgress(r)).catch(() => {});
        await sleep(1200 + Math.random() * 3200);
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, profiles.length) }, () => worker())
    );

    const ok = results.filter((r) => r.success).length;
    const routes = results.reduce((m, r) => {
      const k = r.route ? r.route.split(':')[0] : 'none';
      m[k] = (m[k] || 0) + 1;
      return m;
    }, {});
    const countries = results.reduce((m, r) => {
      m[r.country || '?'] = (m[r.country || '?'] || 0) + 1;
      return m;
    }, {});
    console.log(
      `[VIEWS] done=${results.length} success=${ok} routes=${JSON.stringify(routes)} countries=${JSON.stringify(countries)}`
    );

    if (perClick > 0 && !isSmallTest && opts.skipImpressions !== true) {
      await this.processImpressions(videoUrl, ok * perClick).catch(() => {});
    }

    return results;
  }

  // async processViews(videoUrl, opts = {}) {
  //   const count = Math.max(1, parseInt(opts.botCount, 10) || 1);
  //   const videoId = extractYoutubeVideoId(videoUrl);
  //   if (!videoId) throw new Error('bad videoUrl');

  //   const meta = await this._fetchYoutubeTitle(videoUrl, videoId);
  //   const perClick = Math.max(0, parseInt(process.env.IMPRESSIONS_PER_CLICK || '8', 10) || 0);
  //   if (perClick > 0 && opts.skipImpressions !== true) {
  //     this.processImpressions(videoUrl, count * perClick).catch(() => {});
  //   }

  //   const profiles = await pickGuestViewProfiles(count, videoId);
  //   const concurrency = getBotConcurrency(profiles.length);
  //   const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

  //   let idx = 0;
  //   const results = [];

  //   async function worker() {
  //     while (idx < profiles.length) {
  //       const name = profiles[idx++];
  //       const r = await this._performView(videoUrl, {
  //         profileName: name,
  //         videoId,
  //         title: meta.title,
  //         channelName: meta.channel,
  //         handle: meta.handle,
  //       });
  //       results.push(r);
  //       if (onProgress) await Promise.resolve(onProgress(r)).catch(() => {});
  //       await sleep(1200 + Math.random() * 4200);
  //     }
  //   }

  //   await Promise.all(
  //     Array.from({ length: Math.min(concurrency, profiles.length) }, () => worker.call(this))
  //   );

  //   const ok = results.filter((r) => r.success).length;
  //   const routes = results.reduce((m, r) => {
  //     const k = r.route ? r.route.split(':')[0] : 'none';
  //     m[k] = (m[k] || 0) + 1;
  //     return m;
  //   }, {});
  //   const countries = results.reduce((m, r) => {
  //     m[r.country || '?'] = (m[r.country || '?'] || 0) + 1;
  //     return m;
  //   }, {});
  //   console.log(`[VIEWS] done=${results.length} success=${ok} routes=${JSON.stringify(routes)} countries=${JSON.stringify(countries)}`);
  //   return results;
  // }

  async performActionWithBot(videoUrl, botData, options = {}) {
    const watchHours = !!options.watchHours;
    const viewOnly = !!options.viewOnly || watchHours;
    const doLike = viewOnly ? false : options.doLike !== false;
    const doComment = viewOnly ? false : !!options.doComment;
    const commentText = doComment ? (options.commentText || pickRandomComment(options.comments)) : null;
    const videoId = extractYoutubeVideoId(videoUrl);

    const lease = await proton.lease(botData.botName, videoId);
    const { browser, context, page, fingerprint: fp } = await this._launchWithProfile(botData.botName, {
      headless: false,
      country: lease.country,
      proxyServer: lease.socks || null,
    });

    const result = {
      botName: botData.botName,
      success: false,
      liked: false,
      alreadyLiked: false,
      commented: false,
      commentText: commentText || null,
      error: null,
      watchedSeconds: 0,
    };

    try {
      await page.goto('https://www.youtube.com', { waitUntil: 'domcontentloaded', timeout: navTimeout() });
      await sleep(2000);
      await this._dismissBanners(page);

      if (!(await this._isLoggedIn(page))) {
        const cookies = normalizeCookies(botData.cookies || []);
        await context.addCookies(cookies).catch(() => {});
        await page.goto('https://www.youtube.com', { waitUntil: 'domcontentloaded', timeout: navTimeout() });
        await sleep(2000);
      }

      if (!(await this._isLoggedIn(page))) {
        await Bot.updateOne({ _id: botData._id }, { $set: { sessionExpired: true } }).catch(() => {});
        throw new Error('Session expired');
      }
      await Bot.updateOne({ _id: botData._id }, { $set: { sessionExpired: false } }).catch(() => {});

      const meta = {
        videoId,
        title: options.videoTitle,
        channelName: options.channelName,
        handle: options.handle,
      };
      const state = { page, context, fp, meta, videoId, label: botData.botName, stats: { watchtime: 0 } };

      let route = await this._navigateTrusted(state, meta, fp);
      const landed = state.page?.url?.() || '';
      if (!route || (!landed.includes('/search') && !route.startsWith('search'))) {
        const q = meta.channelName
          ? `${meta.channelName} ${meta.title || ''}`.trim().slice(0, 85)
          : (meta.title || meta.handle || videoId).slice(0, 85);
        if (q) {
          const okS = await this._typeQuery(state.page, q, fp).catch(() => false);
          if (okS && (await this._clickTargetVideo(state.page, videoId, fp, 6).catch(() => false))) {
            route = 'search:forced';
          }
        }
      }
      if (!route) throw new Error('trusted route failed');

      await this._recoverFromError(state, 3);
      await simulateHumanBehavior(state.page, fp);
      const watched = await this._watchVideo(state, {
        viewOnly: !!options.viewOnly,
        watchHours,
        targetSec: 80 + Math.floor(Math.random() * 60),
      });
      result.watchedSeconds = watched.seconds;

      if (doLike) {
        const likeResult = await this._clickLike(state.page);
        result.liked = !!likeResult.success && !likeResult.alreadyLiked;
        result.alreadyLiked = !!likeResult.alreadyLiked;
      }

      if (doComment && commentText) {
        await this._postComment(state.page, commentText);
        result.commented = true;
      }

      result.success = true;
    } catch (err) {
      result.error = err.message;
    } finally {
      await persistProfile(botData.botName, context, {
        lastVideoId: videoId || '',
        lastWatchedAt: new Date(),
        lastCountry: lease.country,
        lastIp: lease.ip,
      }).catch(() => {});
      await browser.close().catch(() => {});
      if (lease && lease.slotIdx >= 0) {
        try {
          proton.release(lease.slotIdx);
        } catch (_) {}
      }
    }

    return result;
  }

  async performLikeWithBot(videoUrl, botData) {
    return this.performActionWithBot(videoUrl, botData, { doLike: true, doComment: false });
  }

  async _clickLike(page) {
    const btn = page.locator(
      'like-button-view-model button, #segmented-like-button button, button[aria-label*="like this video" i]'
    ).first();
    if ((await btn.count()) > 0) {
      const pressed = await btn.getAttribute('aria-pressed').catch(() => 'false');
      if (pressed === 'true') return { success: true, alreadyLiked: true };
      await btn.click({ delay: 60 }).catch(() => {});
      await sleep(1000);
      return { success: true, alreadyLiked: false };
    }
    return { success: false, error: 'Like button not found' };
  }

  async _postComment(page, text) {
    await page.evaluate(() => window.scrollBy(0, 600));
    await sleep(1500);
    const box = page.locator('#placeholder-area, #simplebox-placeholder').first();
    if ((await box.count()) > 0) {
      await box.click();
      await page.keyboard.type(text, { delay: 40 });
      const sub = page.locator('#submit-button button').first();
      if ((await sub.count()) > 0) await sub.click();
    }
  }

  _shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  async _pickRandomBots(count) {
    const active = await Bot.find({ sessionExpired: { $ne: true } });
    const pool = active.length >= count ? active : await Bot.find();
    this._shuffle(pool);
    return pool.slice(0, Math.min(count, pool.length));
  }

  async processActions(videoUrl, opts = {}) {
    const pool = await this._pickRandomBots(opts.botCount || 1);
    const concurrency = getBotConcurrency(pool.length);
    return runWithConcurrency(pool, concurrency, (bot) =>
      this.performActionWithBot(videoUrl, bot, opts)
    );
  }

  async processWatchHours(videoUrl, opts = {}) {
    const pool = await this._pickRandomBots(opts.botCount || 1);
    return runWithConcurrency(pool, getBotConcurrency(pool.length), (bot) =>
      this.performActionWithBot(videoUrl, bot, { watchHours: true, viewOnly: true, doLike: false })
    );
  }

  async processMultipleLikes(videoUrl, botCount) {
    return this.processActions(videoUrl, { botCount, doLike: true, doComment: false });
  }

  async processSubscribe(url, opts = {}) {
    const pool = await this._pickRandomBots(opts.botCount || 1);
    return runWithConcurrency(pool, getBotConcurrency(pool.length), (bot) =>
      this.performSubscribeWithBot(url, bot)
    );
  }

  async performSubscribeWithBot(url, botData) {
    const videoId = extractYoutubeVideoId(url);
    const lease = await proton.lease(botData.botName, videoId);
    const { browser, page } = await this._launchWithProfile(botData.botName, {
      headless: false,
      country: lease.country,
      proxyServer: lease.socks || null,
    });
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: navTimeout() });
      const btn = page.locator('ytd-subscribe-button-renderer button').first();
      if ((await btn.count()) > 0) await btn.click();
      return { botName: botData.botName, success: true };
    } catch (err) {
      return { botName: botData.botName, success: false, error: err.message };
    } finally {
      await browser.close().catch(() => {});
      proton.release(lease.slotIdx);
    }
  }
}

module.exports = new BotService();