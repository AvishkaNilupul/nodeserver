// Eldorado's quantity endpoint has a quota, and the stock sync could not see it
// (2026-10-13).
//
// `PUT …/offers/<id>/quantity` answered HTTP 429 "Whoa! Calm down, cowboy!
// Quota exceeded." for a40cc726, an account listing that takes a quantity push
// after every order. Eldorado CLOSES an offer when its last unit sells, and
// that same push is what re-opens it once there is stock again — so with the
// push refused, and the refusal swallowed (`.catch(() => {})`), a sold-out
// listing the owner had refilled stayed closed and nothing said why.
//
// What worked by hand, and what the sync now does by itself: the offer edit
// sets the stock (it leaves the offer Closed), then a resume puts it on sale.
//
// The other half of this file is everything that must NOT follow from that: an
// offer the owner paused, an offer that is on sale, a row delisted in the
// meantime and a bulk offer that is not live are never re-opened from here.
//
// No Mongo and no network: the models, the marketplace client and the supplied
// stock layer are replaced before the fulfiller is loaded.
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

/* ------------------------------- harness -------------------------------- */

async function withStubbed(target, stubs, fn) {
  const targetFile = require.resolve(target);
  const map = new Map(Object.entries(stubs).map(([k, v]) => [require.resolve(k), v]));
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    let file;
    try {
      file = Module._resolveFilename(request, parent, isMain);
    } catch {
      return origLoad.apply(this, arguments);
    }
    return map.has(file) ? map.get(file) : origLoad.apply(this, arguments);
  };
  delete require.cache[targetFile];
  try {
    return await fn(require(target));
  } finally {
    Module._load = origLoad;
    delete require.cache[targetFile];
  }
}

// What console.error printed while `fn` ran, one string per call.
async function capturingErrors(fn) {
  const lines = [];
  const orig = console.error;
  console.error = (...args) => lines.push(args.map(String).join(" "));
  try {
    return { out: await fn(), lines };
  } finally {
    console.error = orig;
  }
}

function row(fields) {
  const d = {
    _id: "ROW1",
    marketplace: "eldorado",
    externalId: "a40cc726",
    title: "Overwatch 2 account",
    accountOffer: "OFFER1",
    status: "active",
    autoPaused: false,
    lastError: "",
    units: [],
    ...fields,
    saves: 0,
    markModified() {},
    async save() {
      d.saves++;
      return d;
    },
  };
  return d;
}

function eldError(status, text) {
  const e = new Error("Eldorado set quantity failed (HTTP " + status + "): " + text);
  e.__eld = true;
  e.status = status;
  return e;
}
const QUOTA = () => eldError(429, "Whoa! Calm down, cowboy! Quota exceeded. Please try again later.");

// A fake Eldorado holding ONE offer, with the behaviour measured live: the
// offer edit sets the stock and leaves a closed offer Closed; a resume opens
// it; a quantity push that goes through re-opens a closed offer by itself.
function fakeEldorado(offer, { quantityFails = null, resumeTakes = true, resumeFails = null } = {}) {
  const calls = [];
  const mp = {
    calls,
    offer,
    async eldoradoOffer(id) {
      calls.push(["read", id]);
      return { ...offer };
    },
    async eldoradoSetQuantity(id, q) {
      calls.push(["quantity", id, q]);
      if (quantityFails) throw quantityFails();
      offer.quantity = q;
      if (offer.offerState === "Closed") offer.offerState = "Active";
      return q;
    },
    async eldoradoUpdateOffer(id, patch) {
      calls.push(["edit", id, patch]);
      offer.quantity = patch.quantity;
      return { ...offer };
    },
    async eldoradoRelist(id) {
      calls.push(["resume", id]);
      if (resumeFails) throw resumeFails();
      if (resumeTakes) offer.offerState = "Active";
    },
    async eldoradoDelist(id) {
      calls.push(["pause", id]);
      offer.offerState = "Paused";
    },
  };
  return mp;
}

