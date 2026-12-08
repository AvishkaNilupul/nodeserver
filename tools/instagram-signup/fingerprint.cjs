// Deterministic per-identity Chromium fingerprint. Seeded from identity.id so
// the same identity always presents the same device on resume, but every new
// identity looks like a distinct Mac/Windows user. Country drives locale and
// timezone so the browser-visible time zone matches the proxy exit.
const crypto = require('crypto');

function prng(seedBuffer) {
  // xoshiro128** seeded from the first 16 bytes of the SHA-256 digest.
  let [a, b, c, d] = [0, 1, 2, 3].map(i => seedBuffer.readUInt32BE(i * 4) || 1);
  return function next() {
    const r = Math.imul(b, 5); const rot = (r << 7) | (r >>> 25); const result = (Math.imul(rot, 9) >>> 0) / 0x100000000;
    const t = (b << 9) >>> 0;
    c ^= a; d ^= b; b ^= c; a ^= d; c ^= t;
    d = ((d << 11) | (d >>> 21)) >>> 0;
    return result;
  };
}
const pick = (random, list) => list[Math.floor(random() * list.length) % list.length];
const span = (random, lo, hi) => lo + Math.floor(random() * (hi - lo + 1));

// Intentionally narrow lists: only recent Chrome/macOS/Windows 10+11 combos that
// are common in Meta's real user population. Narrow = each identity still looks
// unique via timezone/screen/canvas noise, but no outlier UA raises a flag.
const PLATFORMS = [
  {platform: 'MacIntel', os: 'macOS', uaOs: 'Macintosh; Intel Mac OS X 10_15_7',
   gpu: [
     {vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)'},
     {vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)'},
     {vendor: 'Google Inc. (Apple)', renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)'},
     {vendor: 'Google Inc. (Intel Inc.)', renderer: 'ANGLE (Intel Inc., Intel(R) Iris(TM) Plus Graphics OpenGL Engine, OpenGL 4.1)'},
   ],
   screens: [{width: 1440, height: 900}, {width: 1512, height: 982}, {width: 1680, height: 1050}, {width: 1920, height: 1080}, {width: 2560, height: 1440}],
   fonts: ['Arial','Arial Black','Arial Narrow','Avenir','Avenir Next','Courier','Courier New','Georgia','Helvetica','Helvetica Neue','Menlo','Monaco','Palatino','Times','Times New Roman','Trebuchet MS','Verdana','SF Pro Text','SF Pro Display','Lucida Grande','Geneva']},
  {platform: 'Win32', os: 'Windows', uaOs: 'Windows NT 10.0; Win64; x64',
   gpu: [
     {vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)'},
     {vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4060 Direct3D11 vs_5_0 ps_5_0, D3D11)'},
     {vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)'},
     {vendor: 'Google Inc. (AMD)', renderer: 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)'},
   ],
   screens: [{width: 1366, height: 768}, {width: 1536, height: 864}, {width: 1600, height: 900}, {width: 1920, height: 1080}, {width: 2560, height: 1440}],
   fonts: ['Arial','Arial Black','Calibri','Cambria','Candara','Comic Sans MS','Consolas','Constantia','Corbel','Courier New','Ebrima','Franklin Gothic Medium','Gabriola','Georgia','Impact','Lucida Console','Lucida Sans Unicode','Microsoft Sans Serif','Palatino Linotype','Segoe UI','Segoe UI Emoji','Segoe UI Historic','Segoe UI Symbol','Sylfaen','Tahoma','Times New Roman','Trebuchet MS','Verdana','Webdings','Wingdings']},
];
// Detect the REAL Chrome version installed on this machine. Running
// Chrome/N under a UA that says Chrome/N-2 is the single most obvious tell
// IG classifiers look for, since real users never present that mismatch.
// Fallback to a plausible recent version only if detection fails.
function detectRealChrome() {
  try {
    const path = '/Applications/Google Chrome.app/Contents/Info.plist';
    const {execSync} = require('child_process');
    const v = execSync(`defaults read "${path}" CFBundleShortVersionString 2>/dev/null`, {encoding: 'utf8', timeout: 2000}).trim();
    if (/^\d+\.\d+\.\d+\.\d+$/.test(v)) return v;
  } catch {}
  return '158.0.8127.108'; // fallback: today's current Chrome stable
}
const REAL_CHROME = detectRealChrome();
const CHROME_MAJOR = parseInt(REAL_CHROME.split('.')[0], 10);
// Each identity picks a version within a 2-release window of the real binary.
// Narrow window keeps the UA believable (Chrome auto-updates fast) while still
// giving per-identity differentiation. All versions share the REAL major so
// sec-ch-ua / brand roster matches what the actual Chrome binary emits.
function nearbyPatches(real) {
  const [maj, _min, bld, patch] = real.split('.');
  const patchN = parseInt(patch, 10);
  const builds = [bld]; // same build as real binary
  const patches = [patchN, Math.max(0, patchN - 8), Math.max(0, patchN - 24), patchN + 4]
    .filter((v, i, a) => a.indexOf(v) === i);
  return patches.map(p => `${maj}.0.${builds[0]}.${p}`);
}
const CHROME_VERSIONS = nearbyPatches(REAL_CHROME);

