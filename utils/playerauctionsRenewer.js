"use strict";
// Keeps PlayerAuctions offers on sale.
//
// An Item offer lives 30 days and then expires without a word. Every update
// starts a new 30 days, so offers whose stock moves stay alive by themselves
// and the quiet ones die: on 2026-12-31 only 21 of 139 active rows were still
// on sale. Two jobs, both run after the stock sync in the same process:
//
//   renew    - an offer of ours that ends within three days is sent again
//              unchanged (that is an update, so it gets a new offer id).
//   put back - a Drop Archive bundle whose offer is gone, and which still has
//              stock, is published again on the same row.
//
// An offer that PlayerAuctions staff removed is never put back, and a second
// removal within a week stops all putting back until that week is over. At most
// ten offers a day come back, so that stop can still make a difference.
const DAY_MS = 24 * 60 * 60 * 1000;
const RENEW_WITHIN_MS = 3 * DAY_MS;
const RETRY_MS = DAY_MS;
const MAX_TRIES = 3;
const MAX_WRITES = 8; // per pass
const MAX_BACK_PER_DAY = 10;
const MAX_UNITS = 200;
const PAGE = 50;
const MAX_PAGES = 40;
const STAFF_WINDOW_MS = 7 * DAY_MS;
const STAFF_LIMIT = 2;
const STAFF_MARK = "removed by PlayerAuctions staff";

// PlayerAuctions has no honest place for these: Fortnite's only cosmetic
// category holds named skins ("Spider-Man"), so a bundle there misleads.
const NO_CATEGORY = new Set(["fortnite"]);

const norm = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .toLowerCase().replace(/[^a-z0-9]+/g, "");
const MONTHS = "JanFebMarAprMayJunJulAugSepOctNovDec";

// "Jan-29-2027 07:26:55 PM", Pacific time. An hour off in summer, which does
// not matter for a three-day window. Unreadable -> null (then: leave it alone).
function parseExpiry(text) {
  const m = /^([A-Z][a-z]{2})-(\d{2})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) (AM|PM)$/.exec(String(text || "").trim());
  const month = m ? MONTHS.indexOf(m[1]) / 3 : -1;
  if (!Number.isInteger(month) || month < 0) return null;
  const hour = (Number(m[4]) % 12) + (m[7] === "PM" ? 12 : 0);
  return new Date(Date.UTC(Number(m[3]), month, Number(m[2]), hour + 8, Number(m[5]), Number(m[6])));
}

const gameOf = (set) =>
  (set && (set.coverGame || ((set.items || []).find((i) => i.game) || {}).game)) || "";
// Same items = same product, whatever the set is called.
const signature = (set) =>
  ((set && set.items) || []).map((i) => i.itemKey + "x" + Math.max(1, Number(i.qty) || 1)).sort().join("|");

// Already-claimed stock used to be described as unclaimed (utils/stockText.js).
function describe(description, game) {
  const { UNCLAIMED_LINE, claimedLine } = require("./stockText");
  return String(description || "").replace(UNCLAIMED_LINE, () => claimedLine(game));
}

// Code 1 is also the answer to other refusals, so go by the words.
const tooFrequent = (e) => !!e && (e.status === 429 || /too frequent/i.test(String(e.message || "")));
const goneMessage = (e) => /Invalid offerid|Error offer state/i.test(String((e && e.message) || ""));

function defaults() {
  const mp = require("./marketplaces");
  return {
    mp,
    Listing: require("../models/MarketplaceListing"),
    DropSet: require("../models/DropSet"),
    stockFor: (row) => require("./playerauctionsFulfiller").stockFor(row),
    isNoClaimGame: require("./settings").isNoClaimGame,
    buildCover: (set) => require("./setImage").buildSetGridImage(set),
    removeFile: (p) => require("fs/promises").unlink(p),
    instruction: () => require("./playerauctionsCopy").bundleInstruction(),
    slot: () => require("./playerauctionsPace").backgroundSlot(),
    notify: (t) => require("./telegram").sendTelegram(t),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: Date.now,
  };
}