// Calls that CHANGE the offer, in order.
const writes = (mp) => mp.calls.filter((c) => c[0] !== "read");

function env({ rows, mp, stock = 4, rowStillActive = true, bulk = null }) {
  const finds = [];
  const existsCalls = [];
  const Listing = {
    finds,
    existsCalls,
    find(q) {
      finds.push(q);
      return Promise.resolve(rows);
    },
    async exists(q) {
      existsCalls.push(q);
      return rowStillActive ? { _id: q._id } : null;
    },
  };
  const lean = (v) => ({ lean: async () => v });
  const stubs = {
    "../models/MarketplaceListing": Listing,
    "../models/BotAccount": {},
    "../models/UnclaimedAccount": {},
    "../models/DropSet": { findById: () => lean(null) },
    "../models/BulkOffer": { findById: () => lean(bulk) },
    "../routes/shopRoutes": { availableAccountsForSet: async () => [] },
    "../utils/listedLogins": {
      loginsOnActiveListings: async () => new Set(),
      notListed: (a) => a,
    },
    "../utils/secretBox": { decrypt: (v) => String(v || "") },
    "../utils/dropReservation": {},
    "../utils/settings": {
      getAutoFarm: () => ({}),
      getAccountListingSettings: () => ({ enabled: true, autoDeliver: true }),
    },
    "../utils/marketplaces": mp,
    "../utils/eldoradoFarmService": {},
    "../utils/suppliedStock": { stockFor: async () => stock },
  };
  return { stubs, Listing };
}

const sync = (e, dryRun = false) =>
  withStubbed("../utils/eldoradoFulfiller", e.stubs, (f) => f.syncBundleStock({ dryRun }));

const SOLD_OUT = () =>
  row({ autoPaused: true, lastError: "paused: the account list is empty" });

/* ------------------------- the listing comes back ------------------------ */

test("REGRESSION 2026-10-13: a refilled sold-out listing comes back when the quantity push is refused with 429", async () => {
  const listing = SOLD_OUT();
  const mp = fakeEldorado({ offerState: "Closed", quantity: 0 }, { quantityFails: QUOTA });
  const { out: changes, lines } = await capturingErrors(() => sync(env({ rows: [listing], mp })));

  // The push is tried once, then the edit, then the resume — each exactly once.
  assert.deepStrictEqual(writes(mp), [
    ["quantity", "a40cc726", 4],
    ["edit", "a40cc726", { quantity: 4 }],
    ["resume", "a40cc726"],
  ]);
  assert.strictEqual(mp.offer.offerState, "Active");
  assert.strictEqual(mp.offer.quantity, 4);

  // The stale "we paused it" record goes with it.
  assert.strictEqual(listing.autoPaused, false);
  assert.strictEqual(listing.lastError, "");
  assert.strictEqual(listing.saves, 1);

  // And the refusal is no longer silent: one line, naming the offer.
  assert.strictEqual(lines.length, 1);
  assert.match(lines[0], /eldorado stock sync quantity a40cc726/);
  assert.match(lines[0], /HTTP 429/);
  assert.deepStrictEqual(
    changes.map((c) => c.action),
    ["0 -> 4", "re-open (4 in stock, closed on Eldorado)"],
  );
});

test("a sold-out offer whose row never got the flag comes back the same way", async () => {
  // Closed at quantity 0 is Eldorado's own "the last unit sold". The quantity
  // push re-opens such an offer whenever it goes through, flag or no flag.
  const listing = row({ autoPaused: false });
  const mp = fakeEldorado({ offerState: "Closed", quantity: 0 }, { quantityFails: QUOTA });
  await capturingErrors(() => sync(env({ rows: [listing], mp })));

  assert.deepStrictEqual(writes(mp).map((c) => c[0]), ["quantity", "edit", "resume"]);
  assert.strictEqual(mp.offer.offerState, "Active");
});

