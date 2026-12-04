'use strict';

require('dotenv').config();
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const proxyChain = require('proxy-chain');
const proxyPool = require('./bot/utils/proxyPool.util');
const { vmwareArgs } = require('./bot/utils/browser.util');
const {
  buildFingerprint,
  contextOptionsFromFp,
  fingerprintInitScript,
  clientHintHeaders,
  initScriptPayload,
} = require('./bot/utils/fingerprint.util');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PROFILES_ROOT = path.join(process.cwd(), 'profiles');
if (!fs.existsSync(PROFILES_ROOT)) fs.mkdirSync(PROFILES_ROOT, { recursive: true });

const START_INDEX = parseInt(process.argv[2] || '1', 10);
const END_INDEX = parseInt(process.argv[3] || '15', 10);
const CONCURRENCY = 2;

function buildAuthProxyUrl(proxyObj, sessionSalt) {
  const u = new URL(proxyObj.server);
  let user = proxyObj.username;
  if (sessionSalt && user.startsWith('customer-') && !user.includes('-sessid-')) {
    const cleanSess = String(sessionSalt).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
    if (cleanSess) user = `${user}-sessid-${cleanSess}`;
  }
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(proxyObj.password || '');
  return u.toString();
}

async function warmSingleProfile(idx) {
  const profileName = `view_bot_${String(idx).padStart(4, '0')}`;
  const userDataDir = path.join(PROFILES_ROOT, profileName);
  const markerFile = path.join(userDataDir, '.warmed_ok.json');

  if (fs.existsSync(markerFile)) {
    console.log(`[WARMUP] ${profileName} already warmed, skipping.`);
    return true;
  }

  if (!fs.existsSync(userDataDir)) fs.mkdirSync(userDataDir, { recursive: true });

  const proxyObj = proxyPool.proxies[idx % proxyPool.proxies.length];
  if (!proxyObj) throw new Error('IP-LEAK-GUARD: No proxy found in bot/working_proxies.json!');

  const rawProxyUrl = buildAuthProxyUrl(proxyObj, `warm_${idx}_${Date.now()}`);
  const localTunnel = await proxyChain.anonymizeProxy(rawProxyUrl);

  const { args: baseArgs, lowMem } = vmwareArgs();
  const stripFlags = new Set(['--headless', '--headless=new', '--mute-audio', '--single-process', '--no-zygote']);
  const args = baseArgs
    .filter((a) => !stripFlags.has(a) && !String(a).startsWith('--headless'))
    .concat([
      '--disable-blink-features=AutomationControlled',
      '--autoplay-policy=no-user-gesture-required',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--disable-features=WebRtcHideLocalIpsWithMdns',
      '--no-first-run',
      '--no-default-browser-check',
    ]);

  const fp = buildFingerprint(profileName, { lowMem, browserBrand: 'Google Chrome', proxyGeo: proxyObj });
  fp.timezoneId = proxyObj.timezoneId || 'Asia/Kolkata';
  fp.locale = proxyObj.locale || 'en-IN';
  const fpOpts = contextOptionsFromFp(fp);

  let context;
  try {
    console.log(`[WARMUP] Starting ${profileName} via ${proxyObj.username}...`);
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      channel: 'chrome',
      args,
      ignoreDefaultArgs: ['--enable-automation', '--mute-audio'],
      ...fpOpts,
      proxy: { server: localTunnel },
    });

    await context.addInitScript(fingerprintInitScript(fp), initScriptPayload(fp));
    await context.setExtraHTTPHeaders(clientHintHeaders(fp)).catch(() => {});

    await context.route('**/*', (route) => {
      const req = route.request();
      if (req.resourceType() === 'font' || req.url().includes('i.ytimg.com/sb/')) {
        return route.abort().catch(() => {});
      }
      return route.continue().catch(() => {});
    });

    const page = context.pages()[0] || (await context.newPage());

    await page.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await sleep(3500);
    await page.evaluate(() => window.scrollBy({ top: 600, behavior: 'smooth' })).catch(() => {});
    await sleep(2500);

    const videoLinks = page.locator('a#video-title-link, ytd-rich-item-renderer a[href*="/watch?v="]');
    const count = await videoLinks.count();
    if (count > 0) {
      const pick = Math.min(count - 1, Math.floor(Math.random() * Math.min(6, count)));
      await videoLinks.nth(pick).click({ timeout: 5000 }).catch(() => {});
      await sleep(22000 + Math.floor(Math.random() * 7000));
    } else {
      await page.goto('https://www.youtube.com/shorts', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(20000);
    }

    const cookies = await context.cookies('https://www.youtube.com');
    const hasVisitorCookie = cookies.some((c) => c.name === 'VISITOR_INFO1_LIVE' || c.name === 'YSC');

    fs.writeFileSync(
      markerFile,
      JSON.stringify({ warmedAt: new Date().toISOString(), cookies: cookies.length, hasVisitorCookie }, null, 2)
    );
    console.log(`[WARMUP] ✅ ${profileName} warmed! Cookies=${cookies.length}, Trusted=${hasVisitorCookie}`);
    return true;
  } catch (err) {
    console.error(`[WARMUP] ❌ ${profileName} failed:`, err.message);
    return false;
  } finally {
    if (context) await context.close().catch(() => {});
    await proxyChain.closeAnonymizedProxy(localTunnel, true).catch(() => {});
  }
}

(async () => {
  console.log(`=== Warming profiles ${START_INDEX} to ${END_INDEX} ===`);
  const indices = [];
  for (let i = START_INDEX; i <= END_INDEX; i++) indices.push(i);

  let cursor = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (cursor < indices.length) {
        const idx = indices[cursor++];
        await warmSingleProfile(idx);
        await sleep(2000);
      }
    })
  );
  console.log('=== Warmup Batch Completed ===');
  process.exit(0);
})();