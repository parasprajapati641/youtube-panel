'use strict';

const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const { chromium } = require('patchright');
const proxyChain = require('proxy-chain');
const botService = require('./bot.service');
const { normalizeCookies, hasAuthCookies } = require('../utils/cookie.util');
const proxyPool = require('../utils/proxyPool.util');

function getBotModel() {
  if (mongoose.models.Bot) return mongoose.model('Bot');
  const candidates = [
    '../../models/bot.model',
    '../../models/Bot.model',
    '../../models/bot',
    '../models/bot.model',
    '../../../models/bot.model',
  ];
  for (const rel of candidates) {
    try {
      const full = require.resolve(rel, { paths: [__dirname, process.cwd()] });
      const loaded = require(full);
      if (loaded && typeof loaded.findOneAndUpdate === 'function') return loaded;
    } catch (_) {}
  }
  const botSchema = new mongoose.Schema(
    {
      botName: { type: String, required: true, unique: true },
      email: String,
      password: String,
      cookies: Array,
      sessionExpired: { type: Boolean, default: false },
    },
    { strict: false, timestamps: true }
  );
  return mongoose.model('Bot', botSchema);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function randFrom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function generateAccountIdentity() {
  const maleFirsts = ['Aarav', 'Rohan', 'Karan', 'Vikram', 'Nikhil', 'Dev', 'Siddharth', 'Harsh', 'Pratik', 'Yash'];
  const femaleFirsts = ['Ananya', 'Priya', 'Riya', 'Neha', 'Pooja', 'Kavita', 'Sneha', 'Diya', 'Nidhi', 'Meera'];
  const lasts = ['Patel', 'Shah', 'Mehta', 'Desai', 'Sharma', 'Verma', 'Joshi', 'Rao', 'Nair', 'Thakkar'];

  const isFemale = Math.random() < 0.5;
  const f = isFemale ? randFrom(femaleFirsts) : randFrom(maleFirsts);
  const l = randFrom(lasts);
  const gender = isFemale ? 'female' : 'male';
  const genderLabel = isFemale ? 'Female' : 'Male';
  const genderSelectValue = isFemale ? '2' : '1';

  const num = Math.floor(10000 + Math.random() * 89999);
  const botName = `${f.toLowerCase()}_${l.toLowerCase()}_${num}`;
  const email = `${f.toLowerCase()}.${l.toLowerCase()}${num}@gmail.com`;
  const password = `Yt#${f}${num}@9`;
  const month = String(1 + Math.floor(Math.random() * 12));
  const day = String(1 + Math.floor(Math.random() * 28));
  const year = String(1992 + Math.floor(Math.random() * 10));

  return {
    f,
    l,
    gender,
    genderLabel,
    genderSelectValue,
    botName,
    email,
    password,
    month,
    day,
    year,
  };
}

async function fillBirthdayAndGender(page, id) {
  try {
    const months = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December',
    ];
    const mIdx = Math.max(0, Math.min(11, (parseInt(id.month, 10) || 5) - 1));
    const mName = months[mIdx];
    const targetGenderText = id.gender === 'female' ? 'Female' : 'Male';
    const targetGenderVal = id.gender === 'female' ? '2' : '1';

    async function pickDropdown(selectors, optionText, selectVal, fallbackSteps) {
      for (const selStr of selectors) {
        try {
          const loc = page.locator(selStr).first();
          if (await loc.isVisible({ timeout: 1500 }).catch(() => false)) {
            const tag = await loc.evaluate((el) => el.tagName.toLowerCase()).catch(() => '');
            if (tag === 'select') {
              await loc.selectOption(String(selectVal)).catch(() => {});
              return true;
            }
            await loc.scrollIntoViewIfNeeded().catch(() => {});
            await loc.click({ force: true }).catch(() => {});
            await sleep(500);

            const opt = page
              .locator('[role="option"], [role="menuitemradio"], li, span')
              .filter({ hasText: new RegExp(`^\\s*${optionText}\\s*$`, 'i') })
              .first();
            if (await opt.isVisible({ timeout: 1500 }).catch(() => false)) {
              await opt.click({ force: true }).catch(() => {});
              return true;
            }

            for (let k = 0; k < fallbackSteps; k++) {
              await page.keyboard.press('ArrowDown').catch(() => {});
              await sleep(110);
            }
            await page.keyboard.press('Enter').catch(() => {});
            return true;
          }
        } catch (_) {}
      }
      return false;
    }

    await pickDropdown(
      ['#month', 'select[aria-label*="Month" i]', '[aria-label*="Month" i]', '[data-field="month"] [role="combobox"]'],
      mName,
      String(mIdx + 1),
      mIdx + 1
    );

    await sleep(400);
    await page.locator('#day, input[name="day"]').first().fill(String(id.day)).catch(() => {});
    await sleep(300);
    await page.locator('#year, input[name="year"]').first().fill(String(id.year)).catch(() => {});
    await sleep(400);

    await pickDropdown(
      ['#gender', 'select[aria-label*="Gender" i]', '[aria-label*="Gender" i]', '[data-field="gender"] [role="combobox"]'],
      targetGenderText,
      targetGenderVal,
      id.gender === 'female' ? 2 : 1
    );

    await sleep(600);
    await page.locator('button:has-text("Next"), #birthdaygenderNext button').first().click().catch(() => {});
    await sleep(2500);
  } catch (err) {
    console.error(`[AUTO-ACCT] Birthday/Gender step warning (${id.email}):`, err.message);
  }
}