test("a push that goes through is all that happens, and nothing is logged", async () => {
  const listing = SOLD_OUT();
  const mp = fakeEldorado({ offerState: "Closed", quantity: 0 });
  const { lines } = await capturingErrors(() => sync(env({ rows: [listing], mp })));

  assert.deepStrictEqual(writes(mp), [["quantity", "a40cc726", 4]]);
  assert.deepStrictEqual(lines, []);
});

/* ------------------------ what is never re-opened ------------------------ */

test("an offer the OWNER paused is never resumed, quota or no quota", async () => {
  // Paused on Eldorado with no flag of ours on the row: a deliberate pause.
  const listing = row({ autoPaused: false });
  const mp = fakeEldorado({ offerState: "Paused", quantity: 2 }, { quantityFails: QUOTA });
  const { lines } = await capturingErrors(() => sync(env({ rows: [listing], mp })));

  assert.deepStrictEqual(writes(mp), [["quantity", "a40cc726", 4]]);
  assert.strictEqual(mp.offer.offerState, "Paused");
  assert.strictEqual(listing.saves, 0);
  assert.strictEqual(lines.length, 1, "the refused push is still said, once");
});

test("an offer that is on sale is not edited: the refused push is logged and left for the next pass", async () => {
  // Whatever count Eldorado shows for it, and with or without a stale flag of
  // ours on the row (the flag itself is dropped — see the last section).
  for (const [quantity, autoPaused] of [[2, false], [0, false], [2, true]]) {
    const listing = row({ autoPaused });
    const mp = fakeEldorado({ offerState: "Active", quantity }, { quantityFails: QUOTA });
    const { lines } = await capturingErrors(() => sync(env({ rows: [listing], mp })));

    assert.deepStrictEqual(writes(mp), [["quantity", "a40cc726", 4]], "Active at " + quantity);
    assert.strictEqual(mp.offer.quantity, quantity);
    assert.strictEqual(lines.length, 1);
  }
});

test("only the quota is worked around: any other failure is logged and nothing else is tried", async () => {
  const listing = SOLD_OUT();
  const mp = fakeEldorado(
    { offerState: "Closed", quantity: 0 },
    { quantityFails: () => eldError(500, "Internal Server Error") },
  );
  const { lines } = await capturingErrors(() => sync(env({ rows: [listing], mp })));

  assert.deepStrictEqual(writes(mp), [["quantity", "a40cc726", 4]]);
  assert.strictEqual(listing.autoPaused, true);
  assert.strictEqual(lines.length, 1);
  assert.match(lines[0], /HTTP 500/);
});

test("a row delisted while the pass was running is not re-opened", async () => {
  const listing = SOLD_OUT();
  const mp = fakeEldorado({ offerState: "Closed", quantity: 0 }, { quantityFails: QUOTA });
  const e = env({ rows: [listing], mp, rowStillActive: false });
  const { lines } = await capturingErrors(() => sync(e));

  assert.deepStrictEqual(writes(mp), [["quantity", "a40cc726", 4]]);
  assert.strictEqual(mp.offer.offerState, "Closed");
  assert.deepStrictEqual(e.Listing.existsCalls, [{ _id: "ROW1", status: "active" }]);
  assert.strictEqual(listing.saves, 0);
  assert.match(lines[1], /re-open a40cc726.*no longer active/);
});

test("the pass only ever reads ACTIVE rows, so a delisted one cannot reach any of this", async () => {
  const mp = fakeEldorado({ offerState: "Closed", quantity: 0 });
  const e = env({ rows: [], mp });
  await sync(e);
  const clauses = e.Listing.finds[0].$or;
  assert.ok(clauses.length >= 4);
  for (const c of clauses) assert.strictEqual(c.status, "active");
});

test("a bulk pack row whose bulk offer is not live is never re-opened", async () => {
  const listing = row({
    autoPaused: true,
    bulkOfferId: "BULK1",
    bulkPackSize: 2,
    title: "Overwatch 2 — PACK OF 2 ACCOUNTS",
  });
  const mp = fakeEldorado({ offerState: "Closed", quantity: 0 }, { quantityFails: QUOTA });
  await capturingErrors(() =>
    sync(env({ rows: [listing], mp, bulk: { minQty: 1, state: "paused" } })),
  );

  // 4 accounts fill 2 packs; the push is tried as it always was, and that is all.
  assert.deepStrictEqual(writes(mp), [["quantity", "a40cc726", 2]]);
  assert.strictEqual(listing.autoPaused, true);
});

