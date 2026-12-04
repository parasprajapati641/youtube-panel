/**
 * Per-bot / per-view-profile browser fingerprint spoofing for Playwright.
 * v3 — Desktop + Mobile (iOS/Android), geo-locked locales, WebRTC leak guard,
 * BotGuard-safe hooks, 1L+ deterministic profiles.
 */

'use strict';

const crypto = require('crypto');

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
 * GEO → locale/timezone (proxy country par thi force thay)
 * ---------------------------------------------------------------- */
const GEO_MAP = {
  US: { locale: 'en-US', timezoneId: 'America/New_York', languages: ['en-US', 'en'] },
  US_W: { locale: 'en-US', timezoneId: 'America/Los_Angeles', languages: ['en-US', 'en'] },
  UK: { locale: 'en-GB', timezoneId: 'Europe/London', languages: ['en-GB', 'en'] },
  CA: { locale: 'en-CA', timezoneId: 'America/Toronto', languages: ['en-CA', 'en', 'fr-CA'] },
  IN: { locale: 'en-IN', timezoneId: 'Asia/Kolkata', languages: ['en-IN', 'en', 'hi'] },
  AU: { locale: 'en-AU', timezoneId: 'Australia/Sydney', languages: ['en-AU', 'en'] },
};

function resolveGeo(opts, seed) {
  const country = (opts.proxyGeo && opts.proxyGeo.country) || process.env.FP_COUNTRY;
  if (country) {
    const key = String(country).toUpperCase();
    if (GEO_MAP[key]) return GEO_MAP[key];
    if (key === 'US') return GEO_MAP.US;
  }
  const weighted = ['US', 'US', 'US_W', 'UK', 'UK', 'CA', 'CA', 'IN', 'AU'];
  return GEO_MAP[weighted[seed[12] % weighted.length]];
}

/* ---------------------------------------------------------------- *
 * Mobile devices (US/UK/CA common models)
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
    { name: 'Samsung Galaxy S24 Ultra', uaVer: '14', chrome: '135', w: 412, h: 915, dpr: 3.5 },
    { name: 'Samsung Galaxy S24',       uaVer: '14', chrome: '135', w: 360, h: 780, dpr: 3 },
    { name: 'Samsung Galaxy S23',       uaVer: '13', chrome: '132', w: 360, h: 780, dpr: 3 },
    { name: 'Google Pixel 8 Pro',       uaVer: '14', chrome: '134', w: 412, h: 915, dpr: 2.625 },
    { name: 'Google Pixel 8',           uaVer: '14', chrome: '133', w: 412, h: 915, dpr: 2.625 },
    { name: 'Google Pixel 7',           uaVer: '13', chrome: '130', w: 412, h: 915, dpr: 2.625 },
    { name: 'OnePlus 12',               uaVer: '14', chrome: '132', w: 412, h: 915, dpr: 3 },
    { name: 'Xiaomi 14',                uaVer: '14', chrome: '131', w: 393, h: 873, dpr: 3 },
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
  // Mobile GPUs — Adreno / Mali / Apple A-series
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

/* ---------------------------------------------------------------- *
 * Locales (fallback pool)
 * ---------------------------------------------------------------- */
const LOCALES = [
  { locale: 'en-US', timezoneId: 'America/New_York', languages: ['en-US', 'en'] },
  { locale: 'en-GB', timezoneId: 'Europe/London', languages: ['en-GB', 'en'] },
  { locale: 'en-IN', timezoneId: 'Asia/Kolkata', languages: ['en-IN', 'en', 'hi'] },
  { locale: 'en-US', timezoneId: 'America/Los_Angeles', languages: ['en-US', 'en'] },
  { locale: 'en-CA', timezoneId: 'America/Toronto', languages: ['en-CA', 'en'] },
];

/* ---------------------------------------------------------------- *
 * Platforms
 * ---------------------------------------------------------------- */
const PLATFORMS = {
  win: { platform: 'Win32', oscpu: 'Windows NT 10.0; Win64; x64', uaPlatform: '"Windows"' },
  mac: { platform: 'MacIntel', oscpu: 'Intel Mac OS X 10_15_7', uaPlatform: '"macOS"' },
  ios: { platform: 'iPhone', oscpu: 'iPhone', uaPlatform: '"iOS"' },
  android: { platform: 'Linux armv8l', oscpu: 'Linux armv8l', uaPlatform: '"Android"' },
};

/* ---------------------------------------------------------------- *
 * UA builders
 * ---------------------------------------------------------------- */
