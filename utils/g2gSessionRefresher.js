// G2G seller access tokens last about 15 minutes. Check the stored expiry
// locally each minute so renewal can start before a seller request gets a 401.
const mp = require("./marketplaces");

const TICK_MS = 60 * 1000;
const RENEW_BEFORE_MS = 3 * 60 * 1000;
let started = false;

async function tick() {
  try {
    const refreshed = await mp.g2gEnsureFreshToken(RENEW_BEFORE_MS);
    if (refreshed) console.log("g2g session refresher: access token refreshed");
  } catch (e) {
    // A refresh failure must never take the process down: the next tick (and
    // g2gRequest's own 401 retry) get another chance.
    console.error("g2g session refresher:", e.message);
  }
  const t = setTimeout(tick, TICK_MS);
  if (t.unref) t.unref();
}

function start() {
  if (started) return;
  started = true;
  // First check shortly after boot so a token that expired while the server was
  // down is renewed before the first publish or delivery is attempted. Offset
  // from the other refreshers so a restart does not fire every marketplace's
  // refresh in the same second.
  const t = setTimeout(tick, 40 * 1000);
  if (t.unref) t.unref();
}

module.exports = { start };