/* ----------------------- when the fallback half-works -------------------- */

test("the flag stays until Eldorado says Active, and the next pass finishes the job with a resume alone", async () => {
  const listing = SOLD_OUT();
  const offer = { offerState: "Closed", quantity: 0 };

  // Pass 1: the edit takes, the resume does not.
  const first = fakeEldorado(offer, { quantityFails: QUOTA, resumeTakes: false });
  const { lines } = await capturingErrors(() => sync(env({ rows: [listing], mp: first })));
  assert.deepStrictEqual(writes(first).map((c) => c[0]), ["quantity", "edit", "resume"]);
  assert.deepStrictEqual(offer, { offerState: "Closed", quantity: 4 });
  assert.strictEqual(listing.autoPaused, true, "a closed offer keeps the flag that gets it retried");
  assert.strictEqual(listing.saves, 0);
  assert.match(lines[1], /re-open a40cc726.*still says Closed/);

  // Pass 2: the stock is already right, so no quantity push and no edit.
  const second = fakeEldorado(offer);
  const { out: changes, lines: quiet } = await capturingErrors(() =>
    sync(env({ rows: [listing], mp: second })),
  );
  assert.deepStrictEqual(writes(second), [["resume", "a40cc726"]]);
  assert.strictEqual(offer.offerState, "Active");
  assert.strictEqual(listing.autoPaused, false);
  assert.strictEqual(listing.lastError, "");
  assert.deepStrictEqual(quiet, []);
  assert.deepStrictEqual(changes.map((c) => c.action), ["re-open (4 in stock, closed on Eldorado)"]);
});

test("a resume that throws is logged and leaves the row as it was", async () => {
  const listing = SOLD_OUT();
  const mp = fakeEldorado(
    { offerState: "Closed", quantity: 0 },
    { quantityFails: QUOTA, resumeFails: () => eldError(429, "Quota exceeded") },
  );
  const { lines } = await capturingErrors(() => sync(env({ rows: [listing], mp })));

  assert.strictEqual(listing.autoPaused, true);
  assert.strictEqual(listing.lastError, "paused: the account list is empty");
  assert.strictEqual(listing.saves, 0);
  assert.strictEqual(lines.length, 2);
});

test("a closed offer with its stock already set is left alone unless the row carries our flag", async () => {
  const listing = row({ autoPaused: false });
  const mp = fakeEldorado({ offerState: "Closed", quantity: 4 });
  const changes = await sync(env({ rows: [listing], mp }));

  assert.deepStrictEqual(writes(mp), []);
  assert.deepStrictEqual(changes, []);
});

/* -------------------------------- dry run -------------------------------- */

test("a dry run reports and changes nothing", async () => {
  const listing = SOLD_OUT();
  const mp = fakeEldorado({ offerState: "Closed", quantity: 0 }, { quantityFails: QUOTA });
  const e = env({ rows: [listing], mp });
  const changes = await sync(e, true);

  assert.deepStrictEqual(writes(mp), []);
  assert.deepStrictEqual(e.Listing.existsCalls, []);
  assert.strictEqual(listing.saves, 0);
  assert.deepStrictEqual(changes.map((c) => c.action), ["0 -> 4"]);
});

/* ------------------------- the flag that outlived its pause -------------- */

// `autoPaused` means "we paused this, and we resume it when stock is back". It
// was only ever taken off by the resume of a PAUSED offer. A sold-out account
// listing is CLOSED, not paused: the quantity push re-opened it after a refill
// and the flag stayed on for good — so the next time the owner paused that
// offer by hand, the sync took the pause for its own and resumed it. The
// Listings page also showed the live offer as paused the whole time.