// Every offer in one state, by id. A short or unexpected answer throws: a
// missing page would make a live offer look gone. PlayerAuctions answers an
// unknown state with the ACTIVE list, so the state on each offer is checked.
async function offersIn(state, expected, d) {
  const out = new Map();
  let count = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await d.mp.playerauctionsAccountRequest("GET",
      "/Offer/Offers?pageIndex=" + page + "&pageSize=" + PAGE +
        "&sortField=null&sortOrder=null&listingStatus=" + state);
    if (!r || !Array.isArray(r.items)) throw new Error("PlayerAuctions " + state + " list unreadable");
    count = Number(r.count) || 0;
    for (const o of r.items) {
      if (!expected.test(String(o.systemStatus || ""))) {
        throw new Error("PlayerAuctions " + state + " list holds a " + o.systemStatus + " offer");
      }
      out.set(String(o.offerId), o);
    }
    if (r.items.length < PAGE) break;
    await d.sleep(400);
  }
  if (out.size < count) throw new Error("PlayerAuctions " + state + " list incomplete: " + out.size + " of " + count);
  return out;
}

// Why a gone offer must stay off sale, or "" when it may come back.
function refusal(row, set, d) {
  if (row.accountOffer || row.noclaimStock || row.unclaimedGame || row.rentFarm) return "not a Drop Archive bundle";
  if (!row.autoClaimSet && !(row.units || []).length) return "not a Drop Archive bundle";
  if (!set || !(set.items || []).length || set.stockSource === "noclaim") return "no usable drop set";
  const game = gameOf(set);
  const titled = String(row.title || "").split(/\s+Twitch\s+Drops\b/i)[0];
  if (!game || d.isNoClaimGame(game) || d.isNoClaimGame(titled)) return "sold unclaimed only";
  if (NO_CATEGORY.has(norm(game))) return "no fair category";
  const promised = /\((\d+)\s*items?\)/i.exec(String(row.title || ""));
  if (!promised || Number(promised[1]) !== set.items.length) return "title does not match its items";
  if ((Number(row.relistAttempts) || 0) >= MAX_TRIES) return "gave up after " + MAX_TRIES + " tries";
  if (row.relistRetryAt && new Date(row.relistRetryAt).getTime() > d.now()) return "waiting to try again";
  return "";
}

async function markStaffRemoved(row, dryRun, d) {
  if (dryRun) return;
  const set = { lastError: STAFF_MARK + " (offer " + row.externalId + ")" };
  // A code offer belongs to the code shop, which publishes a product again once
  // no active row is left. So its row keeps its status.
  if (!row.accountOffer) set.status = "delisted";
  const r = await d.Listing.updateOne({ _id: row._id, status: "active", externalId: row.externalId }, { $set: set });
  if (!r || !r.modifiedCount) return;
  await Promise.resolve(d.notify(
    "⚠️ PlayerAuctions staff removed one of our offers.\n\n" + String(row.title || "").slice(0, 140) +
      "\n\nIt will not be put back. A second removal within a week stops putting any offer back.",
  )).catch(() => {});
}

// The game and category an offer belongs in, or null when there is none.
async function placeFor(set, d) {
  const game = gameOf(set);
  const pa = await d.mp.playerauctionsResolveGame(game);
  // The catalogue search is fuzzy: "Halo: Campaign Evolved" finds Halo Infinite.
  if (!pa || norm(pa.gameName) !== norm(game)) return null;
  if (!String(pa.productType || "").toLowerCase().split(",").includes("item")) return null;
  const leaf = await d.mp.playerauctionsPickItemPath(pa.gameId);
  return leaf ? { gameId: pa.gameId, itemPath: leaf.itemPath, rootItem: leaf.rootItem, itemId: leaf.itemId } : null;
}

