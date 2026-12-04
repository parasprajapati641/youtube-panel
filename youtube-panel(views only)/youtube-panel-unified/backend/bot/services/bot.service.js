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
  const minRaw = process.env.BOT_CONCURRENCY_MIN;
  const maxRaw = process.env.BOT_CONCURRENCY_MAX;
  const percentRaw = process.env.BOT_CONCURRENCY_PERCENT || process.env.BOT_CONCURRENCY_PER_100;

  const min = Math.max(1, parseInt(minRaw !== undefined && minRaw !== '' ? minRaw : '1', 10) || 1);
  const max = Math.max(1, parseInt(maxRaw !== undefined && maxRaw !== '' ? maxRaw : '2', 10) || 2);
  const percent = Math.max(1, parseInt(percentRaw !== undefined && percentRaw !== '' ? percentRaw : '10', 10) || 10);

  let c = Math.round((total * percent) / 100);
  if (c < min) c = min;
  if (c > max) c = max;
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
  const h = parseInt(process.env.VIEW_COOLDOWN_HOURS || '72', 10);
  return Math.max(1, isNaN(h) ? 72 : h) * 3600 * 1000;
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

  while (picked.size < need && guard < need * 40) {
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
  const deadline = started + 40000;

  while (Date.now() < deadline) {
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

  return out.filter((x) => x.q).sort(() => Math.random() - 0.5);
}

class BotService {
  async _enableSafeDataSaver(context) {
    return;
  }

  async _launchWithProfile(botName, { headless = false, forLogin = false, country = 'US' } = {}) {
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

    if (!headless && !lowMem) args.push('--start-maximized');

    const fpLowMem = lowMem || process.env.LOW_MEMORY === 'true' || process.env.VMWARE === 'true';
    const fp = buildFingerprint(botName, { lowMem: fpLowMem, browserBrand: 'Google Chrome', country });
    logFingerprint(fp);
    const fpOpts = contextOptionsFromFp(fp);

    const launchOpts = {
      headless: !!headless,
      args,
      ignoreDefaultArgs: ['--enable-automation'],
      ...fpOpts,
      viewport: fpLowMem ? { width: width || 1024, height: height || 576 } : fpOpts.viewport,
    };

    if (chromePath) launchOpts.executablePath = chromePath;
    else if (forLogin && process.env.USE_CHANNEL_CHROME !== 'false') launchOpts.channel = 'chrome';

    const context = await chromium.launchPersistentContext(userDataDir, launchOpts);
    await context.addInitScript(fingerprintInitScript(initScriptPayload(fp)));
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
        const signIn = document.querySelector('a[aria-label="Sign in"]');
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
    });
    try {
      await page.goto('about:blank').catch(() => {});
      await new Promise((resolve) => browser.on('close', resolve));

      const { browser: browser2 } = await this._launchWithProfile(botName, {
        headless: true,
        forLogin: true,
        country: lease.country,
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
    const input = page.locator('input#search, yt-searchbox input[name="search_query"]').first();
    if (!(await input.isVisible({ timeout: 4000 }).catch(() => false))) {
      await page
        .locator('button#search-icon-legacy, button[aria-label="Search"]')
        .first()
        .click({ timeout: 3000 })
        .catch(() => {});
      await sleep(500);
    }
    if (!(await input.isVisible({ timeout: 4000 }).catch(() => false))) return false;

    await humanClick(page, input, fp);
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});

    for (const ch of q) {
      await page.keyboard.type(ch, { delay: 35 + Math.random() * 80 });
      if (Math.random() < (fp?.typoChance || 0)) {
        await page.keyboard.type('x');
        await sleep(90 + Math.random() * 160);
        await page.keyboard.press('Backspace');
      }
    }

    await sleep(250 + Math.random() * 400);
    await page.keyboard.press('Enter');
    await page
      .waitForSelector('ytd-video-renderer, yt-lockup-view-model, a[href*="/watch?v="]', {
        timeout: actionTimeout(),
      })
      .catch(() => {});
    await sleep(900 + Math.random() * 900);
    return true;
  }

  async _clickTargetVideo(page, videoId, fp) {
    for (let s = 0; s < 9; s++) {
      const loc = page.locator(`a[href*="v=${videoId}"]`).first();
      if (await loc.isVisible({ timeout: 1200 }).catch(() => false)) {
        await humanClick(page, loc, fp);
        await page.waitForSelector('video, #movie_player', { timeout: actionTimeout() }).catch(() => {});
        return true;
      }
      await humanScroll(page, 400 + Math.random() * 500);
      await sleep(600 + Math.random() * 700);
    }
    return false;
  }

  async _openChannelThenVideos(page, channelName, handle, videoId, fp) {
    const selector = handle
      ? `a[href*="/${handle.replace(/^@/, '@')}"]`
      : 'a#channel-name, a.ytd-channel-name';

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
    const tab = page.locator('a[href$="/videos"], tp-yt-paper-tab:has-text("Videos")').first();
    if (await tab.isVisible({ timeout: 3000 }).catch(() => false)) {
      await humanClick(page, tab, fp);
      await sleep(1800 + Math.random() * 1200);
    }

    return this._clickTargetVideo(page, videoId, fp);
  }

  async _navigateTrusted(page, { videoId, title, channelName, handle }, fp) {
    if (!videoId) throw new Error('Missing target videoId for Search/Channel navigation');
    const variants = buildQueryVariants(title, channelName, handle);

    await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() });
    await sleep(900 + Math.random() * 900);
    await this._dismissBanners(page);
    await humanScroll(page, 200 + Math.random() * 400);

    for (const v of variants) {
      const ok = await this._typeQuery(page, v.q, fp);
      if (!ok) continue;

      if (await this._clickTargetVideo(page, videoId, fp)) {
        return `search:${v.route}`;
      }
      if (await this._openChannelThenVideos(page, channelName, handle, videoId, fp)) {
        return `channel_via_${v.route}`;
      }

      await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() }).catch(() => {});
      await sleep(700 + Math.random() * 600);
    }

    return null;
  }

  async _watchVideo(page, botName, opts = {}) {
    const watchHours = !!opts.watchHours;
    const viewOnly = !!opts.viewOnly;
    const countAsView = viewOnly || watchHours;
    const fp = opts.fp || {};
    const targetVolume = fp.volumeLevel || Number((0.25 + Math.random() * 0.75).toFixed(2));
    let targetSec = opts.targetSec || 90;

    const getPlayerCtx = () => page.frames().find((f) => f.url().includes('youtube.com/embed/')) || page;

    await page.locator('#movie_player').first().scrollIntoViewIfNeeded({ timeout: 6000 }).catch(() => {});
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
    const adResult = await watchAd(page, policy, botName);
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
    const wall = Date.now() + (targetSec + 40) * 1000;
    let step = 0;
    const pauseAt = 8 + Math.floor(Math.random() * 14);
    const seekAt = 10 + Math.floor(Math.random() * 12);
    const scrollAt = 7 + Math.floor(Math.random() * 10);
    let paused = false;

    while (maxPlayed < targetSec && Date.now() < wall) {
      step++;
      if (page.isClosed()) {
        throw new Error('Target page or context closed during playback');
      }

      if (step % 2 === 0) {
        const showing = await page
          .evaluate(() => !!document.querySelector('.ad-showing'))
          .catch(() => false);
        if (showing) {
          const midAd = await watchAd(page, policy, botName);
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
        await page.mouse
          .move(120 + Math.random() * 900, 120 + Math.random() * 400, { steps: 5 })
          .catch(() => {});
      }
      if (fp.doPause && !paused && step >= pauseAt && maxPlayed >= 15) {
        paused = true;
        await page.keyboard.press('k').catch(() => {});
        await sleep(1100 + Math.random() * 1900);
        await page.keyboard.press('k').catch(() => {});
      }
      if (fp.doSeek && step === seekAt) {
        await page.keyboard.press('ArrowRight').catch(() => {});
      }
      if (fp.doScrollComments && step === scrollAt) {
        await humanScroll(page, 300 + Math.random() * 400);
      }

      await sleep(1400 + Math.random() * 400);
    }

    console.log(`[${botName}] watched ${maxPlayed.toFixed(1)}s | adShown=${anyAdShown} (${totalAdSecs}s)`);

    if (countAsView && maxPlayed < 45) {
      throw new Error(`short watch ${maxPlayed.toFixed(1)}s`);
    }

    return { seconds: Math.round(maxPlayed), adShown: anyAdShown, adSeconds: totalAdSecs };
  }
// protonvpn use krva mate
  // async _performView(videoUrl, { profileName, videoId, title, channelName, handle }) {
  //   const result = {
  //     botName: profileName,
  //     success: false,
  //     watchedSeconds: 0,
  //     adShown: false,
  //     adSeconds: 0,
  //     error: null,
  //     route: null,
  //   };

  //   let lease = null;
  //   let context = null;

  //   try {
  //     lease = await proton.lease(profileName, videoId);
  //     process.env.YT_PROXY_IFACE = lease.iface;

  //     const launched = await this._launchWithProfile(profileName, {
  //       headless: process.env.HEADLESS === 'true',
  //       country: lease.country,
  //     });
  //     context = launched.context;
  //     const { page, fingerprint: fp, userDataDir } = launched;

  //     const warmMarker = path.join(userDataDir, '.warmed_ok.json');
  //     if (!fs.existsSync(warmMarker)) {
  //       await page
  //         .goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() })
  //         .catch(() => {});
  //       await sleep(2500 + Math.random() * 3000);
  //       await this._dismissBanners(page);
  //       await humanScroll(page, 400 + Math.random() * 500);
  //       await sleep(3000 + Math.random() * 4000);
  //       fs.writeFileSync(warmMarker, JSON.stringify({ at: Date.now() }));
  //       await persistProfile(profileName, context, { warmed: true, warmedAt: new Date() });
  //     }

  //     const route = await this._navigateTrusted(page, { videoId, title, channelName, handle }, fp);
  //     if (!route) throw new Error('not reachable via trusted route');
  //     result.route = route;

  //     await this._dismissBanners(page);
  //     await simulateHumanBehavior(page, fp);
  //     await sleep(1200 + Math.random() * 1500);

  //     const dur = await page
  //       .evaluate(() => {
  //         const v = document.querySelector('video');
  //         return v && isFinite(v.duration) ? v.duration : 0;
  //       })
  //       .catch(() => 0);

  //     const min = parseInt(process.env.VIEW_WATCH_TIME_MIN || '75', 10) || 75;
  //     const maxS = parseInt(process.env.VIEW_WATCH_TIME_MAX || '200', 10) || 200;
  //     let target = min + Math.floor(Math.random() * (maxS - min + 1));
  //     if (dur > 20 && dur < 90) {
  //       target = Math.max(35, Math.floor(dur * (0.6 + Math.random() * 0.3)));
  //     }

  //     const watched = await this._watchVideo(page, profileName, {
  //       viewOnly: true,
  //       watchHours: false,
  //       targetSec: target,
  //       fp,
  //     });
  //     result.watchedSeconds = watched.seconds;
  //     result.adShown = watched.adShown;
  //     result.adSeconds = watched.adSeconds;

  //     if (Math.random() < 0.75) {
  //       const next = page.locator('a[href*="/watch?v="]').nth(1 + Math.floor(Math.random() * 6));
  //       if (await next.isVisible({ timeout: 1500 }).catch(() => false)) {
  //         await humanClick(page, next, fp).catch(() => {});
  //         await sleep(12000 + Math.random() * 18000);
  //       }
  //     }

  //     markViewProfileWatched(profileName, videoId);
  //     result.success = true;
  //   } catch (err) {
  //     result.error = err.message || String(err);
  //     console.error(`[VIEW] ${profileName} fail: ${result.error}`);
  //   } finally {
  //     if (context) {
  //       await persistProfile(
  //         profileName,
  //         context,
  //         {
  //           lastVideoId: videoId || '',
  //           lastWatchedAt: new Date(),
  //           lastRoute: result.route || '',
  //           lastCountry: lease ? lease.country : '',
  //           lastIp: lease ? lease.ip : '',
  //         },
  //         result.success
  //       );
  //       await context.close().catch(() => {});
  //     }
  //     if (lease) proton.release(lease.slotIdx);
  //   }

  //   return result;
  // }


// proton vpn use krya vina local wifi per view perform krva mate
  async _performView(videoUrl, { profileName, videoId, title, channelName, handle }) {
    const result = {
      botName: profileName,
      success: false,
      watchedSeconds: 0,
      adShown: false,
      adSeconds: 0,
      error: null,
      route: null,
    };

    // LOCAL WIFI TESTING: Proton comment karyu
    // let lease = null;
    let lease = { iface: 'wifi', country: 'IN', ip: 'local-wifi', slotIdx: -1 };
    let context = null;

    try {
      // lease = await proton.lease(profileName, videoId);
      // process.env.YT_PROXY_IFACE = lease.iface;

      const launched = await this._launchWithProfile(profileName, {
        headless: process.env.HEADLESS === 'true',
        country: lease.country,
      });
      context = launched.context;
      const { page, fingerprint: fp, userDataDir } = launched;

      const warmMarker = path.join(userDataDir, '.warmed_ok.json');
      if (!fs.existsSync(warmMarker)) {
        await page
          .goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: navTimeout() })
          .catch(() => {});
        await sleep(2500 + Math.random() * 3000);
        await this._dismissBanners(page);
        await humanScroll(page, 400 + Math.random() * 500);
        await sleep(3000 + Math.random() * 4000);
        fs.writeFileSync(warmMarker, JSON.stringify({ at: Date.now() }));
        await persistProfile(profileName, context, { warmed: true, warmedAt: new Date() });
      }

      const route = await this._navigateTrusted(page, { videoId, title, channelName, handle }, fp);
      if (!route) throw new Error('not reachable via trusted route');
      result.route = route;

      await this._dismissBanners(page);
      await simulateHumanBehavior(page, fp);
      await sleep(1200 + Math.random() * 1500);

      const dur = await page
        .evaluate(() => {
          const v = document.querySelector('video');
          return v && isFinite(v.duration) ? v.duration : 0;
        })
        .catch(() => 0);

      const min = parseInt(process.env.VIEW_WATCH_TIME_MIN || '75', 10) || 75;
      const maxS = parseInt(process.env.VIEW_WATCH_TIME_MAX || '200', 10) || 200;
      let target = min + Math.floor(Math.random() * (maxS - min + 1));
      if (dur > 20 && dur < 90) {
        target = Math.max(35, Math.floor(dur * (0.6 + Math.random() * 0.3)));
      }

      const watched = await this._watchVideo(page, profileName, {
        viewOnly: true,
        watchHours: false,
        targetSec: target,
        fp,
      });
      result.watchedSeconds = watched.seconds;
      result.adShown = watched.adShown;
      result.adSeconds = watched.adSeconds;

      if (Math.random() < 0.75) {
        const next = page.locator('a[href*="/watch?v="]').nth(1 + Math.floor(Math.random() * 6));
        if (await next.isVisible({ timeout: 1500 }).catch(() => false)) {
          await humanClick(page, next, fp).catch(() => {});
          await sleep(12000 + Math.random() * 18000);
        }
      }

      markViewProfileWatched(profileName, videoId);
      result.success = true;
    } catch (err) {
      result.error = err.message || String(err);
      console.error(`[VIEW] ${profileName} fail: ${result.error}`);
    } finally {
      if (context) {
        await persistProfile(
          profileName,
          context,
          {
            lastVideoId: videoId || '',
            lastWatchedAt: new Date(),
            lastRoute: result.route || '',
            lastCountry: lease ? lease.country : '',
            lastIp: lease ? lease.ip : '',
          },
          result.success
        );
        await context.close().catch(() => {});
      }
      // if (lease) proton.release(lease.slotIdx);
      if (lease && lease.slotIdx >= 0) proton.release(lease.slotIdx);
    }

    return result;
  }

  async _fetchYoutubeTitle(videoUrl, videoId) {
    const id = videoId || extractYoutubeVideoId(videoUrl);
    try {
      const res = await fetch(
        `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${id}&format=json`
      );
      const d = await res.json();
      return {
        title: d.title || '',
        channel: d.author_name || '',
        handle: (d.author_url || '').split('/').pop() || '',
      };
    } catch (_) {
      return { title: '', channel: '', handle: '' };
    }
  }

  async processViews(videoUrl, opts = {}) {
    const count = Math.max(1, parseInt(opts.botCount, 10) || 1);
    const videoId = extractYoutubeVideoId(videoUrl);
    if (!videoId) throw new Error('bad videoUrl');

    const meta = await this._fetchYoutubeTitle(videoUrl, videoId);
    const profiles = await pickGuestViewProfiles(count, videoId);
    const concurrency = Math.max(1, parseInt(process.env.PROTON_SLOTS || '20', 10) || 20);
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
        // if (onProgress) await onProgress(r).catch(() => {});
        await Promise.resolve(onProgress(r)).catch(() => {});
        await sleep(1200 + Math.random() * 4000);
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(concurrency, profiles.length) }, () => worker.call(this))
    );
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

      const route = await this._navigateTrusted(
        page,
        {
          videoId,
          title: options.videoTitle,
          channelName: options.channelName,
          handle: options.handle,
        },
        fp
      );
      if (!route) throw new Error('trusted route failed');

      await simulateHumanBehavior(page, fp);
      const watched = await this._watchVideo(page, botData.botName, {
        viewOnly: !!options.viewOnly,
        watchHours,
        targetSec: 80 + Math.floor(Math.random() * 60),
        fp,
      });
      result.watchedSeconds = watched.seconds;

      if (doLike) {
        const likeResult = await this._clickLike(page);
        result.liked = !!likeResult.success && !likeResult.alreadyLiked;
        result.alreadyLiked = !!likeResult.alreadyLiked;
      }

      if (doComment && commentText) {
        await this._postComment(page, commentText);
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