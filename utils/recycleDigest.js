const settings = require("./settings");
const { CLASSES } = require("./recycleStuck");
const labels = {
  farmingWithoutListing: "Recycled no-claim farming >3d without farm-game listing",
  unverified: "Recyclable, unverified on 3 ticks",
  poolTokenCandidate: "No BotAccount; stored pool token could be checked (unverified)",
  expiredDrops: "Spent >30d, remaining drops all expired (>170d)",
  disconnectNotReused: "Verified disconnect >7d, game not reused",
};
function formatDigest(classes, day) {
  return ["Recycler digest — " + day + " UTC", ...CLASSES.map((c) => {
    const row = classes[c];
    return labels[c] + ": " + row.count + (row.logins.length ? "\n  " + row.logins.slice(0, 5).join(", ") : "");
  })].join("\n");
}
function createDigest(deps = {}) {
  let localDay = "", pending = false, retryAfter = 0;
  const getSettings = deps.getSettings || (() => settings.getAutoFarm());
  const now = deps.now || Date.now;
  const state = () => deps.state || require("../models/AutoRecyclerState");
  async function sendDaily() {
    if (getSettings().recycleDigest !== true) return { status: "disabled" };
    const day = new Date(now()).toISOString().slice(0, 10);
    if (localDay >= day || pending) return { status: "already_sent" };
    // A failed build (Mongo/host trouble) must not rerun the full gather every
    // minute: wait 30 minutes before the next attempt.
    if (now() < retryAfter) return { status: "backoff" };
    pending = true;
    try {
      // Check stamp BEFORE the costly gather. No full scan every minute after
      // a restart, even when another process sent this day's digest.
      const previous = await state().findById("digest", { digestDay: 1 }).lean();
      if (previous?.digestDay >= day) { localDay = day; return { status: "already_sent" }; }
      const view = await (deps.load || (() => require("./recycleLifecycle").load()))();
      if (!view || getSettings().recycleDigest !== true) return { status: "disabled" };
      let claim;
      try {
        claim = await state().findOneAndUpdate({ _id: "digest", $or: [{ digestDay: { $lt: day } }, { digestDay: null }] }, {
          $set: { digestDay: day, digestAt: new Date(now()), digestResult: { status: "claimed" } },
        }, { upsert: true, returnDocument: "after", projection: { _id: 1 } }).lean();
      } catch (err) {
        if (err.code !== 11000) throw err;
      }
      if (!claim) { localDay = day; return { status: "already_sent" }; }
      // Stamp BEFORE send: crash/timeout/partial Telegram success never causes
      // another broadcast that UTC day. At-most-once deliberately trades retry
      // for no duplicates. Only fixed counts and five login labels per class.
      localDay = day;
      if (getSettings().recycleDigest !== true) return { status: "disabled" };
      const result = await (deps.send || ((text) => require("./telegram").sendTelegram(text)))(formatDigest(view.stuck, day));
      const safe = { sent: result?.sent || 0, failed: result?.failed || 0, configured: result?.configured === true };
      await state().updateOne({ _id: "digest", digestDay: day }, { $set: { digestResult: safe } });
      await (deps.log || ((event) => require("./systemLog").logEvent(event)))({
        category: "pool", action: "recycle_digest", actor: "auto-recycler", meta: safe,
      });
      return { status: "sent", ...safe };
    } catch {
      retryAfter = now() + 30 * 60000;
      return { status: "error", message: "Recycle digest failed" };
    } finally { pending = false; }
  }
  return { sendDaily };
}
module.exports = { ...createDigest(), createDigest, formatDigest };
