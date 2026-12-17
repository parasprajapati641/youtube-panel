'use strict';

const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { findChromePath } = require('./browser.util');

let _cachedChromeMajor = null;
let _cachedChromeMajorAt = 0;

function detectChromeMajor() {
  if (_cachedChromeMajor && Date.now() - _cachedChromeMajorAt < 24 * 3600 * 1000) {
    return _cachedChromeMajor;
  }
  let major = parseInt(process.env.CHROME_MAJOR_FALLBACK || '144', 10) || 144;
  try {
    const bin = findChromePath() || 'google-chrome';
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    const m = String(out || '').match(/(\d+)\.\d+\.\d+/);
    if (m) major = parseInt(m[1], 10) || major;
  } catch (_) {}
  _cachedChromeMajor = major;
  _cachedChromeMajorAt = Date.now();
  return major;
}

function hashSeed(str) {
  return crypto.createHash('sha256').update(String(str || 'default')).digest();
}

function intFrom(seed, offset, min, max) {
  const n = seed[offset % seed.length];
  return min + (n % (max - min + 1));
}

function pick(seed, arr) {
  return arr[seed[0] % arr.length];
}

/* ---------------------------------------------------------------- *
 * GEO → locale / timezone / languages (World + US/UK/CA/IN)
 * ---------------------------------------------------------------- */