// Locale and timezone per supported signup country. Fallback = en-US / New York.
// These are deliberately plausible (English speakers using the local TZ) because
// mismatched locale/TZ vs proxy country is one of the easiest Meta flags.
const COUNTRY_META = {
  US: {locale: 'en-US', tz: 'America/New_York',  tzOffset: -300},
  GB: {locale: 'en-GB', tz: 'Europe/London',     tzOffset: 0},
  LK: {locale: 'en-LK', tz: 'Asia/Colombo',      tzOffset: 330},
  IN: {locale: 'en-IN', tz: 'Asia/Kolkata',      tzOffset: 330},
  AU: {locale: 'en-AU', tz: 'Australia/Sydney',  tzOffset: 660},
  CA: {locale: 'en-CA', tz: 'America/Toronto',   tzOffset: -300},
  DE: {locale: 'en-DE', tz: 'Europe/Berlin',     tzOffset: 60},
  FR: {locale: 'en-FR', tz: 'Europe/Paris',      tzOffset: 60},
  JP: {locale: 'en-JP', tz: 'Asia/Tokyo',        tzOffset: 540},
  SG: {locale: 'en-SG', tz: 'Asia/Singapore',    tzOffset: 480},
  PH: {locale: 'en-PH', tz: 'Asia/Manila',       tzOffset: 480},
  BR: {locale: 'en-US', tz: 'America/Sao_Paulo', tzOffset: -180},
  MX: {locale: 'en-US', tz: 'America/Mexico_City', tzOffset: -360},
};

// Real speechSynthesis voice inventories. Each OS exposes distinct voice IDs;
// a Mac fingerprint that reports zero voices (or Windows voices) is a tell.
const VOICES = {
  macOS: [
    {voiceURI: 'com.apple.voice.compact.en-US.Samantha', name: 'Samantha', lang: 'en-US', localService: true, default: true},
    {voiceURI: 'com.apple.voice.compact.en-US.Alex', name: 'Alex', lang: 'en-US', localService: true, default: false},
    {voiceURI: 'com.apple.voice.compact.en-US.Fred', name: 'Fred', lang: 'en-US', localService: true, default: false},
    {voiceURI: 'com.apple.voice.compact.en-GB.Daniel', name: 'Daniel', lang: 'en-GB', localService: true, default: false},
    {voiceURI: 'com.apple.voice.compact.en-AU.Karen', name: 'Karen', lang: 'en-AU', localService: true, default: false},
    {voiceURI: 'com.apple.voice.compact.en-IN.Veena', name: 'Veena', lang: 'en-IN', localService: true, default: false},
    {voiceURI: 'com.apple.voice.compact.en-IE.Moira', name: 'Moira', lang: 'en-IE', localService: true, default: false},
  ],
  Windows: [
    {voiceURI: 'Microsoft David Desktop - English (United States)', name: 'Microsoft David Desktop - English (United States)', lang: 'en-US', localService: true, default: true},
    {voiceURI: 'Microsoft Zira Desktop - English (United States)', name: 'Microsoft Zira Desktop - English (United States)', lang: 'en-US', localService: true, default: false},
    {voiceURI: 'Microsoft Mark - English (United States)', name: 'Microsoft Mark - English (United States)', lang: 'en-US', localService: true, default: false},
  ],
};