function buildDesktopUA(seed, platKey) {
  const chromeMajors = [142, 143, 144, 145];
  const major = chromeMajors[seed[3] % chromeMajors.length];
  const osPart = platKey === 'mac' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'Windows NT 10.0; Win64; x64';
  return `Mozilla/5.0 (${osPart}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function buildMobileUA(dev, seed) {
  if (dev.name.startsWith('iPhone')) {
    return `Mozilla/5.0 (${dev.name}; CPU iPhone OS ${dev.uaVer} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1`;
  }
  // Android Chrome
  const chrome = dev.chrome || '132';
  return `Mozilla/5.0 (Linux; Android ${dev.uaVer}; ${dev.name}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome}.0.0.0 Mobile Safari/537.36`;
}

/* ---------------------------------------------------------------- *
 * Core builder
 * ---------------------------------------------------------------- */
function buildFingerprint(botName, opts = {}) {
  const seed = hashSeed(botName || 'bot');

  // Device class: 60% mobile (YouTube traffic), 40% desktop
  const isMobile = (seed[0] % 10) < 6;
  const mobilePlatform = isMobile ? (seed[1] % 3 === 0 ? 'ios' : 'android') : null;

  let browserBrand, engine, channel, chBrand, userAgent;
  let viewport, deviceScaleFactor, platform, uaPlatform, maxTouchPoints, isMobileFlag, hasTouch;
  let screen, outerWidth, outerHeight;
  let hardwareConcurrency, deviceMemory;
  let webgl;

  if (isMobile) {
    const devPool = MOBILE_DEVICES[mobilePlatform];
    const dev = devPool[seed[2] % devPool.length];
    const isIOS = mobilePlatform === 'ios';

    browserBrand = isIOS ? 'Apple Safari' : 'Google Chrome';
    engine = isIOS ? 'webkit' : 'chromium';
    channel = isIOS ? null : 'chrome';
    chBrand = isIOS ? 'Safari' : 'Google Chrome';

    userAgent = buildMobileUA(dev, seed);
    viewport = { width: dev.w, height: dev.h };
    deviceScaleFactor = dev.dpr;
    platform = PLATFORMS[mobilePlatform].platform;
    uaPlatform = PLATFORMS[mobilePlatform].uaPlatform;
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

    const wg = WEBGL_BY_OS[mobilePlatform];
    webgl = wg[seed[3] % wg.length];
    hardwareConcurrency = [4, 6, 8][seed[4] % 3];
    deviceMemory = 8;
  } else {
    const platKey = seed[0] % 5 === 0 ? 'mac' : 'win';
    browserBrand = 'Google Chrome';
    engine = 'chromium';
    channel = 'chrome';
    chBrand = 'Google Chrome';

    const screenPool = platKey === 'mac'
      ? REAL_DESKTOP_SCREENS.filter((s) => s.taskbar === 25)
      : REAL_DESKTOP_SCREENS.filter((s) => s.taskbar === 40);
    const chosenScreen = screenPool[seed[1] % screenPool.length];

    viewport = { width: chosenScreen.viewW, height: chosenScreen.viewH };
    if (opts.lowMem || process.env.LOW_MEMORY === 'true') viewport = { width: 1280, height: 720 };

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

    userAgent = buildDesktopUA(seed, platKey);
  }

  // Geo lock
  const geo = resolveGeo(opts, seed);
  const timezoneId = (opts.proxyGeo && opts.proxyGeo.timezoneId) || geo.timezoneId;
  const locale = (opts.proxyGeo && opts.proxyGeo.locale) || geo.locale;
  const languages = geo.languages;

  // Noise
  const canvasNoise = { r: (seed[7] % 3) - 1, g: (seed[8] % 3) - 1, b: (seed[9] % 3) - 1 };
  const audioNoise = ((seed[10] % 50) + 1) * 0.0000001;
  const rectNoise = (seed[11] % 3) * 0.05;

  const chromeMajorMatch = userAgent.match(/Chrome\/(\d+)/);
  const chromeMajor = chromeMajorMatch ? chromeMajorMatch[1] : '144';

  // Per-bot behaviour seeds (video watch time, scroll, mouse jitter, like prob)
  const behaviour = {
    watchSeconds: isMobile ? 25 + (seed[13] % 90) : 40 + (seed[13] % 180),
    scrollDepth: 300 + (seed[14] % 900),
    scrollSteps: 2 + (seed[15] % 4),
    mouseSteps: 12 + (seed[16] % 20),
    mousePauseMs: 250 + (seed[17] % 600),
    likeProb: (seed[18] % 100) / 100,
    skipProb: (seed[19] % 100) / 100,
    adWaitSeconds: 5 + (seed[20] % 25),
  };

  return {
    botName: botName || 'bot',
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
  const major = fp.chromeMajor || '144';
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

    // 1. webdriver = false
    try {
      Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => false, configurable: true });
    } catch (_) {}

    // 2. Playwright globals saaf
    try {
      delete window.__playwright;
      delete window.__pw_manual;
      delete window.__PW_inspect;
    } catch (_) {}

    // 3. WebGL vendor/renderer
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

    // 4. Canvas noise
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

    // 5. Audio noise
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

    // 6. Screen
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

    // 7. Outer window dimensions
    try {
      Object.defineProperties(window, {
        outerWidth: { get: () => fpData.outerWidth, configurable: true },
        outerHeight: { get: () => fpData.outerHeight, configurable: true },
      });
    } catch (_) {}

    // 8. navigator basics
    try {
      Object.defineProperties(navigator, {
        languages: { get: () => fpData.languages, configurable: true },
        platform: { get: () => fpData.platform, configurable: true },
        hardwareConcurrency: { get: () => fpData.hardwareConcurrency, configurable: true },
        deviceMemory: { get: () => fpData.deviceMemory, configurable: true },
        maxTouchPoints: { get: () => fpData.maxTouchPoints || 0, configurable: true },
      });
    } catch (_) {}

    // 9. WebRTC leak guard — force public IP to proxy (mDNS off, local IP hide)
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

    // 10. Battery API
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

    // 11. NetworkInformation
    try {
      if (navigator.connection && fpData.connection) {
        Object.defineProperties(navigator.connection, {
          effectiveType: { get: () => fpData.connection.effectiveType, configurable: true },
          downlink: { get: () => fpData.connection.downlink, configurable: true },
          rtt: { get: () => fpData.connection.rtt, configurable: true },
        });
      }
    } catch (_) {}

    // 12. mediaDevices enumerateDevices (stable fake devices)
    try {
      if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
        navigator.mediaDevices.enumerateDevices = async () => ([
          { kind: 'audioinput',  label: 'Default - Microphone (Realtek(R) Audio)', deviceId: 'default', groupId: 'grp-a', toJSON() { return this; } },
          { kind: 'videoinput',  label: 'Integrated Camera', deviceId: 'cam-1', groupId: 'grp-b', toJSON() { return this; } },
          { kind: 'audiooutput', label: 'Default - Speakers (Realtek(R) Audio)', deviceId: 'default', groupId: 'grp-a', toJSON() { return this; } },
        ]);
      }
    } catch (_) {}

    // 13. plugins + mimeTypes (Chrome-like)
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

    // 14. Permissions query override (notifications → denied, geolocation → granted if geo)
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

    // 15. speechSynthesis voices (stable, OS-matched count)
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

    // 16. Touch events enable (mobile) — spoof ontouchstart + maxTouchPoints
    try {
      if ((fpData.maxTouchPoints || 0) > 0) {
        window.ontouchstart = null;
        if (!('TouchEvent' in window)) {
          window.TouchEvent = function TouchEvent() {};
        }
      }
    } catch (_) {}

    // 17. chrome runtime stub
    try {
      if (fpData.engine === 'chromium' && !window.chrome) {
        window.chrome = { runtime: {}, app: { isInstalled: false }, csi() {}, loadTimes() {} };
      }
    } catch (_) {}
  };
}

/* ---------------------------------------------------------------- *
 * Per-bot human behaviour (watch time, scroll, mouse, like/skip)
 * ---------------------------------------------------------------- */
async function simulateHumanBehavior(page, botName = 'bot', behaviour = {}) {
  const b = behaviour || {};
  const vp = page.viewportSize() || { width: 1366, height: 768 };
  const mouseSteps = b.mouseSteps || 15;
  const pause = b.mousePauseMs || 400;
  const scrollSteps = b.scrollSteps || 3;
  const scrollDepth = b.scrollDepth || 500;

  console.log(`[HUMAN] [${botName}] start (steps=${mouseSteps} pause=${pause} scroll=${scrollSteps}/${scrollDepth})`);

  for (let step = 0; step < 4; step++) {
    const targetX = Math.floor(Math.random() * (vp.width - 150)) + 75;
    const targetY = Math.floor(Math.random() * (vp.height - 150)) + 75;
    await page.mouse.move(targetX, targetY, { steps: mouseSteps });
    await page.waitForTimeout(pause + Math.floor(Math.random() * 400));
  }

  const perStep = Math.floor(scrollDepth / scrollSteps);
  for (let s = 0; s < scrollSteps; s++) {
    await page.evaluate((y) => window.scrollBy({ top: y, behavior: 'smooth' }), perStep);
    await page.waitForTimeout(600 + Math.floor(Math.random() * 700));
  }

  // Random like / skip
  if (Math.random() < (b.likeProb || 0)) {
    try {
      await page.evaluate(() => {
        const likeBtn = document.querySelector('like-button-view-model button, #segmented-like-button button');
        if (likeBtn) likeBtn.click();
      });
      console.log(`[HUMAN] [${botName}] liked`);
    } catch (_) {}
  }

  console.log(`[HUMAN] [${botName}] done`);
}

function logFingerprint(fp) {
  console.log(
    `[FP] ${fp.botName} → ${fp.isMobile ? 'MOBILE' : 'DESKTOP'} | ${fp.browserBrand} (${fp.engine}) | OS: ${fp.platform} | Screen: ${fp.screen.width}x${fp.screen.height} (View: ${fp.viewport.width}x${fp.viewport.height}) | TZ: ${fp.timezoneId} | Locale: ${fp.locale} | GPU: ${fp.webgl.renderer.slice(0, 40)}`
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