test("REGRESSION: a sold-out listing the quantity push re-opened drops the flag on the next pass, with nothing sent to Eldorado", async () => {
  const listing = SOLD_OUT();
  const offer = { offerState: "Closed", quantity: 0 };

  // Pass 1: the refill is pushed and Eldorado re-opens the offer.
  const first = fakeEldorado(offer);
  await sync(env({ rows: [listing], mp: first }));
  assert.deepStrictEqual(offer, { offerState: "Active", quantity: 4 });

  // Pass 2: Eldorado says it is on sale, so the flag has nothing left to do.
  const second = fakeEldorado(offer);
  const changes = await sync(env({ rows: [listing], mp: second }));
  assert.deepStrictEqual(writes(second), []);
  assert.strictEqual(listing.autoPaused, false);
  assert.strictEqual(listing.lastError, "");
  assert.deepStrictEqual(changes.map((c) => c.action), ["on sale again (stale pause flag cleared)"]);
});

test("THE POINT: once the flag is gone, a pause the owner makes by hand stays", async () => {
  const listing = row({ autoPaused: true, lastError: "paused: the account list is empty" });
  const offer = { offerState: "Active", quantity: 4 };
  await sync(env({ rows: [listing], mp: fakeEldorado(offer) }));
  assert.strictEqual(listing.autoPaused, false);

  // The owner pauses the offer on Eldorado. There is stock, and the sync runs.
  offer.offerState = "Paused";
  const mp = fakeEldorado(offer);
  const changes = await sync(env({ rows: [listing], mp }));
  assert.deepStrictEqual(writes(mp), [], "the owner's pause is not ours to undo");
  assert.strictEqual(offer.offerState, "Paused");
  assert.deepStrictEqual(changes, []);
});

test("a pause of ours is still resumed when stock is back, and still kept while there is none", async () => {
  const back = row({ autoPaused: true, lastError: "paused: no claimable stock" });
  const mpBack = fakeEldorado({ offerState: "Paused", quantity: 4 });
  await sync(env({ rows: [back], mp: mpBack }));
  assert.deepStrictEqual(writes(mpBack), [["resume", "a40cc726"]]);
  assert.strictEqual(back.autoPaused, false);

  const empty = row({ autoPaused: true, lastError: "paused: no claimable stock" });
  const mpEmpty = fakeEldorado({ offerState: "Paused", quantity: 4 });
  await sync(env({ rows: [empty], mp: mpEmpty, stock: 0 }));
  assert.deepStrictEqual(writes(mpEmpty), []);
  assert.strictEqual(empty.autoPaused, true);
  assert.strictEqual(empty.lastError, "paused: no claimable stock");
});

test("an offer on sale with NOTHING behind it is paused, and keeps the flag that brings it back", async () => {
  // A pause of ours that never landed: still Active, and still empty.
  const listing = row({ autoPaused: true, lastError: "paused: no claimable stock" });
  const mp = fakeEldorado({ offerState: "Active", quantity: 4 });
  await sync(env({ rows: [listing], mp, stock: 0 }));

  assert.deepStrictEqual(writes(mp), [["pause", "a40cc726"]]);
  assert.strictEqual(listing.autoPaused, true);
  assert.strictEqual(listing.lastError, "paused: no claimable stock");
});

test("a closed offer keeps its flag: it is not on sale", async () => {
  // The edit took and the resume did not; nothing here says it is live.
  const listing = SOLD_OUT();
  const mp = fakeEldorado({ offerState: "Closed", quantity: 4 }, { resumeTakes: false });
  await capturingErrors(() => sync(env({ rows: [listing], mp })));
  assert.strictEqual(listing.autoPaused, true);
  assert.strictEqual(listing.lastError, "paused: the account list is empty");
});