// Device inventory. Real Chrome reports at least one speaker + one mic group,
// with group IDs that are stable per hardware. Presenting zero devices is one
// of the fastest headless tells.
function devices(random, platform) {
  const group = () => [...Array(8)].map(() => Math.floor(random() * 16).toString(16)).join('');
  const g1 = group(), g2 = group();
  const out = [];
  if (platform.os === 'macOS') {
    out.push({deviceId: 'default', kind: 'audioinput',  label: '', groupId: g1});
    out.push({deviceId: group(),   kind: 'audioinput',  label: '', groupId: g1});
    out.push({deviceId: 'default', kind: 'audiooutput', label: '', groupId: g1});
    out.push({deviceId: group(),   kind: 'audiooutput', label: '', groupId: g1});
    out.push({deviceId: group(),   kind: 'videoinput',  label: '', groupId: g2});
  } else {
    out.push({deviceId: 'default',       kind: 'audioinput',  label: '', groupId: g1});
    out.push({deviceId: 'communications', kind: 'audioinput',  label: '', groupId: g1});
    out.push({deviceId: 'default',       kind: 'audiooutput', label: '', groupId: g1});
    out.push({deviceId: 'communications', kind: 'audiooutput', label: '', groupId: g1});
    out.push({deviceId: group(),         kind: 'videoinput',  label: '', groupId: g2});
  }
  return out;
}

// WebGL extension set reported by real Chrome. Missing extensions (or the wrong
// order) is one of the loudest fingerprint tells after unmasked renderer.
const WEBGL_EXTENSIONS = [
  'ANGLE_instanced_arrays','EXT_blend_minmax','EXT_color_buffer_half_float','EXT_disjoint_timer_query','EXT_float_blend',
  'EXT_frag_depth','EXT_shader_texture_lod','EXT_texture_compression_bptc','EXT_texture_compression_rgtc',
  'EXT_texture_filter_anisotropic','WEBKIT_EXT_texture_filter_anisotropic','EXT_sRGB','OES_element_index_uint',
  'OES_fbo_render_mipmap','OES_standard_derivatives','OES_texture_float','OES_texture_float_linear',
  'OES_texture_half_float','OES_texture_half_float_linear','OES_vertex_array_object','WEBGL_color_buffer_float',
  'WEBGL_compressed_texture_s3tc','WEBKIT_WEBGL_compressed_texture_s3tc','WEBGL_compressed_texture_s3tc_srgb',
  'WEBGL_debug_renderer_info','WEBGL_debug_shaders','WEBGL_depth_texture','WEBKIT_WEBGL_depth_texture',
  'WEBGL_draw_buffers','WEBGL_lose_context','WEBKIT_WEBGL_lose_context','WEBGL_multi_draw'
];

// sec-ch-ua / userAgentData brands string. Chrome's real brands roster rotates
// (an intentional "GREASE" value appears alongside Chromium + the actual brand).
function brands(random, chromeVersion) {
  const major = chromeVersion.split('.')[0];
  const greaseChars = '() ,:-./';
  const greaseName = `Not${greaseChars[Math.floor(random() * greaseChars.length)]}A${greaseChars[Math.floor(random() * greaseChars.length)]}Brand`;
  const greaseVersion = String(span(random, 8, 99));
  const list = [
    {brand: greaseName,    version: greaseVersion},
    {brand: 'Chromium',    version: major},
    {brand: 'Google Chrome', version: major},
  ];
  // Chrome shuffles brand order per session.
  for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
  return list;
}

