"use strict";

// Run only inside the server. Neither endpoint accepts replacement text,
// arbitrary offer ids nor seller credentials.
const eg = require("./g2gEvergreen");
const guard = require("./g2gOfferGuard");
const { inventory, memoReads, copy } = require("./g2gHomeOffers");

function owned(row) {
  return (row.autoClaimSet === true && !row.noclaimStock) || copy(row);
}
const { offerText } = require("./g2gOfferText");

function enabled(d) {
  return d.settings.getAutoFarm()?.g2gTitleV2 === true;
}

async function changeTitle(d, row, set, title) {
  const id = row.externalId;
  const fresh = await d.DropSet.findById(set._id).lean();
  if (!fresh || guard.textSignature(fresh) !== guard.textSignature(set)) return { skipped: "set changed" };
  const before = await eg.offerOnG2g(d, id);
  const skip = remoteReason(row, before);
  if (skip) return { skipped: skip };
  const query = guard.snapshot(row);
  if (!await d.MarketplaceListing.exists(query)) return { skipped: "row changed" };
  if (!enabled(d)) return { skipped: "g2gTitleV2 switched off" };

  let writeError = "";
  try {
    await d.mp.g2gUpdateOffer(id, { title });
  } catch (e) {
    // A timeout may have landed. Always read back, never retry the PUT.
    writeError = e.message;
  }
  const { ok, seen } = await eg.waitFor(d, id, (o) => eg.sameTitle(o.title, title) &&
    ["live", "delisted"].includes(o.status), 12);
  if (!ok) return { error: "title read-back mismatch", actual: seen?.title, writeError };
  // Preserve updatedAt as well. Owner-rest and paused-age decisions read it.
  const saved = await d.MarketplaceListing.updateOne(query, { $set: { title } }, { timestamps: false });
  if (saved?.modifiedCount !== 1) return { error: "G2G changed but local title CAS failed" };
  const changed = ["status", "price", "qty"].filter((k) => !Object.is(seen[k], before[k]));
  return { applied: true, ...(writeError && { writeError }),
    ...(changed.length && { error: "read-back mismatch on " + changed.join(", ") }) };
}

function remoteReason(row, seen) {
  if (!["live", "delisted"].includes(seen.status) || !seen.title) return "G2G unreadable";
  if (!eg.sameTitle(seen.title, row.title)) return "hand-edited";
  return "";
}

async function retitle({ apply = false, limit = 5, deps = eg.realDeps() } = {}) {
  if (typeof apply !== "boolean" || !Number.isSafeInteger(limit) || limit < 1) throw Error("Invalid retitle options");
  // The preview reads G2G once per offer; share the delisted-list read.
  const d = apply ? deps : memoReads(deps);
  if (apply && !enabled(d)) throw Error("autoFarm.g2gTitleV2 is off");
  const { rows, sets, duplicates } = await inventory(d);
  const ual = d.ual?.() || require("./unclaimedAutoList");
  const games = [...new Set([...sets.values()].map(eg.setGame).filter(Boolean))];
  const catalog = games.length ? await ual.catalogForGames(games) : new Map();
  const results = [];
  let attempts = 0;
  // Deterministic batches, active offers first. A mismatch consumes its slot.
  rows.sort((a, b) => Number(b.status === "active") - Number(a.status === "active") ||
    String(a.externalId).localeCompare(String(b.externalId)));
  const titles = new Set(rows.filter((r) => r.status === "active").map((r) => r.title));
  for (const row of rows) {
    const id = row.externalId;
    const item = { offerId: id, rowId: String(row._id), oldTitle: row.title };
    results.push(item);
    try {
      const set = sets.get(String(row.set));
      let why = guard.protectedReason(row);
      // Only the offers this system writes: Drop Archive rows and copier
      // copies. Owner-set stock (e.g. a fixed-price finite offer) and the
      // auto-lister's account listings keep the titles their owners gave them.
      if (!why && !owned(row)) why = "not an archive or copier offer";
      // Off sale: no buyer sees it, and a reopen (home rewrite) writes its new
      // title then. Skipping it here also spares a delisted-list read per row.
      if (!why && row.status !== "active") why = "delisted — titled when reopened";
      if (!why && (!set?.items?.length || !eg.setGame(set))) why = "no set";
      if (!why && duplicates.has(id)) why = "duplicate offer id";
      if (!why) why = remoteReason(row, await eg.offerOnG2g(d, id));
      if (why) {
        item.skipped = why;
        continue;
      }
      const { title } = await offerText(eg.setGame(set), set.items, ual, catalog);
      item.newTitle = title;
      if (eg.sameTitle(title, row.title)) item.skipped = "already current";
      else if (titles.has(title)) item.skipped = "duplicate title";
      else if (apply && attempts >= limit) item.skipped = "run limit";
      else {
        if (row.status === "active") titles.add(title);
        if (apply) {
          const result = await guard.write(id, async () => {
            attempts++;
            return changeTitle(d, row, set, title);
          });
          Object.assign(item, result);
        }
      }
    } catch (e) {
      item.error = e.message;
    }
  }
  return { dryRun: !apply, attempts, results };
}

module.exports = { retitle };
