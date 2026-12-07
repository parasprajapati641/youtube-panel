'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { chromium } = require('patchright');
const Bot = require('../models/bot.model');
const BotLike = require('../models/botLike.model');
const ViewBot = require('../models/viewBot.model');
const { normalizeCookies, hasAuthCookies } = require('../utils/cookie.util');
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
    if (i + 4 > h.length) h = crypto.createHash('sha256').update(h).digest();
    const v = h.readUInt32BE(i) / 0xffffffff;
    i += 4;
    return v;
  };
}

function getBotConcurrency(totalBots) {
  const total = Math.max(1, parseInt(totalBots, 10) || 1);
  const envCap = parseInt(process.env.PROTON_SLOTS || '0', 10);
  const minRaw = process.env.BOT_CONCURRENCY_MIN;
  const maxRaw = process.env.BOT_CONCURRENCY_MAX;
  const percentRaw = process.env.BOT_CONCURRENCY_PERCENT || process.env.BOT_CONCURRENCY_PER_100;

  const min = Math.max(1, parseInt(minRaw !== undefined && minRaw !== '' ? minRaw : '1', 10) || 1);
  const max = Math.max(1, parseInt(maxRaw !== undefined && maxRaw !== '' ? maxRaw : '2', 10) || 2);
  const percent = Math.max(1, parseInt(percentRaw !== undefined && percentRaw !== '' ? percentRaw : '10', 10) || 10);

  let c = Math.round((total * percent) / 100);
  if (c < min) c = min;
  if (c > max) c = max;
  if (envCap > 0) c = Math.min(c, envCap);
  return Math.min(c, total);
}