function generate(identityId, country = 'US') {
  const seed = crypto.createHash('sha256').update(String(identityId || '')).digest();
  const random = prng(seed);
  const meta = COUNTRY_META[country] || COUNTRY_META.US;
  const platform = pick(random, PLATFORMS);
  const chrome = pick(random, CHROME_VERSIONS);
  const screen = pick(random, platform.screens);
  const gpu = pick(random, platform.gpu);
  const viewport = {width: Math.max(1024, screen.width - span(random, 0, 160)), height: Math.max(720, screen.height - span(random, 90, 220))};
  const keep = Math.floor(platform.fonts.length * (0.7 + random() * 0.25));
  const fonts = [...platform.fonts].sort(() => random() - 0.5).slice(0, keep).sort();
  const brandList = brands(random, chrome);
  const platformVersion = platform.os === 'macOS' ? `${span(random, 12, 14)}.${span(random, 0, 7)}.${span(random, 0, 5)}` : `${span(random, 10, 15)}.0.0`;
  const voices = VOICES[platform.os] || VOICES.Windows;
  const extensionsSubset = WEBGL_EXTENSIONS.filter((_, i) => i % 1 === 0 && random() > 0.03);
  return {
    seed: seed.slice(0, 8).toString('hex'),
    userAgent: `Mozilla/5.0 (${platform.uaOs}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Safari/537.36`,
    chromeVersion: chrome,
    platform: platform.platform,
    os: platform.os,
    platformVersion,
    locale: meta.locale,
    languages: [meta.locale, meta.locale.split('-')[0], 'en'].filter((v, i, a) => a.indexOf(v) === i),
    timezone: meta.tz,
    timezoneOffsetMinutes: meta.tzOffset,
    viewport,
    screen: {...screen, availWidth: screen.width, availHeight: screen.height - (platform.os === 'macOS' ? 25 : 40), pixelRatio: platform.os === 'macOS' ? 2 : 1, colorDepth: 24},
    hardwareConcurrency: pick(random, [4, 6, 8, 8, 8, 10, 12, 16]),
    deviceMemory: pick(random, [4, 8, 8, 8, 16, 16]),
    maxTouchPoints: 0,
    webgl: {vendor: 'WebKit', renderer: 'WebKit WebGL', unmaskedVendor: gpu.vendor, unmaskedRenderer: gpu.renderer, extensions: extensionsSubset,
      maxTextureSize: pick(random, [8192, 16384, 16384]), maxCubeMapTextureSize: pick(random, [8192, 16384])},
    canvasNoise: 0.001 + random() * 0.003,
    audioNoise: 0.00001 + random() * 0.00005,
    fonts,
    brands: brandList,
    secChUa: brandList.map(b => `"${b.brand}";v="${b.version}"`).join(', '),
    secChUaFullVersionList: brandList.map(b => `"${b.brand}";v="${b === brandList.find(x => x.brand === 'Google Chrome') ? chrome : b.version}"`).join(', '),
    secChUaMobile: '?0',
    secChUaPlatform: platform.os === 'macOS' ? '"macOS"' : '"Windows"',
    secChUaPlatformVersion: `"${platformVersion}"`,
    voices,
    mediaDevices: devices(random, platform),
    connection: {effectiveType: '4g', rtt: span(random, 40, 120), downlink: 5 + random() * 8, saveData: false, type: 'wifi'},
    prefersColorScheme: random() > 0.35 ? 'light' : 'dark',
  };
}

