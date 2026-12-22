"use strict";
// Only reviewed campaign IDs can contribute inventory. All public copy and
// artwork come from here, never the phone's free-form giveaway title.
const { createHash } = require("node:crypto");
const { hashCode } = require("./slots");
const PREFIX = "arena:";
const HOUR = 3600000;
const LEAD_HOURS = 72;
// These are confirmed redemption or play-period end dates, never dates
// guessed from when a key was saved or a giveaway stopped issuing keys.
const closed = {
  "2158551": "Invite expired in July 2022.",
  "2159087": "Spray expired 31 Dec 2021.",
  "2160360": "Dragon Roar Pack expired 31 Dec 2023.",
  "2160904": "Anniversary Pack expired 31 Dec 2023.",
  "2176958": "Playtest ended 21 Dec 2026 at 07:59 UTC. Later access unconfirmed.",
  "2156808": "Original dedicated servers shut down in August 2025.",
  "2155838": "Last advertised playtest ended 29 Aug 2021.",
  "2155836": "Trial offer ended 31 Aug 2021.",
  "2157465": "Early access ended 15 Oct 2021.",
  "2158963": "Last scheduled beta session ended 4 Dec 2021.",
  "2158218": "Demo ended 31 Oct 2021.",
  "2155808": "Open beta ended in August 2021.",
};
const profiles = {
  "2176917": {
    gameNo: "940001", game: "World of Warships", art: "warships",
    expected: "World of Warships Alienware Flag Pack Key Giveaway",
    shape: /^[a-z0-9]{8}-[a-z0-9]{5}-[a-z0-9]{5}$/i,
    availableFrom: "2026-12-01", deadline: "2027-03-30",
    label: "Flag Pack", banner: "Flag Pack", badge: "PC  /  1 REDEEM CODE",
    caption: "SIGNALS CONTAINER + ECONOMIC BONUSES",
    title: "World of Warships PC | Flag Pack + More Signals Container + Economic Bonuses | 1 Code | Dec 2026",
    description: [
      "One code for World of Warships on PC. New and existing players receive a collectible flag, one More Signals container and two Special Economic Bonuses of each type.",
      "New players only\nRegister with this code for 7 days of Warships Premium, 300 Doubloons, 1,000,000 Credits and 8 more Special Economic Bonuses of each type. After 15 battles you can choose one ship to keep from Isokaze, Phoenix, Moltke or Hermes.",
      "One redemption per game account. Skip this pack if you already claimed it. Some items unlock as you progress. This pack is for the PC game only.",
    ],
    help: "Existing players can sign in to their World of Warships account and choose Activate Wargaming Code. New players should enter this code during registration to qualify for the extra rewards.",
    delivery: "One use per account. Check your account before redeeming.",
  },
  "2176920": {
    gameNo: "940002", game: "Chainers", art: "chainers",
    expected: "Chainers Farm Super Start Bundle Key Giveaway",
    shape: /^[a-z0-9]{16}$/i,
    // Preview only. The publisher does not give a redemption deadline.
    availableFrom: "2026-12-01", deadline: null,
    label: "Farm Super Start Bundle", banner: "Farm Super Start", badge: "1 BUNDLE CODE",
    caption: "NEW ACCOUNTS ONLY",
    title: "Chainers | Farm Super Start Bundle | New Accounts Only | 1 Promo Code",
    description: [
      "New Chainers accounts only. You receive one promo code for the Farm Super Start Bundle, delivered automatically after purchase.",
      "This unlocks the starter bundle on your own new profile. Existing players should skip this offer. The game determines the bundle contents. No specific currency amount is promised.",
    ],
    help: "Create a new account at chainers.io. Open your profile, select Promo Code, paste the code exactly as delivered and confirm. Check your farm for the bundle.",
    delivery: "New accounts only. Redeem immediately.",
  },
};
function identity(accountId, giveawayId) {
  return { loginId: PREFIX + accountId, itemKey: "key-" + giveawayId };
}
// New campaigns can be reviewed once by a superadmin without a release.
// Only approved fields enter the buyer template. The private title is bound
// by digest, and an approval cannot override or extend an existing deadline.
function profile(id, cfg) {
  if (!/^[1-9]\d{0,19}$/.test(id) || closed[id]) return null;
  const base = profiles[id], review = cfg?.giveawayReviews?.[id];
  if (base) return base.deadline || !review ? base : { ...base, deadline: review.deadline };
  if (!review) return null;
  const { game, label, details, eligibility, help, deadline, titleDigest } = review;
  return {
    gameNo: "95" + id, game, label, titleDigest, availableFrom: "2000-01-01",
    shape: /^[a-z0-9_-]{6,100}$/i, art: "universal", badge: "1 REDEEM CODE",
    caption: "AUTOMATIC DELIVERY", banner: label,
    title: game + " | " + label + " | 1 Redeem Code",
    description: [eligibility, details, "One single-use code delivered automatically. Check for prior redemption before buying."],
    help, delivery: eligibility, deadline,
  };
}
function digest(s) { return createHash("sha256").update(s).digest("hex"); }
function groupKey(id, cfg) { return profile(id, cfg).gameNo + ":arena-" + id; }
function profileForSlot(slot, cfg) {
  const m = /^(\d+):arena-(\d+):key$/.exec(String(slot?.slotKey || ""));
  const p = m && profile(m[2], cfg);
  return p && p.gameNo === m[1] ? p : null;
}
function dates(p, lead = 36) {
  const end = Date.parse(p?.deadline);
  if (!Number.isFinite(end) || new Date(end).toISOString().slice(0, 10) !== p.deadline) return null;
  const hours = Math.max(LEAD_HOURS, Number(lead) || 0);
  const format = ms => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  return { end, cutoff: end - hours * HOUR, redeemBy: format(end - 48 * HOUR), expires: format(end) };
}
function copy(p) {
  const d = dates(p);
  const warning = d ? "Expires " + d.expires + ". The exact cutoff time is unspecified. Redeem by " + d.redeemBy + " UTC." :
    "Redemption deadline unconfirmed. This pack is unavailable.";
  return {
    title: p.title,
    description: [warning, ...p.description, "How to redeem\n" + p.help, "Automatic code delivery. Keep your login details private."].join("\n\n"),
    deliveryTemplate: p.game + " | " + p.label + "\n" + warning + "\n{password}\n\n" + p.delivery + "\n" + p.help,
    coverTitle: p.game, coverServiceText: p.banner, coverBullets: [p.badge, p.caption],
  };
}
function inspect(key, now, lead = 36, cfg) {
  const id = String(key.giveawayId), p = profile(id, cfg);
  const assigned = key.assignedAt ? +new Date(key.assignedAt) : NaN;
  if (closed[id]) return { state: "closed", reason: closed[id] };
  if (!p) {
    if (assigned < Date.UTC(2023, 0)) {
      const ended = /beta|playtest|alpha|demo|trial|early acess/i.test(key.title);
      return ended ? { state: "closed", reason: "Historical test or trial. No current access confirmed." } :
        { state: "archive", reason: "No verified redemption deadline. Excluded from sale." };
    }
    return { state: "review", reason: "New giveaway. Check the reward, redemption steps and deadline." };
  }
  const d = dates(p, lead);
  if (!d) return { state: "review", reason: "No verified redemption deadline. Excluded from sale." };
  const stop = d.end;
  const matches = p.expected ? key.title === p.expected : digest(key.title) === p.titleDigest;
  if (!matches || !Number.isFinite(assigned) || assigned < Date.parse(p.availableFrom) ||
      assigned > now + 10 * 60000 || assigned >= stop || !Number.isFinite(stop)) {
    return { state: "review", reason: "Assignment details do not match the reviewed giveaway." };
  }
  const until = new Date(d.cutoff);
  if (+until <= now) return { state: "closed", reason: "Past the automatic sale cutoff.", until };
  return { state: "pending", reason: "Waiting for the next shop cycle.", until };
}
function verify(key, p, box) {
  try {
    if (!box.isEncrypted(key.codeEncrypted)) return false;
    const value = box.decrypt(key.codeEncrypted);
    return typeof value === "string" && p.shape.test(value) &&
      createHash("sha256").update(value).digest("hex") === key.codeHash;
  } catch { return false; }
}
async function inventory(deps) {
  const Model = deps?.models ? deps.models.AlienwareAccount : require("../../models/AlienwareAccount");
  if (!Model) return [];
  return Model.find({ "keys.0": { $exists: true } })
    .select("keys.giveawayId keys.title keys.assignedAt +keys.codeEncrypted +keys.codeHash +withheldHashes").lean();
}
function withheld(accounts) {
  return new Set(accounts.flatMap(a => a.withheldHashes || []));
}
async function rows(deps, lead = 36, announce = true) {
  const now = Number(deps?.now ? deps.now() : Date.now());
  const cfg = await deps?.config?.get?.();
  lead = Math.max(lead, cfg?.expiryLeadHours || 0);
  const accounts = await inventory(deps), held = withheld(accounts);
  const out = [], review = new Set();
  for (const a of accounts) for (const key of a.keys) {
    const id = key.giveawayId, p = profile(id, cfg);
    const status = inspect(key, now, lead, cfg);
    if (held.has(key.codeHash)) continue;
    if (status.state === "review") review.add(id);
    if (status.state !== "pending") continue;
    if (!verify(key, p, deps?.secret || require("../secretBox"))) { review.add(id); continue; }
    const group = groupKey(id, cfg);
    out.push({ ...identity(a._id, id), itemId: a._id, gameNo: p.gameNo, gameName: p.game,
      campaignIdx: "arena-" + id, campaignTitle: p.label, campaignEndAt: null,
      groupKey: group, explicitSlotKey: group + ":key", nameRaw: p.label, name: p.label,
      image: p.art === "universal" ? "" : "/img/packs/" + p.art + ".jpg", earnedAt: new Date(key.assignedAt),
      useBy: new Date(p.deadline), codeEnc: key.codeEncrypted, source: "arena" });
  }
  if (announce) for (const id of review) {
    try {
      await deps?.events?.stamp?.("arena-review:" + id, { kind: "reward-review",
        msg: "Giveaway " + id + " needs review in Alienware accounts before it can be listed." });
    } catch { /* Activity log failures should not block eligible inventory. */ }
  }
  return out;
}
async function encrypted(deps, requested) {
  if (!requested.length) return [];
  const need = new Set(requested.map(r => r.loginId + "/" + r.itemKey));
  return (await rows(deps, 36, false)).filter(r => need.has(r.loginId + "/" + r.itemKey));
}