async function runWithConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const i = nextIndex++;
      if (i >= items.length) return;
      results[i] = await workerFn(items[i], i);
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
  let guard = 0;

  while (picked.size < need && guard < need * 45) {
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

function burnProtonServer(server, durationMs = 6 * 3600 * 1000) {
  if (!server) return;
  burnedServerUntil.set(String(server), Date.now() + durationMs);
}

function isProtonServerBurned(server) {
  if (!server) return false;
  const until = burnedServerUntil.get(String(server)) || 0;
  if (until <= Date.now()) {
    burnedServerUntil.delete(String(server));
    return false;
  }
  return true;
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

function buildQueryVariants(title, channelName, handle) {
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
  const out = [];

  if (h) out.push({ route: 'search_handle', q: h });
  if (ch) out.push({ route: 'search_channel', q: ch });
  if (words.length >= 2) {
    const i = Math.floor(Math.random() * (words.length - 1));
    out.push({ route: 'search_2w', q: `${words[i]} ${words[i + 1]}` });
  }
  if (words.length >= 3) {
    const s = Math.floor(Math.random() * (words.length - 2));
    out.push({ route: 'search_3w', q: words.slice(s, s + 3).join(' ') });
  }
  if (words.length && ch) out.push({ route: 'search_title_channel', q: `${words[0]} ${ch}` });
  if (words.length) out.push({ route: 'search_partial', q: words.slice(0, 2).join(' ') });
  if (words.length === 1) out.push({ route: 'search_word', q: words[0] });

  return out.filter((x) => x.q).sort(() => Math.random() - 0.5);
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

  async _launchWithProfile(botName, { headless = false, forLogin = false, country = 'US', proxyServer = null } = {}) {
    const userDataDir = profileDir(botName);
    const chromePath = findChromePath();
    const { args: baseArgs, width, height, lowMem } = vmwareArgs();
    let args = [...baseArgs];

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
    const fp = buildFingerprint(botName, { lowMem: fpLowMem, browserBrand: 'Google Chrome', country });
    logFingerprint(fp);
    const fpOpts = contextOptionsFromFp(fp);

    if (!headless && !lowMem && !fp.isMobile) args.push('--start-maximized');
    if (fp.viewport && fp.viewport.width && fp.viewport.height) {
      args.push(`--window-size=${fp.viewport.width},${fp.viewport.height}`);
    }

    const launchOpts = {
      headless: !!headless,
      args,
      ignoreDefaultArgs: ['--enable-automation'],
      ...fpOpts,
      viewport: fpLowMem && !fp.isMobile ? { width: width || 1024, height: height || 576 } : fpOpts.viewport,
    };

    if (proxyServer) {
      launchOpts.proxy = typeof proxyServer === 'string' ? { server: proxyServer } : proxyServer;
    }

    if (chromePath) launchOpts.executablePath = chromePath;
    else if (forLogin && process.env.USE_CHANNEL_CHROME !== 'false') launchOpts.channel = 'chrome';

    const context = await chromium.launchPersistentContext(userDataDir, launchOpts);
    await context.addInitScript(fingerprintInitScript(), initScriptPayload(fp));
    await context.setExtraHTTPHeaders(clientHintHeaders(fp)).catch(() => {});

    const page = context.pages()[0] || (await context.newPage());
    return { browser: context, context, page, fingerprint: fp, userDataDir };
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
    if (!page || page.isClosed()) return 'page_closed';
    try {
      const info = await page.evaluate(() => {
        const ytpError = !!document.querySelector('.ytp-error-content-wrap-reason, .ytp-error');
        const bodyText = document.body ? document.body.innerText.slice(0, 1600) : '';
        return { ytpError, bodyText };
      });
      if (/confirm you.re not a robot|unusual traffic|sign in to confirm/i.test(info.bodyText)) {
        return 'botcheck';
      }
      if (info.ytpError || /something went wrong|please refresh or try again|An error occurred|Try again later|playback error|Error code/i.test(info.bodyText)) {
        return 'player_error';
      }
      if (/Connect to the Internet|You.re offline/i.test(info.bodyText)) {
        return 'offline';
      }
      return null;
    } catch (_) {
      return 'page_glitch';
    }
  }

  async _recoverFromError(state, maxTries = 2) {
    const { context, videoId, fp, meta, label } = state;
    const tries = Math.min(3, Math.max(1, maxTries));

    for (let attempt = 1; attempt <= tries; attempt++) {
      const errKind = await this._classifyBotError(state.page);
      if (!errKind) return true;

      if (errKind === 'botcheck') {
        console.warn(`[RECOVER] [${label}] botcheck detected -> skip in-place reload, rotate IP/server`);
        state._lastErrorKind = 'botcheck';
        return false;
      }

      console.log(`[RECOVER] [${label}] try=${attempt}/${tries} err=${errKind} action=back_or_research`);

      try {
        if (!state.page || state.page.isClosed()) {
          state.page = await context.newPage();
          await context.setExtraHTTPHeaders(clientHintHeaders(fp)).catch(() => {});
        }

        if (attempt === 1 && state.page.url().includes('watch?v=')) {
          await state.page.goBack({ waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
          await sleep(1200 + Math.random() * 900);
          await this._dismissBanners(state.page);
          if (videoId && (await this._clickTargetVideo(state.page, videoId, fp, 6))) {
            await sleep(1500);
            if (!(await this._classifyBotError(state.page))) return true;
          }
        }

        const oldPage = state.page;
        const freshPage = await context.newPage();
        await context.setExtraHTTPHeaders(clientHintHeaders(fp)).catch(() => {});
        state.page = freshPage;
        await oldPage.close().catch(() => {});

        await freshPage.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
        await sleep(1400 + Math.random() * 1100);
        await this._dismissBanners(freshPage);

        const navMeta = meta || { videoId, title: '', channelName: '', handle: '' };
        const route = await this._navigateTrusted(freshPage, navMeta, videoId, fp);
        if (route) {
          await sleep(1400);
          if (!(await this._classifyBotError(freshPage))) return true;
        }
      } catch (_) {}

      await sleep(900 + Math.random() * 800);
    }

    const finalErr = await this._classifyBotError(state.page);
    if (finalErr === 'botcheck') state._lastErrorKind = 'botcheck';
    return !finalErr;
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
    const openBtns = [
      'button#search-icon-legacy',
      'button#search-icon',
      'ytm-topbar-menu-button-renderer button',
      'yt-searchbox button[aria-label="Search"]',
      'button[aria-label="Search YouTube"]',
      'button[aria-label="Search"]',
      'ytm-mobile-topbar-renderer button[aria-label*="Search" i]',
      '.icon-button.topbar-menu-button-avatar-button',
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
    if (!(await input.isVisible({ timeout: 1200 }).catch(() => false))) {
      for (const btnSel of openBtns) {
        const btn = page.locator(btnSel).first();
        if (await btn.isVisible({ timeout: 900 }).catch(() => false)) {
          await btn.click({ timeout: 2000 }).catch(() => {});
          await sleep(500);
          input = page.locator(inputSelectors.join(', ')).first();
          if (await input.isVisible({ timeout: 1200 }).catch(() => false)) break;
        }
      }
    }

    if (!(await input.isVisible({ timeout: 1200 }).catch(() => false))) {
      console.warn(`[SEARCH] Search input not visible on ${page.url()} -> search fallback`);
      const baseOrigin = /m\.youtube\.com/i.test(page.url())
        ? 'https://m.youtube.com'
        : 'https://www.youtube.com';
      await page
        .goto(`${baseOrigin}/results?search_query=${encodeURIComponent(q)}`, {
          waitUntil: 'domcontentloaded',
          timeout: navTimeout(),
        })
        .catch(() => {});
      await sleep(1400);
      await this._dismissBanners(page);
      return await page
        .locator('a[href*="/watch?v="]')
        .first()
        .isVisible({ timeout: 4000 })
        .catch(() => false);
    }

    await humanClick(page, input, fp);
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});

    const typoRate = fp?.behaviour?.typoChance ?? fp?.typoChance ?? 0;
    for (const ch of q) {
      await page.keyboard.type(ch, { delay: 35 + Math.random() * 75 });
      if (Math.random() < typoRate) {
        await page.keyboard.type('x');
        await sleep(90 + Math.random() * 160);
        await page.keyboard.press('Backspace');
      }
    }

    await sleep(300 + Math.random() * 400);
    await page.keyboard.press('Enter');
    await page
      .waitForSelector(
        'ytd-video-renderer, yt-lockup-view-model, ytm-video-with-context-renderer, a[href*="/watch?v="]',
        { timeout: actionTimeout() }
      )
      .catch(() => {});
    await sleep(1000 + Math.random() * 900);
    return true;
  }

  async _clickTargetVideo(page, videoId, fp, maxScrolls = 9) {
    for (let s = 0; s < maxScrolls; s++) {
      const loc = page.locator(`a[href*="v=${videoId}"]`).first();
      if (await loc.isVisible({ timeout: 1200 }).catch(() => false)) {
        const box = await loc.boundingBox().catch(() => null);
        if (box) {
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 7 }).catch(() => {});
          await sleep(450 + Math.random() * 850);
        }
        await humanClick(page, loc, fp);
        await page.waitForSelector('video, #movie_player', { timeout: actionTimeout() }).catch(() => {});
        return true;
      }
      await humanScroll(page, 360 + Math.random() * 480);
      await sleep(600 + Math.random() * 700);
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

    await page.goto('https://www.google.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
    await sleep(1200 + Math.random() * 900);
    await this._dismissBanners(page);

    if (/google\.com\/sorry/i.test(page.url())) {
      return null;
    }

    const box = page.locator('textarea[name="q"], input[name="q"]').first();
    if (!(await box.isVisible({ timeout: 4000 }).catch(() => false))) return null;

    await humanClick(page, box, fp);
    await page.keyboard.type(`${queryBase} youtube`, { delay: 40 + Math.random() * 60 });
    await page.keyboard.press('Enter');
    await page.waitForSelector('a h3, div#search a', { timeout: 12000 }).catch(() => {});
    await sleep(900 + Math.random() * 800);

    if (/google\.com\/sorry/i.test(page.url())) {
      return null;
    }

    const links = page.locator('a[href*="youtube.com/watch"]');
    const n = await links.count().catch(() => 0);
    if (!n) return null;

    const pickLink = links.nth(Math.floor(Math.random() * Math.min(n, 5)));
    await humanClick(page, pickLink, fp).catch(() => {});
    await sleep(2200 + Math.random() * 1500);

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

  async _navigateTrusted(page, { videoId, title, channelName, handle }, fp) {
    if (!videoId) throw new Error('Missing target videoId for Search/Channel navigation');
    const variants = buildQueryVariants(title, channelName, handle);
    console.log(`[NAV] Target=${videoId} | variants=${variants.map((v) => v.q).join(' | ') || 'NONE'}`);

    if (!variants.length) {
      throw new Error(`No search queries generated (title="${title}", channel="${channelName}")`);
    }

    const seedKey = fp?.seed || fp?.botName || 'default';
    const recent = recentRoutesBySeed.get(seedKey) || [];
    const tried = new Set();

    const routeHandlers = {
      search: () => this._routeSearch(page, { videoId, title, channelName, handle }, fp),
      channel: () => this._routeChannel(page, { videoId, title, channelName, handle }, fp),
      browse: () => this._routeBrowse(page, { videoId, title, channelName, handle }, fp),
      other: () => this._routeOther(page, { videoId, title, channelName, handle }, fp),
      external: () => this._routeExternal(page, { videoId, title, channelName, handle }, fp),
    };

    for (let i = 0; i < 5; i++) {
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

      await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
      await sleep(700 + Math.random() * 600);
    }

    return null;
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
    await sleep(1800 + Math.random() * 2000);
    await this._dismissBanners(page);

    const modeRoll = Math.random();
    if (modeRoll < 0.45) {
      await humanScroll(page, 300 + Math.random() * 450);
    } else if (modeRoll < 0.8) {
      await this._typeQuery(page, topic, fp).catch(() => {});
    } else {
      await page.goto('https://www.youtube.com/feed/trending', { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
      await sleep(1500 + Math.random() * 1200);
      await humanScroll(page, 250 + Math.random() * 350);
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
    const targetVolume = fp.volumeLevel || Number((0.25 + Math.random() * 0.75).toFixed(2));
    let targetSec = effectiveOpts.targetSec || beh.watchSeconds || 110;

    const getPlayerCtx = () => state.page.frames().find((f) => f.url().includes('youtube.com/embed/')) || state.page;

    await state.page.locator('#movie_player').first().scrollIntoViewIfNeeded({ timeout: 6000 }).catch(() => {});
    await sleep(400 + Math.random() * 700);

    await getPlayerCtx()
      .evaluate((vol) => {
        const v = document.querySelector('video');
        if (!v) return;
        v.muted = false;
        v.volume = vol;
        if (v.paused) {
          v.play().catch(() => {
            v.muted = true;
            v.play().catch(() => {});
          });
        }
      }, targetVolume)
      .catch(() => {});

    const policy = adPolicy(seededRng(`${fp.seed || botName}|ad|${Date.now()}`));
    await sleep(1500);
    const adResult = await watchAd(state.page, policy, botName);
    let totalAdSecs = adResult.secs || 0;
    let anyAdShown = !!adResult.sawAd;

    const dur = await getPlayerCtx()
      .evaluate(() => {
        const v = document.querySelector('video');
        return v && isFinite(v.duration) ? v.duration : 0;
      })
      .catch(() => 0);

    const mids = midRollTargets(dur);
    if (mids.length) {
      const nextMid = mids.find((m) => m > targetSec);
      if (nextMid) targetSec = Math.min(nextMid + 3, Math.max(targetSec, dur - 2));
    }

    let maxPlayed = 0;
    const wall = Date.now() + (targetSec + 60) * 1000;
    let step = 0;
    const pauseAt = 8 + Math.floor(Math.random() * 14);
    const seekAt = 10 + Math.floor(Math.random() * 12);
    const scrollAt = 7 + Math.floor(Math.random() * 10);
    let paused = false;
    const doPause = beh.doPause ?? fp.doPause ?? false;
    const doSeek = beh.doSeek ?? fp.doSeek ?? false;
    const doScrollComments = beh.doScrollComments ?? fp.doScrollComments ?? false;

    while (maxPlayed < targetSec && Date.now() < wall) {
      step++;
      if (!state.page || state.page.isClosed()) {
        throw new Error('Target page or context closed during playback');
      }

      if (step % 4 === 0) {
        const errKind = await this._classifyBotError(state.page);
        if (errKind) {
          if (errKind === 'botcheck') {
            state._lastErrorKind = 'botcheck';
            throw new Error('botcheck during playback');
          }
          const recovered = await this._recoverFromError(state, 2);
          if (!recovered) throw new Error(`unrecovered page error: ${errKind}`);
          await sleep(1800);
          continue;
        }
      }

      if (step % 2 === 0) {
        const showing = await state.page
          .evaluate(() => !!document.querySelector('.ad-showing'))
          .catch(() => false);
        if (showing) {
          const midAd = await watchAd(state.page, policy, botName);
          if (midAd.sawAd) anyAdShown = true;
          totalAdSecs += midAd.secs || 0;
        }
      }

      const cur = await getPlayerCtx()
        .evaluate((vol) => {
          const v = document.querySelector('video');
          if (!v) return 0;
          if (v.muted) {
            v.muted = false;
            v.volume = vol;
          }
          if (v.paused && !v.ended) v.play().catch(() => {});
          return v.currentTime;
        }, targetVolume)
        .catch(() => 0);
      if (cur > maxPlayed) maxPlayed = cur;

      if (step % 3 === 0) {
        await state.page.mouse
          .move(120 + Math.random() * 700, 120 + Math.random() * 380, { steps: 5 })
          .catch(() => {});
      }
      if (doPause && !paused && step >= pauseAt && maxPlayed >= 15) {
        paused = true;
        await state.page.keyboard.press('k').catch(() => {});
        await sleep(1100 + Math.random() * 1900);
        await state.page.keyboard.press('k').catch(() => {});
      }
      if (doSeek && step === seekAt) {
        await state.page.keyboard.press('ArrowRight').catch(() => {});
      }
      if (doScrollComments && step === scrollAt) {
        await humanScroll(state.page, 300 + Math.random() * 400);
      }

      await sleep(1250 + Math.random() * 750);
    }

    if (!state.page.isClosed() && Math.random() < 0.22) {
      await state.page.keyboard.press('Home').catch(() => {});
      await sleep(1100);
      const extraSecs = 15 + Math.floor(Math.random() * 20);
      await sleep(extraSecs * 1000);
      maxPlayed += extraSecs;
    }

    const pings = state.stats?.watchtime ?? 0;
    console.log(`[${botName}] watched ${maxPlayed.toFixed(1)}s | pings=${pings} | adShown=${anyAdShown} (${totalAdSecs}s)`);

    if (countAsView && maxPlayed < 45) {
      throw new Error(`short watch ${maxPlayed.toFixed(1)}s`);
    }

    return { seconds: Math.round(maxPlayed), adShown: anyAdShown, adSeconds: totalAdSecs, watchtimePings: pings };
  }

  async _leaseProtonWithRetry(profileName, tag, maxAttempts = 4) {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const lease = await proton.lease(profileName, tag);
        if (lease && isProtonServerBurned(lease.server)) {
          if (lease.slotIdx >= 0) proton.release(lease.slotIdx);
          lastErr = new Error(`burned server ${lease.server}`);
          await sleep(400 * attempt);
          continue;
        }
        if (lease && lease.ip && String(lease.ip).toLowerCase() !== 'no-ip') {
          return lease;
        }
        if (lease && lease.slotIdx >= 0) proton.release(lease.slotIdx);
        lastErr = new Error('no-ip on leased slot');
      } catch (err) {
        lastErr = err;
      }
      await sleep(600 * attempt);
    }
    throw lastErr || new Error('proton lease failed');
  }

  async _performView(videoUrl, { profileName, videoId, title, channelName, handle }) {
    const maxAttempts = Math.max(1, parseInt(process.env.VIEW_MAX_ATTEMPTS || '3', 10) || 3);
    const useProton = process.env.USE_PROTON_VPN !== 'false';
    const meta = { videoId, title, channelName, handle };

    const finalResult = {
      botName: profileName,
      success: false,
      watchedSeconds: 0,
      adShown: false,
      adSeconds: 0,
      attempts: 0,
      error: null,
      route: null,
      country: null,
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      finalResult.attempts = attempt;
      let lease = null;
      let context = null;
      let stopTicker = null;
      const stopRef = { stopped: false };
      let attemptSuccess = false;
      let attemptRoute = null;
      let attemptCountry = null;
      let attemptIp = '';

      try {
        if (useProton) {
          lease = await this._leaseProtonWithRetry(profileName, videoId, 4);
          process.env.YT_PROXY_IFACE = lease.iface;
        } else {
          lease = { iface: 'wifi', country: 'IN', ip: 'local-wifi', slotIdx: -1, socks: null };
        }
        attemptCountry = lease.country || null;
        attemptIp = lease.ip || '';
        finalResult.country = attemptCountry;

        const launched = await this._launchWithProfile(profileName, {
          headless: process.env.HEADLESS === 'true',
          country: lease.country,
          proxyServer: lease.socks || null,
        });
        context = launched.context;
        const { fingerprint: fp, userDataDir } = launched;
        stopTicker = startCookieTicker(profileName, context, stopRef);

        const stats = { watchtime: 0 };
        context.on('response', (res) => {
          try {
            if (res.url().includes('/api/stats/watchtime') && res.status() < 400) {
              stats.watchtime++;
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
          await persistProfile(profileName, context, { warmed: true, warmedAt: new Date() });
        }

        const route = await this._navigateTrusted(state.page, meta, videoId, fp);
        if (!route) throw new Error('not reachable via trusted route');
        attemptRoute = route;
        finalResult.route = route;

        await this._dismissBanners(state.page);
        const preErr = await this._classifyBotError(state.page);
        if (preErr === 'botcheck') {
          if (lease?.server) burnProtonServer(lease.server);
          throw new Error('botcheck on exit');
        }
        if (preErr) {
          const okRec = await this._recoverFromError(state, 2);
          if (!okRec) {
            if (state._lastErrorKind === 'botcheck' && lease?.server) burnProtonServer(lease.server);
            throw new Error(`unrecovered ${preErr}`);
          }
        }

        await simulateHumanBehavior(state.page, fp);
        await sleep(1100 + Math.random() * 1500);

        const dur = await state.page
          .evaluate(() => {
            const v = document.querySelector('video');
            return v && isFinite(v.duration) ? v.duration : 0;
          })
          .catch(() => 0);

        const min = parseInt(process.env.VIEW_WATCH_TIME_MIN || '110', 10) || 110;
        const maxS = parseInt(process.env.VIEW_WATCH_TIME_MAX || '300', 10) || 300;
        const bias = fp.behaviour?.watchSeconds
          ? Math.min(maxS, Math.max(min, fp.behaviour.watchSeconds))
          : min + Math.floor(Math.random() * (maxS - min + 1));

        let target = bias + Math.floor(Math.random() * 25) - 10;
        if (dur > 20 && dur < 90) {
          target = Math.max(35, Math.floor(dur * (0.6 + Math.random() * 0.3)));
        } else {
          target = Math.min(Math.max(target, min), maxS);
        }

        const watched = await this._watchVideo(state, {
          viewOnly: true,
          watchHours: false,
          targetSec: target,
        });
        finalResult.watchedSeconds = watched.seconds;
        finalResult.adShown = watched.adShown;
        finalResult.adSeconds = watched.adSeconds;

        if (Math.random() < 0.72) {
          const next = state.page.locator('a[href*="/watch?v="]').nth(1 + Math.floor(Math.random() * 6));
          if (await next.isVisible({ timeout: 1500 }).catch(() => false)) {
            await humanClick(state.page, next, fp).catch(() => {});
            await sleep(10000 + Math.random() * 18000);
          }
        }

        markViewProfileWatched(profileName, videoId);
        attemptSuccess = true;
        finalResult.success = true;
        finalResult.error = null;
      } catch (err) {
        const msg = err.message || String(err);
        finalResult.error = msg;
        console.error(`[VIEW ${attempt}/${maxAttempts}] ${profileName} fail: ${msg}`);
        if (/botcheck/i.test(msg) && lease?.server) {
          burnProtonServer(lease.server);
        }
      } finally {
        if (stopTicker) stopTicker();
        if (context) {
          await persistProfile(
            profileName,
            context,
            {
              lastVideoId: videoId || '',
              lastWatchedAt: new Date(),
              lastRoute: attemptRoute || finalResult.route || '',
              lastCountry: attemptCountry || '',
              lastIp: attemptIp || '',
            },
            attemptSuccess
          );
          await context.close().catch(() => {});
        }
        if (lease && lease.slotIdx >= 0) proton.release(lease.slotIdx);
      }

      if (attemptSuccess) return finalResult;
      if (attempt < maxAttempts) {
        await sleep(2000 + Math.random() * 2000);
      }
    }

    return finalResult;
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
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 }).catch(() => {});
            await sleep(700 + Math.random() * 1300);
            await page.mouse.move(box.x + 25, box.y + 20, { steps: 4 }).catch(() => {});
            await sleep(400 + Math.random() * 600);
          }
          await humanScroll(page, 180 + Math.random() * 240);
          await sleep(650 + Math.random() * 800);
          return true;
        }
        await humanScroll(page, 320 + Math.random() * 380);
        await sleep(650 + Math.random() * 700);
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
        await sleep(1100 + Math.random() * 900);
        await this._dismissBanners(launched.page);
        if (await this._impressionPass(launched.page, meta, videoId, launched.fp)) ok++;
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

  async processViews(videoUrl, opts = {}) {
    const count = Math.max(1, parseInt(opts.botCount, 10) || 1);
    const videoId = extractYoutubeVideoId(videoUrl);
    if (!videoId) throw new Error('bad videoUrl');

    const meta = await this._fetchYoutubeTitle(videoUrl, videoId);
    const perClick = Math.max(0, parseInt(process.env.IMPRESSIONS_PER_CLICK || '8', 10) || 0);
    if (perClick > 0 && opts.skipImpressions !== true) {
      this.processImpressions(videoUrl, count * perClick).catch(() => {});
    }

    const profiles = await pickGuestViewProfiles(count, videoId);
    const concurrency = getBotConcurrency(profiles.length);
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

    let idx = 0;
    const results = [];

    async function worker() {
      while (idx < profiles.length) {
        const name = profiles[idx++];
        const r = await this._performView(videoUrl, {
          profileName: name,
          videoId,
          title: meta.title,
          channelName: meta.channel,
          handle: meta.handle,
        });
        results.push(r);
        if (onProgress) await Promise.resolve(onProgress(r)).catch(() => {});
        await sleep(1200 + Math.random() * 4200);
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(concurrency, profiles.length) }, () => worker.call(this))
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
    console.log(`[VIEWS] done=${results.length} success=${ok} routes=${JSON.stringify(routes)} countries=${JSON.stringify(countries)}`);
    return results;
  }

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

      const route = await this._navigateTrusted(state.page, meta, videoId, fp);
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
      });
      await browser.close().catch(() => {});
      proton.release(lease.slotIdx);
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