// Script evaluated via Playwright page.addInitScript(fingerprintInit(fp)) BEFORE
// any frame loads. Everything it touches (canvas, audio, webgl, navigator) must
// look consistent to the SAME identity across page loads and iframes.
function initScript(fp) {
  return `(() => {
  const FP = ${JSON.stringify(fp)};
  const define = (obj, prop, value) => { try { Object.defineProperty(obj, prop, {get: () => value, configurable: true}); } catch {} };
  // navigator surface
  define(Navigator.prototype, 'webdriver', undefined);
  define(Navigator.prototype, 'platform', FP.platform);
  define(Navigator.prototype, 'language', FP.languages[0]);
  define(Navigator.prototype, 'languages', Object.freeze([...FP.languages]));
  define(Navigator.prototype, 'hardwareConcurrency', FP.hardwareConcurrency);
  define(Navigator.prototype, 'deviceMemory', FP.deviceMemory);
  define(Navigator.prototype, 'maxTouchPoints', FP.maxTouchPoints);
  define(Navigator.prototype, 'vendor', 'Google Inc.');
  // Faked plugins list (real Chrome has 5 pdf-related internal plugins)
  const makePlugin = (name, filename, mime) => {
    const p = {name, filename, description: '', length: 1, 0: {type: mime, suffixes: 'pdf', description: 'Portable Document Format', enabledPlugin: null}};
    p.item = i => p[i]; p.namedItem = n => p[0].type === n ? p[0] : null;
    return p;
  };
  const plugins = [makePlugin('PDF Viewer', 'internal-pdf-viewer', 'application/pdf'),
    makePlugin('Chrome PDF Viewer', 'internal-pdf-viewer', 'application/pdf'),
    makePlugin('Chromium PDF Viewer', 'internal-pdf-viewer', 'application/pdf'),
    makePlugin('Microsoft Edge PDF Viewer', 'internal-pdf-viewer', 'application/pdf'),
    makePlugin('WebKit built-in PDF', 'internal-pdf-viewer', 'application/pdf')];
  plugins.item = i => plugins[i]; plugins.namedItem = n => plugins.find(p => p.name === n) || null; plugins.refresh = () => {};
  Object.defineProperty(plugins, 'length', {value: 5});
  define(Navigator.prototype, 'plugins', plugins);
  // permissions.query returning 'prompt' for notifications is a classic headless tell.
  if (navigator.permissions && navigator.permissions.query) {
    const original = navigator.permissions.query.bind(navigator.permissions);
    navigator.permissions.query = parameters => parameters && parameters.name === 'notifications'
      ? Promise.resolve({state: Notification.permission === 'denied' ? 'denied' : 'prompt', onchange: null})
      : original(parameters);
  }
  // Screen + window geometry
  define(Screen.prototype, 'width', FP.screen.width);
  define(Screen.prototype, 'height', FP.screen.height);
  define(Screen.prototype, 'availWidth', FP.screen.availWidth);
  define(Screen.prototype, 'availHeight', FP.screen.availHeight);
  define(Screen.prototype, 'colorDepth', FP.screen.colorDepth);
  define(Screen.prototype, 'pixelDepth', FP.screen.colorDepth);
  define(window, 'devicePixelRatio', FP.screen.pixelRatio);
  // Timezone offset — matches the Playwright timezoneId override but belt+braces.
  const OriginalDate = Date;
  const offset = -FP.timezoneOffsetMinutes;
  Date.prototype.getTimezoneOffset = function () { return offset; };
  // Intl: resolvedOptions().timeZone
  const RO = Intl.DateTimeFormat.prototype.resolvedOptions;
  Intl.DateTimeFormat.prototype.resolvedOptions = function () { const r = RO.call(this); r.timeZone = FP.timezone; return r; };
  // WebGL unmasked vendor/renderer (the #1 fingerprint signal after canvas)
  const patchGetParameter = Target => {
    const original = Target.prototype.getParameter;
    Target.prototype.getParameter = function (name) {
      if (name === 37445 /* UNMASKED_VENDOR_WEBGL */) return FP.webgl.unmaskedVendor;
      if (name === 37446 /* UNMASKED_RENDERER_WEBGL */) return FP.webgl.unmaskedRenderer;
      if (name === 7936 /* VENDOR */) return FP.webgl.vendor;
      if (name === 7937 /* RENDERER */) return FP.webgl.renderer;
      return original.call(this, name);
    };
  };
  if (window.WebGLRenderingContext) patchGetParameter(WebGLRenderingContext);
  if (window.WebGL2RenderingContext) patchGetParameter(WebGL2RenderingContext);
  // Canvas noise: deterministic micro-jitter per pixel based on FP.canvasNoise.
  const noiseCanvas = (ctx) => {
    try {
      const canvas = ctx.canvas; const w = canvas.width, h = canvas.height;
      if (!w || !h) return;
      const img = ctx.getImageData(0, 0, w, h);
      const amp = Math.max(1, Math.floor(FP.canvasNoise * 256));
      const seed = FP.seed; let k = 0;
      for (let i = 0; i < img.data.length; i += 4) {
        const n = (seed.charCodeAt(k++ % seed.length) + i) & amp;
        img.data[i]     = (img.data[i]     ^ (n & 1)) & 0xff;
        img.data[i + 1] = (img.data[i + 1] ^ ((n >> 1) & 1)) & 0xff;
        img.data[i + 2] = (img.data[i + 2] ^ ((n >> 2) & 1)) & 0xff;
      }
      ctx.putImageData(img, 0, 0);
    } catch {}
  };
  const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
  HTMLCanvasElement.prototype.toDataURL = function (...args) {
    const ctx = this.getContext('2d'); if (ctx) noiseCanvas(ctx);
    return origToDataURL.apply(this, args);
  };
  const origToBlob = HTMLCanvasElement.prototype.toBlob;
  if (origToBlob) HTMLCanvasElement.prototype.toBlob = function (cb, ...rest) {
    const ctx = this.getContext('2d'); if (ctx) noiseCanvas(ctx);
    return origToBlob.call(this, cb, ...rest);
  };
  const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
  CanvasRenderingContext2D.prototype.getImageData = function (...args) {
    const data = origGetImageData.apply(this, args);
    // Only mutate if called for a readback large enough to be used as a fingerprint.
    if (data && data.data.length > 256) {
      const amp = Math.max(1, Math.floor(FP.canvasNoise * 256));
      const seed = FP.seed; let k = 0;
      for (let i = 0; i < data.data.length; i += 4) {
        const n = (seed.charCodeAt(k++ % seed.length) + i) & amp;
        data.data[i]     ^= (n & 1);
        data.data[i + 1] ^= ((n >> 1) & 1);
        data.data[i + 2] ^= ((n >> 2) & 1);
      }
    }
    return data;
  };
  // AudioContext noise injection (fingerprints usually come from OfflineAudioContext oscillator output).
  if (window.AudioBuffer) {
    const origGetChannelData = AudioBuffer.prototype.getChannelData;
    AudioBuffer.prototype.getChannelData = function (channel) {
      const data = origGetChannelData.call(this, channel);
      // Shift by tiny amount — same seed every call, so returned buffer is still consistent for this identity.
      for (let i = 0; i < data.length; i += 100) data[i] = data[i] + FP.audioNoise * ((i & 1) ? 1 : -1);
      return data;
    };
  }
  // WebRTC leak block: strip host/srflx candidates so only the proxy-side relay IP is visible.
  if (window.RTCPeerConnection) {
    const OriginalRTC = window.RTCPeerConnection;
    const wrapped = function (config = {}) {
      // Force relay-only so STUN cannot leak the real local IP.
      const safeConfig = {...config, iceTransportPolicy: 'relay', iceServers: (config.iceServers || []).filter(s => /turn:/i.test(JSON.stringify(s)))};
      const pc = new OriginalRTC(safeConfig);
      return pc;
    };
    wrapped.prototype = OriginalRTC.prototype;
    for (const k of Object.getOwnPropertyNames(OriginalRTC)) { try { wrapped[k] = OriginalRTC[k]; } catch {} }
    window.RTCPeerConnection = wrapped;
    if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = wrapped;
  }
  // window.chrome presence: on a real Chrome this exists; Playwright Chromium already has it.
  // We only enrich the runtime shape to match a signed-in Chrome profile.
  try {
    window.chrome = window.chrome || {};
    window.chrome.app = window.chrome.app || {isInstalled: false, InstallState: {DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed'}, RunningState: {CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running'}};
    window.chrome.runtime = window.chrome.runtime || {OnInstalledReason: {}, OnRestartRequiredReason: {}, PlatformArch: {}, PlatformOs: {}, RequestUpdateCheckStatus: {}};
  } catch {}
  // navigator.userAgentData — the modern Chrome client-hints JS surface. If the
  // UA string says Chrome N but userAgentData says Chromium M, Meta flags.
  try {
    const uaData = {
      brands: Object.freeze(FP.brands.map(b => Object.freeze({...b}))),
      mobile: FP.secChUaMobile === '?1',
      platform: FP.secChUaPlatform.replace(/"/g, ''),
      getHighEntropyValues(hints) {
        const base = {brands: this.brands, mobile: this.mobile, platform: this.platform};
        if (hints.includes('platformVersion')) base.platformVersion = FP.platformVersion;
        if (hints.includes('architecture'))   base.architecture = FP.os === 'macOS' ? 'arm' : 'x86';
        if (hints.includes('bitness'))        base.bitness = '64';
        if (hints.includes('model'))          base.model = '';
        if (hints.includes('uaFullVersion'))  base.uaFullVersion = FP.chromeVersion || base.brands.find(b => b.brand === 'Google Chrome')?.version;
        if (hints.includes('fullVersionList')) base.fullVersionList = this.brands.map(b => ({brand: b.brand, version: b.brand === 'Google Chrome' ? FP.chromeVersion : b.version}));
        if (hints.includes('wow64'))          base.wow64 = false;
        if (hints.includes('formFactors'))    base.formFactors = ['Desktop'];
        return Promise.resolve(base);
      },
      toJSON() { return {brands: this.brands, mobile: this.mobile, platform: this.platform}; },
    };
    define(Navigator.prototype, 'userAgentData', uaData);
  } catch {}
  // Speech synthesis voices — Mac/Windows expose completely distinct inventories.
  try {
    if (window.speechSynthesis) {
      const list = FP.voices.map(v => ({...v, addEventListener(){}, removeEventListener(){}}));
      const getVoices = () => list;
      Object.defineProperty(window.speechSynthesis, 'getVoices', {value: getVoices, configurable: true});
      // Fire voiceschanged shortly after load so pages waiting for it don't hang.
      setTimeout(() => { try { window.speechSynthesis.dispatchEvent(new Event('voiceschanged')); } catch {} }, 150);
    }
  } catch {}
  // mediaDevices.enumerateDevices — zero devices is a tell. Return a labeled-less
  // list that matches real Chrome pre-permission (labels fill in once getUserMedia is called).
  try {
    if (navigator.mediaDevices) {
      const list = FP.mediaDevices.map(d => ({...d, toJSON() { return d; }}));
      navigator.mediaDevices.enumerateDevices = () => Promise.resolve(list);
    }
  } catch {}
  // navigator.connection — realistic effectiveType + rtt + downlink
  try {
    const conn = {effectiveType: FP.connection.effectiveType, rtt: FP.connection.rtt, downlink: FP.connection.downlink,
      saveData: FP.connection.saveData, type: FP.connection.type, onchange: null, addEventListener(){}, removeEventListener(){}};
    define(Navigator.prototype, 'connection', conn);
    define(Navigator.prototype, 'mozConnection', conn);
    define(Navigator.prototype, 'webkitConnection', conn);
  } catch {}
  // CSS matchMedia: prefers-color-scheme + pointer + hover must reflect a real desktop Mac/Win.
  try {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = function (query) {
      const q = String(query || '');
      const build = matches => ({matches, media: q, onchange: null, addListener(){}, removeListener(){}, addEventListener(){}, removeEventListener(){}, dispatchEvent(){return true;}});
      if (/prefers-color-scheme:\s*dark/.test(q))  return build(FP.prefersColorScheme === 'dark');
      if (/prefers-color-scheme:\s*light/.test(q)) return build(FP.prefersColorScheme === 'light');
      if (/pointer:\s*fine/.test(q))   return build(true);
      if (/pointer:\s*coarse/.test(q)) return build(false);
      if (/hover:\s*hover/.test(q))    return build(true);
      if (/hover:\s*none/.test(q))     return build(false);
      if (/any-pointer:\s*fine/.test(q)) return build(true);
      return origMatchMedia.call(this, q);
    };
  } catch {}
  // WebGL extension list + max-texture-size + capabilities — major fingerprint surface.
  try {
    const patchExt = Target => {
      const origGetSupported = Target.prototype.getSupportedExtensions;
      Target.prototype.getSupportedExtensions = function () { return [...FP.webgl.extensions]; };
      const origGetParameter = Target.prototype.getParameter;
      Target.prototype.getParameter = function (name) {
        if (name === 37445) return FP.webgl.unmaskedVendor;
        if (name === 37446) return FP.webgl.unmaskedRenderer;
        if (name === 7936) return FP.webgl.vendor;
        if (name === 7937) return FP.webgl.renderer;
        if (name === 3379 /* MAX_TEXTURE_SIZE */) return FP.webgl.maxTextureSize;
        if (name === 34076 /* MAX_CUBE_MAP_TEXTURE_SIZE */) return FP.webgl.maxCubeMapTextureSize;
        return origGetParameter.call(this, name);
      };
    };
    if (window.WebGLRenderingContext)  patchExt(WebGLRenderingContext);
    if (window.WebGL2RenderingContext) patchExt(WebGL2RenderingContext);
  } catch {}
  // Performance.memory — present on Chrome, absent on Firefox. Values are quantized.
  try {
    if (window.performance && !window.performance.memory) {
      Object.defineProperty(window.performance, 'memory', {get: () => ({jsHeapSizeLimit: 2172649472, totalJSHeapSize: 55123456, usedJSHeapSize: 36123456}), configurable: true});
    }
  } catch {}
  // window.outerWidth/outerHeight — in a headless-looking shape (outer == inner) Meta flags.
  try {
    define(window, 'outerWidth', FP.viewport.width);
    define(window, 'outerHeight', FP.viewport.height + 85);
    define(window, 'innerWidth', FP.viewport.width);
    define(window, 'innerHeight', FP.viewport.height);
  } catch {}
  // Analyser + Offline audio noise hook for sites that fingerprint via FFT rather than getChannelData.
  try {
    if (window.AnalyserNode) {
      const origFloat = AnalyserNode.prototype.getFloatFrequencyData;
      AnalyserNode.prototype.getFloatFrequencyData = function (arr) { origFloat.call(this, arr); for (let i = 0; i < arr.length; i += 100) arr[i] += FP.audioNoise * ((i & 1) ? 1 : -1); };
      const origByte = AnalyserNode.prototype.getByteFrequencyData;
      AnalyserNode.prototype.getByteFrequencyData = function (arr) { origByte.call(this, arr); for (let i = 0; i < arr.length; i += 100) arr[i] = (arr[i] + ((i & 1) ? 1 : 0)) & 0xff; };
    }
  } catch {}
})();`;
}

module.exports = {generate, initScript, COUNTRY_META};