async function putBack(row, set, stock, place, d) {
  let cover = "";
  try {
    cover = await Promise.resolve(d.buildCover(set)).catch(() => "");
    await d.slot();
    // Hold the row before the offer exists, so a crash in between cannot
    // publish it twice: the next try is a day away.
    const held = await d.Listing.updateOne(
      { _id: row._id, status: "active", externalId: row.externalId,
        $or: [{ relistRetryAt: null }, { relistRetryAt: { $lte: new Date(d.now()) } }] },
      { $set: { relistRetryAt: new Date(d.now() + RETRY_MS) }, $inc: { relistAttempts: 1 } },
    );
    if (!held || !held.modifiedCount) return { skip: "changed meanwhile" };
    const description = describe(row.description, gameOf(set));
    let made;
    try {
      made = await d.mp.playerauctionsPublish({
        ...place,
        title: row.title, description, instruction: d.instruction(),
        priceUsd: Math.max(d.mp.PA_MIN_PRICE, Number(row.price) || 0),
        itemsPerUnit: set.items.length, totalUnit: Math.min(stock, MAX_UNITS), minUnitPerOrder: 1,
        deliveryGuarantee: d.mp.PA_DELIVERY.min20, coverImagePath: cover,
      });
      if (!/^\d+$/.test(String((made && made.offerId) || ""))) throw new Error("no offer id in the answer");
    } catch (e) {
      // "Too frequent" created nothing, so it does not count as a try.
      const undo = tooFrequent(e)
        ? { $set: { relistRetryAt: null }, $inc: { relistAttempts: -1 } }
        : { $set: { lastError: ("could not be put back: " + e.message).slice(0, 300) } };
      await d.Listing.updateOne({ _id: row._id }, undo);
      throw e;
    }
    const id = String(made.offerId);
    await d.Listing.updateOne({ _id: row._id }, { $set: {
      externalId: id, url: d.mp.playerauctionsOfferUrl(id), description,
      // relistRetryAt = now also records when it came back, for the daily limit.
      autoPaused: false, lastError: "", relistRetryAt: new Date(d.now()), relistAttempts: 0,
    } });
    return { id };
  } finally {
    if (cover) await Promise.resolve(d.removeFile(cover)).catch(() => {});
  }
}