async function buySmsNumber() {
  const provider = (process.env.SMS_PROVIDER || '').toLowerCase();
  const key = (process.env.SMS_API_KEY || '').trim();
  const country = (process.env.SMS_COUNTRY || 'india').trim();
  if (!provider || !key) return null;

  if (provider === 'fivesim') {
    const res = await fetch(`https://5sim.net/v1/user/buy/activation/${country}/any/google`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || !data.id || !data.phone) return null;
    return { orderId: String(data.id), phone: String(data.phone) };
  }
  return null;
}

async function pollSmsOtp(orderId, timeoutMs = 75000) {
  const provider = (process.env.SMS_PROVIDER || '').toLowerCase();
  const key = (process.env.SMS_API_KEY || '').trim();
  if (provider !== 'fivesim' || !key || !orderId) return null;

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(4000);
    const res = await fetch(`https://5sim.net/v1/user/check/${orderId}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) continue;
    const data = await res.json();
    if (Array.isArray(data && data.sms) && data.sms.length > 0 && data.sms[0] && data.sms[0].code) {
      return String(data.sms[0].code);
    }
  }
  return null;
}

async function cancelSmsNumber(orderId) {
  const provider = (process.env.SMS_PROVIDER || '').toLowerCase();
  const key = (process.env.SMS_API_KEY || '').trim();
  if (provider !== 'fivesim' || !key || !orderId) return;
  await fetch(`https://5sim.net/v1/user/cancel/${orderId}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  }).catch(() => {});
}

class AutonomousSmmService {
  async _pickOxylabsOrPoolProxy(attemptIdx = 0) {
    const oxyHost = (process.env.OXYLABS_HOST || '').trim();
    const oxyPort = (process.env.OXYLABS_PORT || '').trim();
    const oxyUser = (process.env.OXYLABS_USER || '').trim();
    const oxyPass = (process.env.OXYLABS_PASS || '').trim();
    const oxyCountry = (process.env.OXYLABS_COUNTRY || 'in').trim();

    if (oxyHost && oxyPort && oxyUser && oxyPass) {
      const sess = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6) + 'a' + attemptIdx;
      const userWithSess = oxyUser.includes('-sessid-')
        ? oxyUser
        : `${oxyUser}-sessid-${sess}-sesstime-10${oxyCountry ? `-country-${oxyCountry}` : ''}`;
      return {
        server: `http://${oxyHost}:${oxyPort}`,
        username: userWithSess,
        password: oxyPass,
        label: `oxylabs:${sess}`,
      };
    }

    if (process.env.USE_THIRD_PARTY_PROXY === 'true') {
      if (proxyPool.proxies.length === 0) {
        await proxyPool.scrapeAndHarvest(300, 100).catch(() => {});
      }
      if (proxyPool.proxies.length > 0) {
        const p = proxyPool.proxies[attemptIdx % proxyPool.proxies.length];
        return {
          server: p.server,
          username: p.username || '',
          password: p.password || '',
          label: p.username || p.server,
        };
      }
    }
    return null;
  }

  async createSingleAccountAndSaveCookies(attemptIdx = 1) {
    const Bot = getBotModel();
    const id = generateAccountIdentity();
    const profilesRoot = path.join(process.cwd(), 'profiles', 'auto_accounts');
    if (!fs.existsSync(profilesRoot)) fs.mkdirSync(profilesRoot, { recursive: true });
    const userDataDir = path.join(profilesRoot, id.botName);

    const proxyCfg = await this._pickOxylabsOrPoolProxy(attemptIdx);
    let anonymizedUrl = null;
    let context = null;
    let smsOrder = null;

    try {
      const viewports = [
        { width: 1366, height: 768 },
        { width: 1440, height: 900 },
        { width: 1536, height: 864 },
      ];
      const vp = viewports[attemptIdx % viewports.length];

      const launchOpts = {
        headless: process.env.HEADLESS === 'true',
        channel: 'chrome',
        ignoreDefaultArgs: ['--enable-automation'],
        viewport: vp,
        args: ['--no-first-run', '--no-default-browser-check'],
      };

      if (proxyCfg) {
        const u = new URL(proxyCfg.server);
        if (proxyCfg.username) u.username = encodeURIComponent(proxyCfg.username);
        if (proxyCfg.password) u.password = encodeURIComponent(proxyCfg.password);
        anonymizedUrl = await proxyChain.anonymizeProxy(u.toString());
        launchOpts.proxy = { server: anonymizedUrl };
      }

      console.log(`[AUTO-ACCT] Attempt ${attemptIdx} -> ${id.email} | Proxy: ${proxyCfg ? proxyCfg.label : 'direct'}`);
      context = await chromium.launchPersistentContext(userDataDir, launchOpts);
      const ytPage = context.pages()[0] || (await context.newPage());

      await ytPage.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(2500 + Math.floor(Math.random() * 2000));

      if (attemptIdx % 2 === 0) {
        await ytPage.evaluate(() => window.scrollBy({ top: 350, behavior: 'smooth' })).catch(() => {});
        await sleep(1200);
      }

      const signupUrl =
        'https://accounts.google.com/signup/v2/webcreateaccount?flowName=GlifWebSignIn&flowEntry=SignUp';
      const signupPage = await context.newPage();
      await signupPage.goto(signupUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await sleep(2500);

      const firstBox = signupPage.locator('input[name="firstName"]').first();
      if (await firstBox.isVisible({ timeout: 7000 }).catch(() => false)) {
        await firstBox.type(id.f, { delay: 40 + (attemptIdx % 3) * 10 });
        const lastBox = signupPage.locator('input[name="lastName"]').first();
        if (await lastBox.isVisible({ timeout: 2000 }).catch(() => false)) {
          await lastBox.type(id.l, { delay: 40 + ((attemptIdx + 1) % 3) * 10 });
        }
        await signupPage.locator('button:has-text("Next"), #collectNameNext button').first().click().catch(() => {});
        await sleep(2500);
      }

      await fillBirthdayAndGender(signupPage, id);

      const customRadio = signupPage.locator('div[role="radio"]:has-text("Create your own Gmail address")').first();
      if (await customRadio.isVisible({ timeout: 2500 }).catch(() => false)) {
        await customRadio.click().catch(() => {});
        await sleep(1000);
      }
      const userBox = signupPage.locator('input[name="Username"], input[aria-label*="username" i]').first();
      if (await userBox.isVisible({ timeout: 3500 }).catch(() => false)) {
        await userBox.type(id.botName.replace(/_/g, ''), { delay: 40 });
        await signupPage.locator('button:has-text("Next")').first().click().catch(() => {});
        await sleep(2500);
      }

      const passBox = signupPage.locator('input[name="Passwd"], input[type="password"]').first();
      if (await passBox.isVisible({ timeout: 4500 }).catch(() => false)) {
        await passBox.type(id.password, { delay: 40 });
        const confirmBox = signupPage.locator('input[name="PasswdAgain"]').first();
        if (await confirmBox.isVisible({ timeout: 1500 }).catch(() => false)) {
          await confirmBox.type(id.password, { delay: 40 });
        }
        await signupPage.locator('button:has-text("Next")').first().click().catch(() => {});
        await sleep(3000);
      }

      const skipBtn = signupPage.locator('button:has-text("Skip"), span:has-text("Skip")').first();
      if (await skipBtn.isVisible({ timeout: 3500 }).catch(() => false)) {
        console.log(`[AUTO-ACCT] ${id.email} -> Skip button clicked`);
        await skipBtn.click().catch(() => {});
        await sleep(2500);
      } else {
        const phoneInput = signupPage.locator('input[type="tel"], input[id="phoneNumberId"]').first();
        if (await phoneInput.isVisible({ timeout: 3000 }).catch(() => false)) {
          smsOrder = await buySmsNumber();
          if (!smsOrder) {
            console.log(`[AUTO-ACCT] ${id.email} -> Phone required, no SMS API key set`);
            return null;
          }
          console.log(`[AUTO-ACCT] ${id.email} -> SMS number ${smsOrder.phone}`);
          await phoneInput.fill(smsOrder.phone);
          await signupPage.locator('button:has-text("Next")').first().click().catch(() => {});
          await sleep(3000);

          const code = await pollSmsOtp(smsOrder.orderId);
          if (!code) {
            await cancelSmsNumber(smsOrder.orderId);
            return null;
          }
          const codeInput = signupPage.locator('input[name="code"], input[id="idvPinId"], input[type="tel"]').first();
          await codeInput.fill(code);
          await signupPage.locator('button:has-text("Next")').first().click().catch(() => {});
          await sleep(3000);
        }
      }

      const agreeBtn = signupPage.locator('button:has-text("I agree"), #termsofserviceNext button').first();
      if (await agreeBtn.isVisible({ timeout: 4000 }).catch(() => false)) {
        await agreeBtn.click().catch(() => {});
        await sleep(3000);
      }

      await signupPage.goto('https://www.youtube.com/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(2500);

      const cookies = normalizeCookies(await context.cookies());
      if (!hasAuthCookies(cookies)) {
        console.log(`[AUTO-ACCT] ${id.email} -> No auth cookies captured`);
        return null;
      }

      const saved = await Bot.findOneAndUpdate(
        { botName: id.botName },
        {
          $set: {
            botName: id.botName,
            email: id.email,
            password: id.password,
            cookies,
            sessionExpired: false,
            updatedAt: new Date(),
          },
          $setOnInsert: { createdAt: new Date() },
        },
        { upsert: true, new: true }
      );

      console.log(`[AUTO-ACCT] Saved ${id.email} with ${cookies.length} cookies to MongoDB`);
      return saved;
    } catch (err) {
      console.error(`[AUTO-ACCT] Error on attempt ${attemptIdx}:`, err.message);
      if (smsOrder && smsOrder.orderId) await cancelSmsNumber(smsOrder.orderId);
      return null;
    } finally {
      if (context) await context.close().catch(() => {});
      if (anonymizedUrl) await proxyChain.closeAnonymizedProxy(anonymizedUrl, true).catch(() => {});
    }
  }

  async harvestAccounts(targetCount = 20) {
    const target = Math.max(1, parseInt(targetCount, 10) || 20);
    const maxAttempts = target * 4;
    let created = 0;
    let attempts = 0;

    while (created < target && attempts < maxAttempts) {
      attempts++;
      const acc = await this.createSingleAccountAndSaveCookies(attempts);
      if (acc) created++;
      await sleep(1500);
    }

    return { created, attempts, target };
  }

  async runOrder(order = {}) {
    const type = String(order.type || 'views').toLowerCase();
    const url = order.url || order.videoUrl;
    const count = Math.max(1, parseInt(order.count || order.botCount || 1, 10) || 1);

    if (!url) throw new Error('Order url is required');

    if (type === 'accounts' || type === 'harvest') {
      return this.harvestAccounts(count);
    }
    if (type === 'views') {
      return botService.processViews(url, { botCount: count, videoTitle: order.videoTitle, noBuffer: order.noBuffer });
    }
    if (type === 'likes') {
      return botService.processMultipleLikes(url, count);
    }
    if (type === 'comments') {
      return botService.processActions(url, { botCount: count, doLike: false, doComment: true, comments: order.comments });
    }
    if (type === 'subscribe' || type === 'subscribers') {
      return botService.processSubscribe(url, { botCount: count });
    }

    throw new Error(`Unsupported order type: ${type}`);
  }
}

module.exports = new AutonomousSmmService();