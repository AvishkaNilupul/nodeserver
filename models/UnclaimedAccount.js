const mongoose = require("mongoose");

// Per-account ledger for the UNCLAIMED auto-listing system (no-claim farm +
// web-token farm). One row per sale cycle that is (or was) auto-listed as
// a sellable unclaimed-drops account.
//
// The row exists so the Auto-list panel can show what is going on even after
// the account's MarketplaceListing rows are sold/delisted and the account has
// left the bot. State changes are logged here with timestamps; the live
// sellable inventory is NEVER stored as truth — it is re-read on every pass.
//
// One item-set (a game + an exact set of unclaimed drops) is published as ONE
// listing per marketplace, and the ledger rows for that set are its stock
// units: Gameflip exposes one "live" unit at a time (a relist chain), while
// Digiseller/GGSel attach every unit as a delivery code on one product. Each
// account is attached to exactly one marketplace (split round-robin), so a
// sale on one platform can never hand out an account a buyer already received
// elsewhere.
const unclaimedAccountSchema = new mongoose.Schema(
  {
    // Where the account came from: "noclaim" (Pi no-claim bot config).
    source: {
      type: String,
      enum: ["noclaim"],
      required: true,
      index: true,
    },
    login: { type: String, default: "", index: true },
    // Lowercased mirror: exactly one OPEN row per {loginLower, source}.
    loginLower: { type: String, default: "", index: true },
    // Closed sale cycles are immutable history. Current readers use null,
    // which also includes legacy documents without these fields.
    cycleClosedAt: { type: Date, default: null },
    cycleClosedBy: { type: String },
    twitchId: { type: String, default: "" },
    game: { type: String, default: "", index: true },

    // Owner reference: the pool row (no-claim).
    poolAccountId: { type: String, default: "" },

    // The no-claim bot this account was farming from.
    botId: { type: String, default: "" },
    container: { type: String, default: "" },

    // "" = a no-claim farm account. "autofarm" = an AUTO-FARM account sold for
    // its unclaimed drops through the same claim layer (utils/autofarmStock.js).
    // `source` stays "noclaim" — it is the lock every seller shares — but the
    // post-sale clean-up differs: such an account sits in an auto-farm bot
    // config, which the no-claim clean-up (spendAccount) cannot see.
    farm: { type: String, default: "", index: true },
    // Bot configs ("host|file") this sold auto-farm account was removed from
    // while ENABLED, whose bot has not reloaded yet. Until the list is empty
    // the bot may still be farming the buyer's account from memory, so the pool
    // row is not stamped "spent" (utils/autofarmStock.retirePending).
    farmReloads: { type: [String], default: [] },
    // Why that pass cannot finish this sale by itself ("" = it can): its token
    // sits in a renter stack or in a file the config editor will not write.
    farmHuman: { type: String, default: "" },
    // An auto-farm account HELD for a vault unit (GGSel / Gameflip — the claim
    // layer's "fed" mode, utils/autofarmStock.vaultAllowed). `farmPoolNote` is
    // the note its pool row carried when it was held: what a release puts back
    // while the account is still in its bot. `farmParkedAt` is when it was
    // taken out of its bot configs — the marketplace has its login from the
    // moment it is held — after which a release makes it a stock hold instead.
    farmPoolNote: { type: String, default: "" },
    farmParkedAt: { type: Date, default: null },
    // When the park pass first touched a held account (its task, its bot
    // config): from then on it may be in no bot, proved or not, so a release
    // waits for `farmParkedAt` instead of putting a farming note back.
    farmParkStartedAt: { type: Date, default: null },
    // When the park pass last looked at a held account. Its own clock: the
    // health step moves lastCheckedAt every pass, which would keep a row only
    // a human can finish from ever being looked at again.
    farmParkTriedAt: { type: Date, default: null },
    // When the copies a HELD unit was listed for leave the account — read off
    // the claim's own live inventory, so the expiry step needs nobody else's
    // snapshot row to know when the unit must come off sale.
    farmGoneAt: { type: Date, default: null },
    // When the expiry step last tried to take this held unit off sale — its
    // own clock, so one unit that will not come down (a buyer in the middle of
    // paying) never keeps the ones behind it on sale past their day.
    farmDownTriedAt: { type: Date, default: null },
    // A held account whose listing row is off sale but which could not be
    // handed back yet (utils/noclaimListings limbo step): when that was first
    // seen. And when the owner was told that this hold needs a look — it has
    // waited too long there, or is still on sale with its drops about to
    // leave (said once per hold).
    farmLimboAt: { type: Date, default: null },
    farmToldAt: { type: Date, default: null },

    // Snapshot of the unclaimed drops that were listed, for the panel.
    drops: {
      type: [
        {
          _id: false,
          name: { type: String, default: "" },
          game: { type: String, default: "" },
          campaign: { type: String, default: "" },
          itemKey: { type: String, default: "" },
        },
      ],
      default: [],
    },

    // The item-set's DropSet (ONE per game + exact drop set). Stock units of
    // the same set share it.
    set: { type: mongoose.Schema.Types.ObjectId, ref: "DropSet", default: null },

    // Which marketplace this account is attached to as a stock unit:
    // "gameflip" (live unit or waiting in the relist chain), "digiseller" or
    // "ggsel" (a delivery-code unit on the set's product), "eldorado"/"playerauctions" (handed to
    // a buyer in an Eldorado order chat), "g2g" (handed over on a G2G order
    // delivery), "g2g" (handed over on a G2G order). "" while deciding.
    market: {
      type: String,
      enum: [
        "",
        "gameflip",
        "digiseller",
        "ggsel",
        "eldorado",
        "playerauctions",
        "g2g",
        "z2u",
      ],
      default: "",
      index: true,
    },

    // Lifecycle. listed -> sold | expired; expired -> released once the pool
    // return has happened. "skipped" = a candidate that failed eligibility and
    // was recorded with a note so the panel shows why it never listed.
    // "manual" = committed to an owner's hand-made no-claim listing (a vault
    // unit on sale, or mid-publish — docs/NOCLAIM-SHOP-LISTINGS-CONTRACT.md).
    // The auto-lister skips it like "listed", but none of its passes
    // (reconcile / expiry / repair / cap) ever touch it. manual -> sold on a
    // sale; a release puts back manualPriorStatus (below), or deletes the row
    // when the manual claim created it.
    status: {
      type: String,
      enum: [
        "listed",
        "sold",
        "expired",
        "released",
        "skipped",
        "removed",
        "manual",
      ],
      default: "skipped",
      index: true,
    },
    note: { type: String, default: "" },

    // Marketplace rows created for this account (origin:"unclaimed").
    listingIds: { type: [String], default: [] },
    listingExternalIds: { type: [String], default: [] },

    listedAt: { type: Date, default: null, index: true },
    soldAt: { type: Date, default: null },

    // What the unit actually sold for, and where. Stamped by spendAccount from
    // the listing row that carried it.
    //
    // The ledger used to record a sale with FIVE fields and no money at all —
    // `price` was passed into ledgerAccount and never written — so per-game
    // revenue for the whole no-claim farm could only be reconstructed by joining
    // the set's CURRENT listing price, which drifts every time the repricer
    // runs. Unit counts were exact and revenue was a guess, which is the wrong
    // way round for deciding how many accounts a game deserves.
    //
    // 0 means "sold, price unknown" (a buyer-claimed-the-drop detection names no
    // price), which is deliberately distinct from a genuine $0.
    soldPriceUsd: { type: Number, default: 0 },
    soldMarket: { type: String, default: "" },
    expiredAt: { type: Date, default: null },
    releasedAt: { type: Date, default: null },
    lastCheckedAt: { type: Date, default: null, index: true },

    // v3 (docs/UNCLAIMED-BUNDLES-CONTRACT.md). Expiry confirmation: how many
    // consecutive check passes read an EMPTY sellable inventory, and when the
    // first of them happened. One empty read used to delist + release the
    // account, which flapped on transient reads. Reset on any non-empty read.
    emptyReads: { type: Number, default: 0 },
    firstEmptyAt: { type: Date, default: null },
    // Event bundle this account's listed drops resolve to (utils/
    // unclaimedBundles.js classifyHoldings) — "" when no event resolves.
    bundleKey: { type: String, default: "", index: true },
    bundleLabel: { type: String, default: "" },
    // Gameflip lot this waiting unit is a member of ("" = not in a lot).
    lotId: { type: String, default: "", index: true },
    // Owner-made no-claim listings (docs/NOCLAIM-SHOP-LISTINGS-CONTRACT.md).
    // The MarketplaceListing _id this account is committed to ("" while the
    // publish is in flight), the status it had before the manual claim ("" =
    // this ledger row was created by the manual claim and is deleted on
    // release), when it was claimed, and when its post-sale bookkeeping
    // (bot removal + pool stamps, unclaimedAutoList.spendAccount) ran.
    manualListing: { type: String, default: "", index: true },
    manualPriorStatus: { type: String, default: "" },
    manualAt: { type: Date, default: null },
    manualSpentAt: { type: Date, default: null },
    // When the buyer actually GOT this account (markSold). A claim-at-sale
    // order flips the ledger to "sold" the moment it claims, before the
    // credential is sent — the post-sale bookkeeping waits for this stamp so
    // an order that is still being retried (or never completes) does not have
    // its accounts pulled out of their bots first.
    manualDeliveredAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// Sales analytics are always "this game, over this window", and `soldAt` was
// unindexed — so every per-game sell-rate query scanned the collection. The
// fleet allocator asks this question on every pass.
unclaimedAccountSchema.index({ game: 1, soldAt: -1 });
unclaimedAccountSchema.index({ status: 1, soldAt: -1 });

// Sale history cannot be modified or deleted by a stale exact-ID action or
// a broad sweep. Cycle closure also carries this CAS and disables timestamps.
for (const operation of ["updateOne", "updateMany", "findOneAndUpdate", "deleteOne", "deleteMany", "findOneAndDelete", "replaceOne", "findOneAndReplace"]) {
  unclaimedAccountSchema.pre(operation, function () {
    const filter = this.getFilter();
    this.setQuery(filter.cycleClosedAt == null
      ? { ...filter, cycleClosedAt: null }
      : { $and: [filter, { cycleClosedAt: null }] });
  });
}
unclaimedAccountSchema.pre("bulkWrite", function (operations) {
  for (const operation of operations) {
    for (const kind of ["updateOne", "updateMany", "deleteOne", "deleteMany", "replaceOne"]) {
      if (operation[kind]) operation[kind].filter = { $and: [operation[kind].filter, { cycleClosedAt: null }] };
    }
  }
});
// Save carries the same CAS through Mongoose's $where (no extra read): a stale
// document of a closed row matches nothing and save() throws
// DocumentNotFoundError.
unclaimedAccountSchema.pre("save", function () {
  if (!this.isNew) this.$where = { ...this.$where, cycleClosedAt: null };
});

module.exports = mongoose.model("UnclaimedAccount", unclaimedAccountSchema);