const GEO_MAP = {
  US: { locale: 'en-US', timezoneId: 'America/New_York', languages: ['en-US', 'en'] },
  US_W: { locale: 'en-US', timezoneId: 'America/Los_Angeles', languages: ['en-US', 'en'] },
  UK: { locale: 'en-GB', timezoneId: 'Europe/London', languages: ['en-GB', 'en'] },
  GB: { locale: 'en-GB', timezoneId: 'Europe/London', languages: ['en-GB', 'en'] },
  CA: { locale: 'en-CA', timezoneId: 'America/Toronto', languages: ['en-CA', 'en', 'fr-CA'] },
  IN: { locale: 'en-IN', timezoneId: 'Asia/Kolkata', languages: ['en-IN', 'en', 'hi'] },
  AU: { locale: 'en-AU', timezoneId: 'Australia/Sydney', languages: ['en-AU', 'en'] },
  NZ: { locale: 'en-NZ', timezoneId: 'Pacific/Auckland', languages: ['en-NZ', 'en'] },
  IE: { locale: 'en-IE', timezoneId: 'Europe/Dublin', languages: ['en-IE', 'en'] },
  SG: { locale: 'en-SG', timezoneId: 'Asia/Singapore', languages: ['en-SG', 'en'] },
  DE: { locale: 'de-DE', timezoneId: 'Europe/Berlin', languages: ['de-DE', 'de', 'en'] },
  FR: { locale: 'fr-FR', timezoneId: 'Europe/Paris', languages: ['fr-FR', 'fr', 'en'] },
  NL: { locale: 'nl-NL', timezoneId: 'Europe/Amsterdam', languages: ['nl-NL', 'nl', 'en'] },
  SE: { locale: 'sv-SE', timezoneId: 'Europe/Stockholm', languages: ['sv-SE', 'sv', 'en'] },
  NO: { locale: 'nb-NO', timezoneId: 'Europe/Oslo', languages: ['nb-NO', 'nb', 'en'] },
  DK: { locale: 'da-DK', timezoneId: 'Europe/Copenhagen', languages: ['da-DK', 'da', 'en'] },
  FI: { locale: 'fi-FI', timezoneId: 'Europe/Helsinki', languages: ['fi-FI', 'fi', 'en'] },
  CH: { locale: 'de-CH', timezoneId: 'Europe/Zurich', languages: ['de-CH', 'de', 'en'] },
  AT: { locale: 'de-AT', timezoneId: 'Europe/Vienna', languages: ['de-AT', 'de', 'en'] },
  BE: { locale: 'nl-BE', timezoneId: 'Europe/Brussels', languages: ['nl-BE', 'nl', 'en'] },
  AE: { locale: 'en-AE', timezoneId: 'Asia/Dubai', languages: ['en-AE', 'en', 'ar'] },
  JP: { locale: 'ja-JP', timezoneId: 'Asia/Tokyo', languages: ['ja-JP', 'ja', 'en'] },
  KR: { locale: 'ko-KR', timezoneId: 'Asia/Seoul', languages: ['ko-KR', 'ko', 'en'] },
  BR: { locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', languages: ['pt-BR', 'pt', 'en'] },
  MX: { locale: 'es-MX', timezoneId: 'America/Mexico_City', languages: ['es-MX', 'es', 'en'] },
  ID: { locale: 'id-ID', timezoneId: 'Asia/Jakarta', languages: ['id-ID', 'id', 'en'] },
  MY: { locale: 'ms-MY', timezoneId: 'Asia/Kuala_Lumpur', languages: ['ms-MY', 'ms', 'en'] },
  PH: { locale: 'en-PH', timezoneId: 'Asia/Manila', languages: ['en-PH', 'en'] },
  TH: { locale: 'th-TH', timezoneId: 'Asia/Bangkok', languages: ['th-TH', 'th', 'en'] },
  VN: { locale: 'vi-VN', timezoneId: 'Asia/Ho_Chi_Minh', languages: ['vi-VN', 'vi', 'en'] },
  TW: { locale: 'zh-TW', timezoneId: 'Asia/Taipei', languages: ['zh-TW', 'zh', 'en'] },
  HK: { locale: 'zh-HK', timezoneId: 'Asia/Hong_Kong', languages: ['zh-HK', 'zh', 'en'] },
  TR: { locale: 'tr-TR', timezoneId: 'Europe/Istanbul', languages: ['tr-TR', 'tr', 'en'] },
  ZA: { locale: 'en-ZA', timezoneId: 'Africa/Johannesburg', languages: ['en-ZA', 'en'] },
  SA: { locale: 'ar-SA', timezoneId: 'Asia/Riyadh', languages: ['ar-SA', 'ar', 'en'] },
  PL: { locale: 'pl-PL', timezoneId: 'Europe/Warsaw', languages: ['pl-PL', 'pl', 'en'] },
  ES: { locale: 'es-ES', timezoneId: 'Europe/Madrid', languages: ['es-ES', 'es', 'en'] },
  IT: { locale: 'it-IT', timezoneId: 'Europe/Rome', languages: ['it-IT', 'it', 'en'] },
};

function resolveGeo(opts, seed) {
  const country = (opts.proxyGeo && opts.proxyGeo.country) || opts.country || process.env.FP_COUNTRY;
  if (country) {
    const key = String(country).toUpperCase();
    if (GEO_MAP[key]) return GEO_MAP[key];
    if (key === 'US') return GEO_MAP.US;
  }
  const weighted = ['US', 'US', 'US_W', 'UK', 'GB', 'CA', 'CA', 'IN', 'IN', 'AU', 'DE', 'FR', 'SG', 'AE', 'JP', 'BR'];
  return GEO_MAP[weighted[seed[12] % weighted.length]] || GEO_MAP.US;
}

/* ---------------------------------------------------------------- *
 * Mobile devices (iOS + Android)
 * ---------------------------------------------------------------- */
const MOBILE_DEVICES = {
  ios: [
    { name: 'iPhone 14 Pro',     uaVer: '17_5', w: 393, h: 852, dpr: 3 },
    { name: 'iPhone 14 Pro Max', uaVer: '17_4', w: 430, h: 932, dpr: 3 },
    { name: 'iPhone 13',         uaVer: '16_6', w: 390, h: 844, dpr: 3 },
    { name: 'iPhone 15 Pro',     uaVer: '18_1', w: 393, h: 852, dpr: 3 },
    { name: 'iPhone 16 Pro',     uaVer: '18_3', w: 402, h: 874, dpr: 3 },
    { name: 'iPhone 12',         uaVer: '15_7', w: 390, h: 844, dpr: 3 },
    { name: 'iPhone 13 Pro',     uaVer: '16_5', w: 390, h: 844, dpr: 3 },
    { name: 'iPhone 11',         uaVer: '14_8', w: 414, h: 896, dpr: 2 },
    { name: 'iPhone 12 Pro Max', uaVer: '15_4', w: 428, h: 926, dpr: 3 },
  ],
  android: [
    { name: 'Samsung Galaxy S24 Ultra', uaVer: '14', w: 412, h: 915, dpr: 3.5 },
    { name: 'Samsung Galaxy S24',       uaVer: '14', w: 360, h: 780, dpr: 3 },
    { name: 'Samsung Galaxy S23',       uaVer: '13', w: 360, h: 780, dpr: 3 },
    { name: 'Google Pixel 8 Pro',       uaVer: '14', w: 412, h: 915, dpr: 2.625 },
    { name: 'Google Pixel 8',           uaVer: '14', w: 412, h: 915, dpr: 2.625 },
    { name: 'Google Pixel 7',           uaVer: '13', w: 412, h: 915, dpr: 2.625 },
    { name: 'OnePlus 12',               uaVer: '14', w: 412, h: 915, dpr: 3 },
    { name: 'Xiaomi 14',                uaVer: '14', w: 393, h: 873, dpr: 3 },
  ],
};

/* ---------------------------------------------------------------- *
 * Desktop screens / GPU pools
 * ---------------------------------------------------------------- */
const REAL_DESKTOP_SCREENS = [
  { screenW: 1920, screenH: 1080, viewW: 1920, viewH: 969, taskbar: 40 },
  { screenW: 1920, screenH: 1080, viewW: 1903, viewH: 969, taskbar: 40 },
  { screenW: 1366, screenH: 768,  viewW: 1366, viewH: 657, taskbar: 40 },
  { screenW: 1536, screenH: 864,  viewW: 1536, viewH: 754, taskbar: 40 },
  { screenW: 1440, screenH: 900,  viewW: 1440, viewH: 789, taskbar: 25 },
  { screenW: 1680, screenH: 1050, viewW: 1680, viewH: 939, taskbar: 25 },
  { screenW: 2560, screenH: 1440, viewW: 2560, viewH: 1329, taskbar: 40 },
  { screenW: 1600, screenH: 900,  viewW: 1600, viewH: 789, taskbar: 40 },
];

const WEBGL_BY_OS = {
  win: [
    { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 (0x00002184) Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (Intel)',  renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E9B) Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (Intel)',  renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x00009A49) Direct3D11 vs_5_0 ps_5_0, D3D11)' },
    { vendor: 'Google Inc. (AMD)',    renderer: 'ANGLE (AMD, AMD Radeon RX 6600 (0x000073FF) Direct3D11 vs_5_0 ps_5_0, D3D11)' },
  ],
  mac: [
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)' },
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)' },
    { vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)' },
  ],
  ios: [
    { vendor: 'Apple Inc.', renderer: 'Apple GPU' },
    { vendor: 'Apple Inc.', renderer: 'Apple A16 GPU' },
    { vendor: 'Apple Inc.', renderer: 'Apple A17 Pro GPU' },
  ],
  android: [
    { vendor: 'Google Inc. (Qualcomm)', renderer: 'ANGLE (Qualcomm, Adreno (TM) 750, OpenGL ES 3.2)' },
    { vendor: 'Google Inc. (Qualcomm)', renderer: 'ANGLE (Qualcomm, Adreno (TM) 740, OpenGL ES 3.2)' },
    { vendor: 'Google Inc. (ARM)',      renderer: 'ANGLE (ARM, Mali-G715, OpenGL ES 3.2)' },
    { vendor: 'Google Inc. (ARM)',      renderer: 'ANGLE (ARM, Mali-G710, OpenGL ES 3.2)' },
  ],
};