test("a bulk pack row whose bulk offer is not live keeps its flag", async () => {
  const listing = row({
    autoPaused: true,
    lastError: "paused: no claimable stock",
    bulkOfferId: "BULK1",
    bulkPackSize: 2,
    title: "Overwatch 2 — PACK OF 2 ACCOUNTS",
  });
  const mp = fakeEldorado({ offerState: "Active", quantity: 2 });
  await sync(env({ rows: [listing], mp, bulk: { minQty: 1, state: "paused" } }));
  assert.strictEqual(listing.autoPaused, true);
  assert.strictEqual(listing.saves, 0);
});

test("a note that is not a pause note is left on the row", async () => {
  const listing = row({ autoPaused: true, lastError: "reprice refused: under the category minimum" });
  const mp = fakeEldorado({ offerState: "Active", quantity: 4 });
  await sync(env({ rows: [listing], mp }));
  assert.strictEqual(listing.autoPaused, false);
  assert.strictEqual(listing.lastError, "reprice refused: under the category minimum");
});

test("a dry run reports the stale flag and leaves it", async () => {
  const listing = row({ autoPaused: true, lastError: "paused: the account list is empty" });
  const mp = fakeEldorado({ offerState: "Active", quantity: 4 });
  const changes = await sync(env({ rows: [listing], mp }), true);
  assert.deepStrictEqual(changes.map((c) => c.action), ["on sale again (stale pause flag cleared)"]);
  assert.strictEqual(listing.autoPaused, true);
  assert.strictEqual(listing.saves, 0);
});

test("a save that fails while clearing the flag is logged and does not end the pass", async () => {
  const listing = row({ autoPaused: true, lastError: "paused: the account list is empty" });
  listing.save = async () => {
    throw new Error("mongo hiccup");
  };
  const mp = fakeEldorado({ offerState: "Active", quantity: 2 });
  const { lines } = await capturingErrors(() => sync(env({ rows: [listing], mp })));

  assert.strictEqual(lines.length, 1);
  assert.match(lines[0], /flag clear a40cc726.*mongo hiccup/);
  // The row's quantity is still brought up to date.
  assert.deepStrictEqual(writes(mp), [["quantity", "a40cc726", 4]]);
});

/* ------------------- the push after every delivery ---------------------- */

// An account-listing order pushed the new count to Eldorado after EVERY
// delivery, although Eldorado takes a sold unit off its own count — the pushes
// that used the quota up. The push is skipped when Eldorado already says the
// offer is on sale at exactly our count, and only then.

function deliveryEnv({ listing, mp, left }) {
  const supplied = {
    burned: [],
    async claimForListing(_l, want) {
      return [{ ledgerId: "LED1", login: "supplied_one", password: "pw1" }].slice(0, want);
    },
    async deliveryText(p) {
      return "Login: " + p.login;
    },
    async markDelivered(ids) {
      supplied.burned.push(...ids);
      return ids.length;
    },
    async stockFor() {
      if (left instanceof Error) throw left;
      return left;
    },
  };
  const e = env({ rows: [listing], mp });
  e.stubs["../models/MarketplaceListing"].findOne = async () => listing;
  e.stubs["../models/AccountOffer"] = {
    findById: () => ({ lean: async () => ({ title: "Fresh drops", autoDeliver: true }) }),
  };
  e.stubs["../utils/suppliedStock"] = supplied;
  return { ...e, supplied };
}

function deliveringEldorado(offer, opts = {}) {
  const mp = fakeEldorado(offer, opts);
  mp.sent = [];
  mp.marked = [];
  mp.eldoradoSendOrderMessage = async (order, text) => {
    mp.sent.push(text);
  };
  mp.eldoradoMarkDelivered = async (orderId) => {
    mp.marked.push(orderId);
  };
  if (opts.readFails) {
    mp.eldoradoOffer = async (id) => {
      mp.calls.push(["read", id]);
      throw new Error("Eldorado offer failed (HTTP 502)");
    };
  }
  return mp;
}

const deliver = (e) =>
  withStubbed("../utils/eldoradoFulfiller", e.stubs, (f) =>
    f.deliverOrder({ id: "ord-1", offerId: "a40cc726", purchaseQuantity: 1 }, { dryRun: false }),
  );

