// Human-ish mouse movement, typing cadence, scrolling and idle pauses. Kept
// deterministic-per-identity when a seed is supplied, so retries of the same
// account produce a stable rhythm rather than a new "person" every time.

function makeRng(seed) {
  let s = typeof seed === 'string' ? Number('0x' + seed.slice(0, 8)) || 1 : (seed | 0) || 1;
  return () => { s = (s * 1664525 + 1013904223) | 0; return ((s >>> 0) % 1_000_000) / 1_000_000; };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Cubic-Bezier between two points with two synthetic control points. Mouse
// movement from ClickFraud / Datadome / Imperva checks the first/second time
// derivative of the path, so straight lines or constant speed are tells.
function bezierPath(ax, ay, bx, by, steps, rng) {
  const cx1 = ax + (bx - ax) * (0.25 + rng() * 0.3) + (rng() - 0.5) * 60;
  const cy1 = ay + (by - ay) * (0.25 + rng() * 0.3) + (rng() - 0.5) * 60;
  const cx2 = ax + (bx - ax) * (0.55 + rng() * 0.3) + (rng() - 0.5) * 60;
  const cy2 = ay + (by - ay) * (0.55 + rng() * 0.3) + (rng() - 0.5) * 60;
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const x = u*u*u*ax + 3*u*u*t*cx1 + 3*u*t*t*cx2 + t*t*t*bx;
    const y = u*u*u*ay + 3*u*u*t*cy1 + 3*u*t*t*cy2 + t*t*t*by;
    out.push([x + (rng() - 0.5) * 1.5, y + (rng() - 0.5) * 1.5]);
  }
  return out;
}

async function moveMouse(page, target, {rng = Math.random, speed = 1} = {}) {
  const from = page.mouse ? (await page.evaluate(() => ({x: window.__lastMouseX || 20, y: window.__lastMouseY || 20})).catch(() => ({x: 20, y: 20}))) : {x: 20, y: 20};
  const steps = Math.max(18, Math.floor((Math.abs(target.x - from.x) + Math.abs(target.y - from.y)) / 20));
  const path = bezierPath(from.x, from.y, target.x, target.y, steps, rng);
  for (const [x, y] of path) {
    await page.mouse.move(x, y);
    await sleep((6 + rng() * 10) / speed);
  }
  await page.evaluate(({x, y}) => { window.__lastMouseX = x; window.__lastMouseY = y; }, target).catch(() => {});
}

async function hoverAndClick(page, selector, {rng = Math.random, settle = 180} = {}) {
  const handle = await page.waitForSelector(selector, {state: 'visible', timeout: 15000});
  const box = await handle.boundingBox();
  if (!box) { await handle.click(); return; }
  const tx = box.x + box.width * (0.3 + rng() * 0.4);
  const ty = box.y + box.height * (0.3 + rng() * 0.4);
  await moveMouse(page, {x: tx, y: ty}, {rng});
  await sleep(40 + rng() * 120);
  await page.mouse.down();
  await sleep(30 + rng() * 60);
  await page.mouse.up();
  await sleep(settle + rng() * 120);
}

// Realistic typing: variable per-keystroke delay, slower on rare bigrams,
// occasional backspace+retype, bursts of 2-3 chars then a micro-pause.
const FAST_BIGRAMS = new Set(['th','he','in','er','an','re','on','at','en','nd','ti','es','or','te','of']);
async function humanType(page, selector, value, {rng = Math.random, mistakeRate = 0.015, perChar = [45, 170]} = {}) {
  if (!value) return;
  const handle = await page.waitForSelector(selector, {state: 'visible', timeout: 15000});
  await hoverAndClick(page, selector, {rng, settle: 100});
  // Clear existing value if any — select all then backspace, not .fill()
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.press('Meta+A').catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
  await sleep(60 + rng() * 120);
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    const bigram = (value[i - 1] || '').toLowerCase() + ch.toLowerCase();
    const base = perChar[0] + rng() * (perChar[1] - perChar[0]);
    const delay = FAST_BIGRAMS.has(bigram) ? base * 0.55 : base;
    // Occasional mistake: type wrong key, pause, backspace, retype.
    if (rng() < mistakeRate && /[A-Za-z]/.test(ch)) {
      const wrong = 'abcdefghijklmnopqrstuvwxyz'[Math.floor(rng() * 26)];
      await page.keyboard.type(wrong, {delay});
      await sleep(180 + rng() * 260);
      await page.keyboard.press('Backspace');
      await sleep(80 + rng() * 120);
    }
    await page.keyboard.type(ch, {delay});
    // Micro-pause every 3-5 chars to simulate "reading what I've typed".
    if (i > 0 && i % (3 + Math.floor(rng() * 3)) === 0) await sleep(40 + rng() * 140);
  }
  await sleep(120 + rng() * 240);
  await page.keyboard.press('Tab').catch(() => {});
  return handle;
}

async function idleScroll(page, {rng = Math.random, cycles = 2} = {}) {
  for (let i = 0; i < cycles; i++) {
    const dy = 120 + Math.floor(rng() * 440);
    await page.mouse.wheel(0, dy);
    await sleep(600 + rng() * 1400);
  }
  await page.mouse.wheel(0, -(120 + Math.floor(rng() * 200)));
  await sleep(400 + rng() * 800);
}

// Warm-up: load Instagram's own marketing-facing pages (so the referrer chain
// looks "I came from google, landed on instagram.com, then went to sign up")
// without actually visiting google.com — avoids SL/LK consent-wall roulette.
async function warmUp(page, {rng = Math.random} = {}) {
  await page.goto('https://about.instagram.com/', {waitUntil: 'domcontentloaded', timeout: 45000}).catch(() => {});
  await sleep(1500 + rng() * 2000);
  await idleScroll(page, {rng, cycles: 2 + Math.floor(rng() * 2)});
  await page.goto('https://www.instagram.com/', {waitUntil: 'domcontentloaded', timeout: 45000}).catch(() => {});
  await sleep(1800 + rng() * 2400);
  await idleScroll(page, {rng, cycles: 1 + Math.floor(rng() * 2)});
}

module.exports = {makeRng, sleep, moveMouse, hoverAndClick, humanType, idleScroll, warmUp};