const LOCALES = [
  { locale: 'en-US', timezoneId: 'America/New_York', languages: ['en-US', 'en'] },
  { locale: 'en-GB', timezoneId: 'Europe/London', languages: ['en-GB', 'en'] },
  { locale: 'en-IN', timezoneId: 'Asia/Kolkata', languages: ['en-IN', 'en', 'hi'] },
  { locale: 'en-US', timezoneId: 'America/Los_Angeles', languages: ['en-US', 'en'] },
  { locale: 'en-CA', timezoneId: 'America/Toronto', languages: ['en-CA', 'en'] },
];

const PLATFORMS = {
  win: { platform: 'Win32', oscpu: 'Windows NT 10.0; Win64; x64', uaPlatform: '"Windows"' },
  mac: { platform: 'MacIntel', oscpu: 'Intel Mac OS X 10_15_7', uaPlatform: '"macOS"' },
  ios: { platform: 'iPhone', oscpu: 'iPhone', uaPlatform: '"iOS"' },
  android: { platform: 'Linux armv8l', oscpu: 'Linux armv8l', uaPlatform: '"Android"' },
};

function buildDesktopUA(seed, platKey, major) {
  const osPart = platKey === 'mac' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'Windows NT 10.0; Win64; x64';
  return `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function buildMobileUA(dev, seed, major) {
  if (dev.name.startsWith('iPhone')) {
    return `Mozilla/5.0 (${dev.name}; CPU iPhone OS ${dev.uaVer} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1`;
  }
  return `Mozilla/5.0 (Linux; Android ${dev.uaVer}; ${dev.name}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`;
}

function computeFpHash(fp) {
  return crypto
    .createHash('sha256')
    .update(
      [
        fp.botName,
        fp.userAgent,
        fp.viewport.width,
        fp.viewport.height,
        fp.deviceScaleFactor,
        fp.locale,
        fp.timezoneId,
        fp.platform,
        fp.hardwareConcurrency,
        fp.deviceMemory,
        fp.webgl.vendor,
        fp.webgl.renderer,
        fp.canvasNoise.r,
        fp.canvasNoise.g,
        fp.canvasNoise.b,
        fp.audioNoise,
      ].join('|')
    )
    .digest('hex');
}

function buildFingerprint(botName, opts = {}) {
  const seedStr = `${botName || 'bot'}`;
  const seed = hashSeed(seedStr);
  const detectedMajor = detectChromeMajor();

  const allowMobile = opts.allowMobile === true || process.env.FP_ALLOW_MOBILE === 'true';
  const isMobile = allowMobile && (seed[0] % 10) < 3;
  const mobilePlatform = isMobile ? 'android' : null;

  let browserBrand, engine, channel, chBrand, userAgent;
  let viewport, deviceScaleFactor, platform, uaPlatform, maxTouchPoints, isMobileFlag, hasTouch;
  let screen, outerWidth, outerHeight;
  let hardwareConcurrency, deviceMemory;
  let webgl;

  if (isMobile) {
    const devPool = MOBILE_DEVICES.android;
    const dev = devPool[seed[2] % devPool.length];

    browserBrand = 'Google Chrome';
    engine = 'chromium';
    channel = 'chrome';
    chBrand = 'Google Chrome';

    userAgent = buildMobileUA(dev, seed, detectedMajor);
    viewport = { width: dev.w, height: dev.h };
    deviceScaleFactor = dev.dpr;
    platform = PLATFORMS.android.platform;
    uaPlatform = PLATFORMS.android.uaPlatform;
    maxTouchPoints = 5;
    isMobileFlag = true;
    hasTouch = true;

    screen = {
      width: dev.w,
      height: dev.h,
      availWidth: dev.w,
      availHeight: dev.h,
      colorDepth: 24,
      pixelDepth: 24,
    };
    outerWidth = dev.w;
    outerHeight = dev.h;

    const wg = WEBGL_BY_OS.android;
    webgl = wg[seed[3] % wg.length];
    hardwareConcurrency = [4, 6, 8][seed[4] % 3];
    deviceMemory = [4, 6, 8][seed[5] % 3];
  } else {
    const platKey = seed[0] % 5 === 0 ? 'mac' : 'win';
    browserBrand = 'Google Chrome';
    engine = 'chromium';
    channel = 'chrome';
    chBrand = 'Google Chrome';

    const screenPool =
      platKey === 'mac'
        ? REAL_DESKTOP_SCREENS.filter((s) => s.taskbar === 25)
        : REAL_DESKTOP_SCREENS.filter((s) => s.taskbar === 40);
    const chosenScreen = screenPool[seed[1] % screenPool.length];

    viewport = { width: chosenScreen.viewW, height: chosenScreen.viewH };
    if (opts.lowMem || process.env.LOW_MEMORY === 'true') {
      viewport = { width: 1280, height: 720 };
    }

    deviceScaleFactor = platKey === 'mac' ? 2 : 1;
    platform = PLATFORMS[platKey].platform;
    uaPlatform = PLATFORMS[platKey].uaPlatform;
    maxTouchPoints = 0;
    isMobileFlag = false;
    hasTouch = false;

    screen = {
      width: chosenScreen.screenW,
      height: chosenScreen.screenH,
      availWidth: chosenScreen.screenW,
      availHeight: chosenScreen.screenH - chosenScreen.taskbar,
      colorDepth: 24,
      pixelDepth: 24,
    };
    outerWidth = chosenScreen.screenW;
    outerHeight = chosenScreen.screenH - chosenScreen.taskbar;

    const wg = WEBGL_BY_OS[platKey];
    webgl = wg[seed[3] % wg.length];
    hardwareConcurrency = [4, 6, 8, 12, 16][seed[4] % 5];
    deviceMemory = [4, 8, 8, 16][seed[5] % 4];

    userAgent = buildDesktopUA(seed, platKey, detectedMajor);
  }

  const geo = resolveGeo(opts, seed);
  const timezoneId = (opts.proxyGeo && opts.proxyGeo.timezoneId) || geo.timezoneId;
  const locale = (opts.proxyGeo && opts.proxyGeo.locale) || geo.locale;
  const languages = geo.languages;

  const canvasNoise = {
    r: (seed[7] % 3) - 1,
    g: (seed[8] % 3) - 1,
    b: (seed[9] % 3) - 1,
  };
  const audioNoise = ((seed[10] % 50) + 1) * 0.0000001;
  const rectNoise = (seed[11] % 3) * 0.05;

  const chromeMajor = String(detectedMajor);
  const volumeLevel = Number((0.25 + (seed[28] % 75) / 100).toFixed(2));
  const playbackRate = [1, 1, 1, 1.25, 1.5][seed[30] % 5];
  const persona = ['watcher', 'skipper', 'scroller', 'searcher'][seed[29] % 4];

  const behaviour = {
    watchSeconds: isMobile ? 35 + (seed[13] % 110) : 50 + (seed[13] % 160),
    scrollDepth: 300 + (seed[14] % 900),
    scrollSteps: 2 + (seed[15] % 4),
    mouseSteps: 12 + (seed[16] % 20),
    mousePauseMs: 250 + (seed[17] % 600),
    likeProb: (seed[18] % 100) / 100,
    skipProb: (seed[19] % 100) / 100,
    adWaitSeconds: 5 + (seed[20] % 25),
    doPause: (seed[30] % 100) < 45,
    doSeek: (seed[31] % 100) < 28,
    doScrollComments: (seed[31] % 100) < 60,
    typoChance: (seed[11] % 9) / 100,
  };

  const fp = {
    botName: botName || 'bot',
    seed: seedStr,
    persona,
    browserBrand,
    engine,
    channel,
    chBrand,
    userAgent,
    viewport,
    deviceScaleFactor,
    isMobile: isMobileFlag,
    hasTouch,
    maxTouchPoints,
    locale,
    timezoneId,
    languages,
    geolocation:
      opts.proxyGeo && opts.proxyGeo.lat
        ? { latitude: opts.proxyGeo.lat, longitude: opts.proxyGeo.lon }
        : null,
    platform,
    uaPlatform,
    hardwareConcurrency,
    deviceMemory,
    colorDepth: 24,
    webgl,
    colorScheme: seed[6] % 2 === 0 ? 'light' : 'dark',
    canvasNoise,
    audioNoise,
    rectNoise,
    chromeMajor,
    volumeLevel,
    playbackRate,
    behaviour,
    screen,
    outerWidth,
    outerHeight,
    battery: {
      level: 0.4 + (seed[21] % 60) / 100,
      charging: seed[22] % 2 === 0,
      chargingTime: (seed[23] % 4) * 900,
      dischargingTime: 5000 + (seed[24] % 9000),
    },
    connection: {
      effectiveType: ['3g', '4g', '4g'][seed[25] % 3],
      downlink: 2 + (seed[26] % 40) / 2,
      rtt: 40 + (seed[27] % 120),
    },
  };

  fp.fpHash = computeFpHash(fp);
  return fp;
}

function contextOptionsFromFp(fp) {
  const opts = {
    userAgent: fp.userAgent,
    viewport: fp.viewport,
    screen: fp.screen,
    locale: fp.locale,
    timezoneId: fp.timezoneId,
    colorScheme: fp.colorScheme,
    deviceScaleFactor: fp.deviceScaleFactor || 1,
    isMobile: fp.isMobile,
    hasTouch: fp.hasTouch,
  };
  if (fp.geolocation) {
    opts.geolocation = fp.geolocation;
    opts.permissions = ['geolocation'];
  }
  return opts;
}

function clientHintHeaders(fp) {
  if (fp.engine === 'firefox' || fp.engine === 'webkit') {
    return { 'Accept-Language': `${fp.languages.join(',')};q=0.9` };
  }
  const major = fp.chromeMajor || String(detectChromeMajor());
  const brand = fp.chBrand || fp.browserBrand || 'Google Chrome';
  return {
    'sec-ch-ua': `"${brand}";v="${major}", "Chromium";v="${major}", "Not_A Brand";v="24"`,
    'sec-ch-ua-mobile': fp.isMobile ? '?1' : '?0',
    'sec-ch-ua-platform': fp.uaPlatform || '"Windows"',
    'Accept-Language': `${fp.languages.join(',')};q=0.9`,
  };
}

function initScriptPayload(fp) {
  return {
    languages: fp.languages,
    platform: fp.platform,
    hardwareConcurrency: fp.hardwareConcurrency,
    deviceMemory: fp.deviceMemory,
    maxTouchPoints: fp.maxTouchPoints,
    webgl: fp.webgl,
    canvasNoise: fp.canvasNoise,
    audioNoise: fp.audioNoise,
    screen: fp.screen,
    outerWidth: fp.outerWidth,
    outerHeight: fp.outerHeight,
    engine: fp.engine,
    battery: fp.battery,
    connection: fp.connection,
  };
}

function fingerprintInitScript() {
  return (fpData) => {
    if (!fpData) return;

    try {
      Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false, configurable: true });
    } catch (_) {}

    try {
      delete window.__playwright;
      delete window.__pw_manual;
      delete window.__PW_inspect;
    } catch (_) {}

    try {
      const patchWebGL = (Ctx) => {
        if (!Ctx) return;
        const orig = Ctx.prototype.getParameter;
        Ctx.prototype.getParameter = new Proxy(orig, {
          apply(target, thisArg, args) {
            if (args[0] === 37445) return fpData.webgl.vendor;
            if (args[0] === 37446) return fpData.webgl.renderer;
            return Reflect.apply(target, thisArg, args);
          },
        });
      };
      patchWebGL(window.WebGLRenderingContext);
      patchWebGL(window.WebGL2RenderingContext);
    } catch (_) {}

    try {
      const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
      HTMLCanvasElement.prototype.toDataURL = new Proxy(origToDataURL, {
        apply(target, thisArg, args) {
          try {
            const ctx = thisArg.getContext('2d');
            if (ctx && thisArg.width > 0 && thisArg.height > 0) {
              const img = ctx.getImageData(0, 0, Math.min(4, thisArg.width), 1);
              for (let i = 0; i < img.data.length; i += 4) {
                img.data[i] = Math.min(255, Math.max(0, img.data[i] + fpData.canvasNoise.r));
                img.data[i + 1] = Math.min(255, Math.max(0, img.data[i + 1] + fpData.canvasNoise.g));
                img.data[i + 2] = Math.min(255, Math.max(0, img.data[i + 2] + fpData.canvasNoise.b));
              }
              ctx.putImageData(img, 0, 0);
            }
          } catch (_) {}
          return Reflect.apply(target, thisArg, args);
        },
      });
    } catch (_) {}

    try {
      const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (Offline) {
        const origStart = Offline.prototype.startRendering;
        Offline.prototype.startRendering = new Proxy(origStart, {
          apply(target, thisArg, args) {
            return Reflect.apply(target, thisArg, args).then((buf) => {
              try {
                const ch = buf.getChannelData(0);
                for (let i = 0; i < Math.min(ch.length, 32); i++) ch[i] += fpData.audioNoise;
              } catch (_) {}
              return buf;
            });
          },
        });
      }
    } catch (_) {}

    try {
      Object.defineProperties(screen, {
        width: { get: () => fpData.screen.width },
        height: { get: () => fpData.screen.height },
        availWidth: { get: () => fpData.screen.availWidth },
        availHeight: { get: () => fpData.screen.availHeight },
        colorDepth: { get: () => 24 },
        pixelDepth: { get: () => 24 },
      });
    } catch (_) {}

    try {
      Object.defineProperties(window, {
        outerWidth: { get: () => fpData.outerWidth, configurable: true },
        outerHeight: { get: () => fpData.outerHeight, configurable: true },
      });
    } catch (_) {}

    try {
      Object.defineProperties(navigator, {
        languages: { get: () => fpData.languages, configurable: true },
        platform: { get: () => fpData.platform, configurable: true },
        hardwareConcurrency: { get: () => fpData.hardwareConcurrency, configurable: true },
        deviceMemory: { get: () => fpData.deviceMemory, configurable: true },
        maxTouchPoints: { get: () => fpData.maxTouchPoints || 0, configurable: true },
      });
    } catch (_) {}

    try {
      const OrigRTCPeerConnection = window.RTCPeerConnection;
      if (OrigRTCPeerConnection) {
        const wrap = function (cfg, ...rest) {
          const pc = new OrigRTCPeerConnection(cfg, ...rest);
          const origCreate = pc.createOffer.bind(pc);
          pc.createOffer = function (...a) {
            return origCreate(...a).then((offer) => {
              const origSet = pc.setLocalDescription.bind(pc);
              pc.setLocalDescription = function (desc) {
                if (desc && desc.sdp) {
                  desc.sdp = desc.sdp.replace(
                    /(a=candidate:[^\s]+ \d+ [^\s]+ \d+ )(?:\d+\.\d+\.\d+\.\d+|[\da-f:]+) \d+ typ host/g,
                    '$1' + 'PROXY_IP' + ' 9 typ host'
                  );
                }
                return origSet(desc);
              };
              return offer;
            });
          };
          return pc;
        };
        wrap.prototype = OrigRTCPeerConnection.prototype;
        window.RTCPeerConnection = wrap;
        window.webkitRTCPeerConnection = wrap;
      }
    } catch (_) {}

    try {
      if (navigator.getBattery && fpData.battery) {
        navigator.getBattery = () => Promise.resolve({
          level: fpData.battery.level,
          charging: fpData.battery.charging,
          chargingTime: fpData.battery.chargingTime,
          dischargingTime: fpData.battery.dischargingTime,
          addEventListener() {},
          removeEventListener() {},
          onlevelchange: null,
          onchargingchange: null,
          onchargingtimechange: null,
          ondischargingtimechange: null,
        });
      }
    } catch (_) {}

    try {
      if (navigator.connection && fpData.connection) {
        Object.defineProperties(navigator.connection, {
          effectiveType: { get: () => fpData.connection.effectiveType, configurable: true },
          downlink: { get: () => fpData.connection.downlink, configurable: true },
          rtt: { get: () => fpData.connection.rtt, configurable: true },
        });
      }
    } catch (_) {}

    try {
      if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
        navigator.mediaDevices.enumerateDevices = async () => ([
          { kind: 'audioinput',  label: 'Default - Microphone (Realtek(R) Audio)', deviceId: 'default', groupId: 'grp-a', toJSON() { return this; } },
          { kind: 'videoinput',  label: 'Integrated Camera', deviceId: 'cam-1', groupId: 'grp-b', toJSON() { return this; } },
          { kind: 'audiooutput', label: 'Default - Speakers (Realtek(R) Audio)', deviceId: 'default', groupId: 'grp-a', toJSON() { return this; } },
        ]);
      }
    } catch (_) {}

    try {
      const fakePlugin = (name, filename, desc) => {
        const p = Object.create(Plugin.prototype);
        Object.defineProperties(p, {
          name: { get: () => name },
          filename: { get: () => filename },
          description: { get: () => desc },
          length: { get: () => 1 },
        });
        return p;
      };
      const plugins = [
        fakePlugin('PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'),
        fakePlugin('Chrome PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'),
        fakePlugin('Chromium PDF Viewer', 'internal-pdf-viewer', 'Portable Document Format'),
      ];
      plugins.item = (i) => plugins[i];
      plugins.namedItem = (n) => plugins.find((p) => p.name === n);
      Object.defineProperty(navigator, 'plugins', { get: () => plugins, configurable: true });
    } catch (_) {}

    try {
      const origQuery = navigator.permissions && navigator.permissions.query;
      if (origQuery) {
        navigator.permissions.query = (p) => {
          if (p && p.name === 'notifications') {
            return Promise.resolve({ state: 'denied', onchange: null });
          }
          return origQuery.call(navigator.permissions, p);
        };
      }
    } catch (_) {}

    try {
      if (window.speechSynthesis) {
        const voices = [];
        const base = fpData.engine === 'webkit'
          ? ['Samantha', 'Alex', 'Daniel']
          : ['Google US English', 'Microsoft David', 'Microsoft Zira'];
        base.forEach((name, i) => {
          voices.push({
            name, lang: fpData.languages[0], localService: true, default: i === 0,
            voiceURI: name, toJSON() { return this; },
          });
        });
        speechSynthesis.getVoices = () => voices;
      }
    } catch (_) {}

    try {
      if ((fpData.maxTouchPoints || 0) > 0) {
        window.ontouchstart = null;
        if (!('TouchEvent' in window)) {
          window.TouchEvent = function TouchEvent() {};
        }
      }
    } catch (_) {}

    try {
      if (fpData.engine === 'chromium' && !window.chrome) {
        window.chrome = { runtime: {}, app: { isInstalled: false }, csi() {}, loadTimes() {} };
      }
    } catch (_) {}
  };
}

async function simulateHumanBehavior(page, botNameOrFp = 'bot', behaviour = {}) {
  const isFpObj = typeof botNameOrFp === 'object' && botNameOrFp !== null;
  const botName = isFpObj ? (botNameOrFp.botName || 'bot') : (botNameOrFp || 'bot');
  const b = (isFpObj ? botNameOrFp.behaviour : behaviour) || {};
  const vp = page.viewportSize() || { width: 1366, height: 768 };
  const mouseSteps = b.mouseSteps || 15;
  const pause = b.mousePauseMs || 400;
  const scrollSteps = b.scrollSteps || 3;
  const scrollDepth = b.scrollDepth || 500;

  console.log(`[HUMAN] [${botName}] start (steps=${mouseSteps} pause=${pause} scroll=${scrollSteps}/${scrollDepth})`);

  if (!page || page.isClosed()) {
    console.log(`[HUMAN] [${botName}] done`);
    return;
  }

  // Initial human mouse jitter
  for (let step = 0; step < 4; step++) {
    if (page.isClosed()) break;
    const targetX = Math.floor(Math.random() * Math.max(120, vp.width - 150)) + 75;
    const targetY = Math.floor(Math.random() * Math.max(120, vp.height - 150)) + 75;
    await page.mouse.move(targetX, targetY, { steps: Math.max(4, Math.floor(mouseSteps / 2)) }).catch(() => {});
    await new Promise((r) => setTimeout(r, pause + Math.floor(Math.random() * 400))).catch(() => {});
  }

  // 1. Random Volume & Mute Check (40% chance)
  if (!page.isClosed() && Math.random() < 0.4) {
    await page
      .evaluate(() => {
        const video = document.querySelector('video');
        if (!video) return;
        const isAd = !!document.querySelector('.ad-showing, .ytp-ad-player-overlay');
        if (isAd) return;
        video.volume = Math.max(0.1, Math.min(1.0, Number(Math.random().toFixed(2))));
        if (Math.random() > 0.8) {
          video.muted = !video.muted;
        }
      })
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 800 + Math.random() * 1000)).catch(() => {});
  }

  // 2. Settings Icon Click Simulation (Quality Check - 15% chance)
  if (!page.isClosed() && Math.random() < 0.15) {
    await page
      .evaluate(() => {
        const settingsBtn =
          document.querySelector('.ytp-settings-button') ||
          document.querySelector('ytd-watch-flexy ytd-menu-renderer #menu-button');
        if (settingsBtn && settingsBtn.offsetParent !== null) {
          settingsBtn.click();
        }
      })
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 2000)).catch(() => {});
    await page.keyboard.press('Escape').catch(() => {});
    await new Promise((r) => setTimeout(r, 500)).catch(() => {});
  }

  // 3. Scrolling Pattern
  const perStep = Math.floor(scrollDepth / Math.max(1, scrollSteps));
  for (let s = 0; s < scrollSteps; s++) {
    if (page.isClosed()) break;
    await page.evaluate((y) => window.scrollBy({ top: y, behavior: 'smooth' }), perStep).catch(() => {});
    await new Promise((r) => setTimeout(r, 600 + Math.floor(Math.random() * 700))).catch(() => {});
  }

  // 4. Optional Like & Leave Scroll-Back
  if (!page.isClosed() && Math.random() < Math.min(0.25, b.likeProb || 0.1)) {
    try {
      await page.evaluate(() => {
        const likeBtn = document.querySelector('like-button-view-model button, #segmented-like-button button');
        if (likeBtn) likeBtn.click();
      });
      console.log(`[HUMAN] [${botName}] liked`);
    } catch (_) {}
  }

  if (!page.isClosed() && Math.random() < 0.3) {
    await humanScroll(page, -400).catch(() => {});
    await new Promise((r) => setTimeout(r, 1200 + Math.floor(Math.random() * 900))).catch(() => {});
  }

  console.log(`[HUMAN] [${botName}] done`);
}

function logFingerprint(fp) {
  const hashTag = fp.fpHash ? ` | Hash: ${fp.fpHash.slice(0, 10)}` : '';
  console.log(
    `[FP] ${fp.botName} → ${fp.isMobile ? 'MOBILE' : 'DESKTOP'} | ${fp.browserBrand} (${fp.engine} v${fp.chromeMajor || '?'}) | OS: ${fp.platform} | Screen: ${fp.screen.width}x${fp.screen.height} (View: ${fp.viewport.width}x${fp.viewport.height}) | TZ: ${fp.timezoneId} | Locale: ${fp.locale} | GPU: ${fp.webgl.renderer.slice(0, 40)}${hashTag}`
  );
}

async function humanClick(page, locator, fp = {}) {
  try {
    const box = await locator.boundingBox().catch(() => null);
    if (!box) {
      await locator.click({ force: true }).catch(() => {});
      return;
    }
    const x = box.x + box.width * (0.3 + Math.random() * 0.4);
    const y = box.y + box.height * (0.3 + Math.random() * 0.4);
    await page.mouse.move(x, y, { steps: fp.mouseSteps || 12 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 120 + Math.random() * 250));
    await locator.click({ force: true }).catch(() => {});
  } catch (_) {}
}

async function humanScroll(page, distance = 400) {
  try {
    const d = Math.max(80, Math.min(1200, Number(distance) || 400));
    await page.evaluate((px) => {
      window.scrollBy({ top: px, behavior: 'smooth' });
    }, d).catch(() => {});
    await new Promise((r) => setTimeout(r, 500 + Math.random() * 600));
  } catch (_) {}
}

module.exports = {
  detectChromeMajor,
  buildFingerprint,
  contextOptionsFromFp,
  fingerprintInitScript,
  logFingerprint,
  clientHintHeaders,
  initScriptPayload,
  humanClick,
  humanScroll,
  simulateHumanBehavior,
  GEO_MAP,
  resolveGeo,
  LOCALES,
  PLATFORMS,
};