// The order itself went out whole, whatever became of the quantity afterwards.
function assertDelivered(out, mp, e, listing) {
  assert.strictEqual(out.delivered, 1);
  assert.deepStrictEqual(mp.sent, ["Login: supplied_one"]);
  assert.deepStrictEqual(mp.marked, ["ord-1"]);
  assert.deepStrictEqual(e.supplied.burned, ["LED1"]);
  assert.strictEqual(listing.units.length, 1);
  assert.strictEqual(listing.units[0].orderId, "ord-1");
}

test("after a delivery, no quantity push when Eldorado already shows our count on a live offer", async () => {
  // 5 were advertised, one sold: Eldorado says 4 by itself, and we hold 4.
  const listing = row({});
  const mp = deliveringEldorado({ offerState: "Active", quantity: 4 });
  const e = deliveryEnv({ listing, mp, left: 4 });
  const out = await deliver(e);

  assertDelivered(out, mp, e, listing);
  assert.deepStrictEqual(writes(mp), [], "nothing is spent on the quota");
  assert.deepStrictEqual(mp.calls, [["read", "a40cc726"]]);
});

test("after a delivery, a count that differs is still pushed", async () => {
  const listing = row({});
  const mp = deliveringEldorado({ offerState: "Active", quantity: 6 });
  const e = deliveryEnv({ listing, mp, left: 4 });
  const out = await deliver(e);

  assertDelivered(out, mp, e, listing);
  assert.deepStrictEqual(writes(mp), [["quantity", "a40cc726", 4]]);
});

test("after a delivery, an Eldorado read that fails pushes as before", async () => {
  const listing = row({});
  const mp = deliveringEldorado({ offerState: "Active", quantity: 4 }, { readFails: true });
  const e = deliveryEnv({ listing, mp, left: 4 });
  const out = await deliver(e);

  assertDelivered(out, mp, e, listing);
  assert.deepStrictEqual(writes(mp), [["quantity", "a40cc726", 4]]);
});

test("after a delivery, an offer that is not on sale is pushed as before, even at the same count", async () => {
  for (const offerState of ["Closed", "Paused"]) {
    const listing = row({});
    const mp = deliveringEldorado({ offerState, quantity: 4 });
    const e = deliveryEnv({ listing, mp, left: 4 });
    const out = await deliver(e);

    assertDelivered(out, mp, e, listing);
    assert.deepStrictEqual(writes(mp), [["quantity", "a40cc726", 4]], offerState);
  }
});

test("after a delivery, a refused push is logged and the order is still delivered", async () => {
  const listing = row({});
  const mp = deliveringEldorado({ offerState: "Active", quantity: 6 }, { quantityFails: QUOTA });
  const e = deliveryEnv({ listing, mp, left: 4 });
  const { out, lines } = await capturingErrors(() => deliver(e));

  assertDelivered(out, mp, e, listing);
  assert.strictEqual(lines.length, 1);
  assert.match(lines[0], /eldorado post-delivery quantity:.*HTTP 429/);
});

test("after the LAST account, the offer is paused and flagged exactly as before — no read, no push", async () => {
  const listing = row({});
  const mp = deliveringEldorado({ offerState: "Active", quantity: 1 });
  const e = deliveryEnv({ listing, mp, left: 0 });
  const out = await deliver(e);

  assertDelivered(out, mp, e, listing);
  assert.deepStrictEqual(mp.calls, [["pause", "a40cc726"]]);
  assert.strictEqual(listing.autoPaused, true);
  assert.strictEqual(listing.lastError, "paused: the account list is empty");
});

test("after a delivery, a count we could not read from our own ledger touches nothing on Eldorado", async () => {
  const listing = row({});
  const mp = deliveringEldorado({ offerState: "Active", quantity: 4 });
  const e = deliveryEnv({ listing, mp, left: new Error("mongo hiccup") });
  const { out } = await capturingErrors(() => deliver(e));

  assertDelivered(out, mp, e, listing);
  assert.deepStrictEqual(mp.calls, []);
});