// Only the shop's serialized queue can reveal a key. Check the HMAC as well
// as the source identity, so a duplicate in another account cannot be used
// as a back door to a reserved, sold or otherwise quarantined code.
async function reveal({ Model, Stock, account, giveawayId, box, now = Date.now() }) {
  const row = await Model.findOne({ account }).select("+keys.codeEncrypted +keys.codeHash").lean();
  const key = row?.keys.find(k => k.giveawayId === giveawayId);
  const code = key && box.decrypt(key.codeEncrypted);
  if (!code || createHash("sha256").update(code).digest("hex") !== key.codeHash) {
    return { status: 404, message: "Saved code is unavailable" };
  }
  const id = identity(row._id, giveawayId);
  const conflict = { status: 409, message: "Reserved or protected stock. Manage this code in the code shop." };
  const entries = await Stock.find({ $or: [id, { codeHash: hashCode(code) }] })
    .select("loginId itemKey state unit soldAt wasFed problem").lean();
  const entry = entries[0];
  if (entries.length > 1 || entry && (entry.loginId !== id.loginId || entry.itemKey !== id.itemKey ||
      entry.unit || entry.soldAt || entry.wasFed || !["in_stock", "held", "expired", "expiring"].includes(entry.state) ||
      entry.state === "held" && entry.problem !== "Revealed in the giveaway dashboard")) return conflict;
  if (entry?.state === "in_stock") {
    const changed = await Stock.updateOne({ _id: entry._id, state: "in_stock", unit: null, codeHash: hashCode(code) },
      { $set: { state: "held", problem: "Revealed in the giveaway dashboard" },
        $push: { history: { $each: [{ at: new Date(now), from: "in_stock", to: "held", why: "Dashboard reveal" }], $slice: -20 } } });
    if (!changed.modifiedCount) return conflict;
  }
  // Kept outside the phone-owned array so a simultaneous snapshot cannot
  // undo a reveal. The same value is excluded across every account.
  const saved = await Model.updateOne({ account, keys: { $elemMatch: { giveawayId, codeHash: key.codeHash } } },
    { $addToSet: { withheldHashes: key.codeHash } });
  if (!saved.matchedCount) return conflict;
  return { code };
}
// Explicitly pause the external listing ahead of the normal unit withdrawal.
// A failed market call can leave a paused product with an active listing.
// Recheck those rows on subsequent ticks, even after imports are turned off.
async function closeDue(deps, cfg, now) {
  const { CodeProduct, MarketplaceListing } = deps.models;
  const products = await CodeProduct.find({ origin: "auto", groupKeys: /:arena-/,
    status: { $in: ["active", "paused"] }, offer: { $ne: null } }).select("status offer slots useBy").lean();
  let errors = 0;
  for (const product of products) {
    const p = product.slots.length === 1 && profileForSlot(product.slots[0], cfg);
    const d = dates(p, cfg.expiryLeadHours);
    const earlier = product.useBy && +new Date(product.useBy) - Math.max(LEAD_HOURS, cfg.expiryLeadHours) * HOUR;
    if (d && d.cutoff > now && (!earlier || earlier > now)) continue;
    try {
      if (product.status === "paused" && !await MarketplaceListing.exists({
        accountOffer: product.offer, marketplace: "eldorado", status: "active" })) continue;
      const result = await deps.publisher.pause(product._id, { actor: "expiry" });
      if (!result.ok) errors++;
    } catch { errors++; }
  }
  return errors;
}
module.exports = { PREFIX, LEAD_HOURS, profile, verify, digest, dates, closeDue, profiles, groupKey, identity, inspect, profileForSlot, copy, rows, encrypted, reveal, withheld };