// One pass. Returns [{ action, title, offerId, was }] for the log.
async function renewPass({ dryRun = false, maxWrites = MAX_WRITES, deps = {} } = {}) {
  const d = { ...defaults(), ...deps };
  const done = [];
  const active = await offersIn("Active", /^Active$/, d);
  const hidden = await offersIn("Hidden", /^Active$/, d);
  if (hidden.size && [...hidden.keys()].some((id) => active.has(id))) throw new Error("PlayerAuctions hidden list unreadable");
  const cancelled = await offersIn("Canceled", /^Cancel/, d);

  const rows = await d.Listing.find({ marketplace: "playerauctions", status: "active" }).lean();
  const known = new Set(rows.map((r) => String(r.externalId)));
  const open = [];
  for (const row of rows) {
    const c = cancelled.get(String(row.externalId));
    if (!c || !/admin/i.test(String(c.systemStatus))) { open.push(row); continue; }
    if (String(row.lastError || "").startsWith(STAFF_MARK)) continue;
    await markStaffRemoved(row, dryRun, d);
    done.push({ action: STAFF_MARK, title: row.title, was: row.externalId });
  }

  let writes = 0;
  // 1. Offers about to end.
  for (const row of open) {
    if (writes >= maxWrites) return done;
    const offer = active.get(String(row.externalId));
    if (!offer || row.autoPaused || row.rentFarm) continue;
    const ends = parseExpiry(offer.expiredTimeString);
    if (!ends || ends.getTime() - d.now() > RENEW_WITHIN_MS) continue;
    const stock = await d.stockFor(row).catch(() => 0);
    if (!(stock > 0)) continue;
    writes++;
    if (dryRun) { done.push({ action: "renew", title: row.title, was: row.externalId }); continue; }
    await d.slot();
    // Taken down, sold down or replaced while we waited: leave it.
    if (!(await d.Listing.exists({ _id: row._id, status: "active", externalId: row.externalId }))) continue;
    try {
      const r = await d.mp.playerauctionsUpdateOffer(row.externalId, { totalUnit: stock });
      await d.Listing.updateOne({ _id: row._id, externalId: row.externalId },
        { $set: { externalId: String(r.offerId), url: d.mp.playerauctionsOfferUrl(r.offerId) } });
      done.push({ action: "renewed for 30 days", title: row.title, offerId: String(r.offerId), was: row.externalId });
    } catch (e) {
      console.error("playerauctions renew (" + row.externalId + "):", e.message);
      if (e.status === 401) return done;
    }
  }

  // 2. Offers that are gone.
  const removals = await d.Listing.countDocuments({ marketplace: "playerauctions",
    lastError: { $regex: "^" + STAFF_MARK }, updatedAt: { $gt: new Date(d.now() - STAFF_WINDOW_MS) } });
  if (removals >= STAFF_LIMIT) return done;
  const backToday = await d.Listing.countDocuments({ marketplace: "playerauctions", status: "active", relistAttempts: 0,
    relistRetryAt: { $gt: new Date(d.now() - DAY_MS), $lte: new Date(d.now()) } });
  let left = MAX_BACK_PER_DAY - backToday;

  const setOf = async (row) => (row.set ? d.DropSet.findById(row.set).lean() : null);
  const onSale = new Set();
  const gone = [];
  for (const row of open) {
    const id = String(row.externalId);
    if (active.has(id) || hidden.has(id)) {
      const sig = row.accountOffer ? "" : signature(await setOf(row));
      if (sig) onSale.add(sig);
    } else if (!cancelled.has(id)) gone.push(row); // cancelled by us or by hand: stays down
  }
  // The same goes for anything with the contents of an offer staff removed.
  for (const row of await d.Listing.find({ marketplace: "playerauctions", lastError: { $regex: "^" + STAFF_MARK } }).lean()) {
    const sig = signature(await setOf(row));
    if (sig) onSale.add(sig);
  }
  // Offers of ours on the site that no row knows, for example when an earlier
  // publish worked and its answer was lost. Never add a second one.
  const strays = new Set([...active.values()].filter((o) => !known.has(String(o.offerId))).map((o) => norm(o.title)));
  const sold = (row) => (row.units || []).filter((u) => u.deliveredAt).length;
  gone.sort((a, b) => sold(b) - sold(a) || new Date(b.updatedAt) - new Date(a.updatedAt));

  for (const row of gone) {
    if (writes >= maxWrites || left <= 0) break;
    const set = await setOf(row);
    if (refusal(row, set, d)) continue;
    const sig = signature(set);
    if (onSale.has(sig) || strays.has(norm(d.mp.paSanitizeTitle(row.title)))) continue;
    const stock = await d.stockFor(row).catch(() => 0);
    if (!(stock > 0)) continue;
    // The lists say it is gone; the offer itself has to say so too.
    const isGone = await d.mp.playerauctionsOffer(row.externalId).then(() => false, goneMessage);
    if (!isGone) continue;
    const place = await placeFor(set, d).catch(() => null);
    if (!place) continue;
    if (dryRun) {
      writes++;
      left--;
      onSale.add(sig);
      done.push({ action: "put back (" + Math.min(stock, MAX_UNITS) + " in stock)", title: row.title, was: row.externalId });
      continue;
    }
    try {
      const r = await putBack(row, set, stock, place, d);
      if (r.skip) continue;
      writes++;
      left--;
      onSale.add(sig);
      done.push({ action: "put back (" + Math.min(stock, MAX_UNITS) + " in stock)", title: row.title, offerId: r.id, was: row.externalId });
    } catch (e) {
      writes++;
      console.error("playerauctions put back (" + row.externalId + "):", e.message);
      if (e.status === 401 || tooFrequent(e)) break;
    }
  }
  return done;
}

module.exports = { renewPass, parseExpiry, refusal, describe, signature, STAFF_MARK, RENEW_WITHIN_MS, MAX_TRIES };
