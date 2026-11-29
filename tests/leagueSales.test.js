process.env.SESSION_SECRET ||= "league-test-session";
process.env.CRED_SECRET ||= "league-test-credential";
const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const { encrypt } = require("../utils/secretBox");
const Account = require("../models/LeagueAccount");
const Listing = require("../models/LeagueListing");
const Operation = require("../models/LeagueSalesOperation");
const Sale = require("../models/LeagueSale");
const { createService } = require("../utils/leagueSales");
const { passwordFromPool } = require("../utils/leagueMailbox");
const { publishingBlockers, productOf } = require("../utils/leagueProduct");

let db, service, offers, orders, calls, settings, seq;
function copy(value) {
  return structuredClone(value);
}
function mailPassword(email) {
  return "Original-Mail-" + email;
}
function gamePassword(name) {
  return "Game-Password-" + name;
}
const fake = {
  epicPermission: async () => ({ canSell: settings.permission !== false }),
  uploadImage: async () => ({
    largeImage: "league.jpg",
    smallImage: "league-small.jpg",
  }),
  offerUrl: (id) =>
    "https://www.eldorado.gg/league-of-legends-accounts-for-sale/oa/" + id,
  async createAccountOffer(dto) {
    calls.creates++;
    if (settings.rejectCreate)
      throw Object.assign(new Error("raw-secret-body"), { status: 400 });
    const id = "offer-" + ++seq;
    if (!settings.noCreate)
      offers.set(id, {
        id,
        title: dto.title,
        description: dto.description,
        price: dto.priceUsd,
        state: "Active",
        section: copy(dto.section),
        entries: dto.entries.map((e) => ({ ...copy(e), id: "entry-" + ++seq })),
      });
    if (settings.mutateCreated) settings.mutateCreated(offers.get(id));
    if (settings.timeoutCreate)
      throw new Error("socket reset with private secret");
    return { id: settings.noId ? "" : id };
  },
  async updateAccountOffer(id, dto) {
    calls.updates++;
    const offer = offers.get(id);
    assert.equal(
      offer.state,
      "Paused",
      "stock is frozen before the complete-vault rewrite",
    );
    offer.entries = dto.entries.map((e) => ({
      ...copy(e),
      id: e.id || "entry-" + ++seq,
    }));
    offer.price = dto.priceUsd;
    offer.title = dto.title;
    if (settings.timeoutUpdate) throw new Error("response lost");
  },
  async getAccountOffer(id) {
    const offer = offers.get(id);
    if (!offer) throw Object.assign(new Error("missing"), { status: 404 });
    return {
      offerTitle: offer.title,
      description: offer.description,
      quantity: offer.entries.length + (settings.quantityDelta || 0),
      offerState: offer.state,
      pricePerUnit: {
        amount: settings.currency === "JPY" ? 150 : offer.price,
        currency: settings.currency || "USD",
      },
      mainOfferImage: { largeImage: "league.jpg" },
    };
  },
  getAccountEntries: async (id) => copy(offers.get(id).entries),
  async pauseAccountOffer(id) {
    calls.pauses++;
    offers.get(id).state = "Paused";
    if (settings.onPause) await settings.onPause(id);
  },
  async resumeAccountOffer(id) {
    calls.resumes++;
    offers.get(id).state = "Active";
  },
  myAccountOffers: async () =>
    [...offers.values()].map((o) => ({ id: o.id, offerTitle: o.title })),
  ordersInStates: async () => orders.map((o) => o.order),
  orderAccountDetails: async (id) =>
    copy(orders.find((o) => o.order.id === id)?.entries || []),
};
function makeService(overrides = {}) {
  return createService({
    eld: fake,
    outlook: {
      checkInbox: async () => ({
        status: "live",
        uses: settings.uses || ["riot"],
      }),
    },
    originalPassword: async (email) => mailPassword(email),
    ...overrides,
  });
}
async function account(name = "trial", extra = {}) {
  return Account.create({
    localId: "local-" + name,
    loginKey: name,
    accountName: name,
    password: encrypt(gamePassword(name)),
    email: encrypt(name + "@outlook.com"),
    requestedServer: "JP1",
    requestedCountry: "JP",
    proxyCountry: "JP",
    country: "FR",
    gameServer: "EUW1",
    gameInitialized: true,
    gameInitializedAt: new Date(),
    regionCheckedAt: new Date(),
    loginVerifiedAt: new Date(),
    emailVerified: true,
    level: 1,
    rank: "Unranked",
    previousRank: "Unranked",
    rankedReady: false,
    tutorialCompleted: false,
    tutorialStarted: true,
    championCount: 0,
    skinCount: 0,
    blueEssence: 0,
    riotPoints: 0,
    inventoryCheckedAt: new Date(),
    inventoryEvidence: "Observed the native client inventory",
    signedUpAt: new Date(),
    stage: "stock",
    ...extra,
  });
}
function publish(accounts, key = "request-one", priceUsd = 1) {
  return service.publish(
    {
      accountIds: accounts.map((a) => String(a._id)),
      requestKey: key,
      priceUsd,
    },
    "test",
  );
}
async function buy(id, login, { details = true, quantity = 1 } = {}) {
  const offer = offers.get(id);
  const at = offer.entries.findIndex((e) => e.accountLogin === login);
  assert.ok(at >= 0);
  const [entry] = offer.entries.splice(at, 1);
  const order = {
    id: "order-" + ++seq,
    offerId: id,
    purchaseQuantity: quantity,
    createdDate: new Date().toISOString(),
    state: { state: "Delivered" },
  };
  orders.push({ order, entries: details ? [entry] : [] });
  return order;
}
test.before(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri());
  await Promise.all([
    Account.init(),
    Listing.init(),
    Operation.init(),
    Sale.init(),
  ]);
});
test.after(async () => {
  await mongoose.disconnect();
  await db.stop();
});
test.beforeEach(async () => {
  for (const name of [
    "leagueaccounts",
    "leaguelistings",
    "leaguesalesoperations",
    "leaguesales",
    "valorantaccounts",
    "steamaccounts",
    "epicaccounts",
    "buyermailsessions",
    "leaguesignupjobs",
  ])
    await mongoose.connection.db.collection(name).deleteMany({});
  offers = new Map();
  orders = [];
  calls = { creates: 0, updates: 0, pauses: 0, resumes: 0 };
  settings = {};
  seq = 0;
  service = makeService();
});

test("original mailbox lookup preserves passwords and rejects missing, duplicate and foreign-provider addresses", () => {
  const source =
    "  TRIAL@outlook.com | pass with spaces |token|client\nother@outlook.com:other:token:client";
  assert.equal(
    passwordFromPool(source, "trial@outlook.com"),
    " pass with spaces ",
  );
  assert.equal(passwordFromPool(source, "other@outlook.com"), "other");
  for (const candidate of [
    source + "\ntrial@outlook.com|second|token|client",
    "trial@outlook.com||token|client",
    "trial@outlook.com|short",
  ])
    assert.throws(
      () => passwordFromPool(candidate, "trial@outlook.com"),
      /unavailable/,
    );
  assert.throws(
    () =>
      passwordFromPool(
        "trial@elsewhere.com|pass|token|client",
        "trial@elsewhere.com",
      ),
    /unavailable/,
  );
});
test("only actual verified server and known exact inventory enter the supported eleven-attribute DTO", async () => {
  const a = await account();
  const dto = productOf(a.toObject());
  assert.equal(dto.section.tradeEnvironmentId, "2");
  assert.equal(dto.section.offerAttributes.length, 11);
  assert.equal(dto.product.gameServer, "EUW1");
  assert.ok(!dto.section.offerAttributes.some((a) => /level/.test(a.id)));
  for (const change of [
    { skinCount: null },
    { championCount: null },
    { blueEssence: null },
    { riotPoints: null },
    { gameInitialized: false },
    { gameServer: "RU" },
    { tutorialCompleted: null },
    { previousRank: "Unknown" },
  ])
    assert.ok(publishingBlockers({ ...a.toObject(), ...change }).length);
  await Account.updateOne({ _id: a._id }, { $set: { skinCount: null } });
  await assert.rejects(publish([a]), /skinCount/);
  assert.equal(calls.creates, 0);
  assert.equal((await Account.findById(a._id)).stage, "stock");
});
test("a verified account publishes original mail credentials and public/durable projections omit every secret", async () => {
  const a = await account();
  const op = await publish([a]);
  assert.equal(op.state, "confirmed");
  const offer = [...offers.values()][0],
    entry = offer.entries[0];
  assert.equal(entry.emailPassword, mailPassword("trial@outlook.com"));
  assert.equal(entry.accountPassword, gamePassword("trial"));
  assert.equal(entry.emailProviderUrl, "https://outlook.live.com/mail/");
  assert.match(offer.description, /Tutorial was launched and exited/);
  assert.match(offer.title, /EUW1.*Level 1.*Tutorial Incomplete/);
  assert.equal((await Account.findById(a._id)).stage, "listed");
  const projected = JSON.stringify(await service.overview());
  const durable = JSON.stringify({
    ops: await Operation.find({}).lean(),
    listings: await Listing.find({}).lean(),
    sales: await Sale.find({}).lean(),
  });
  for (const data of [projected, durable])
    for (const value of [
      gamePassword("trial"),
      mailPassword("trial@outlook.com"),
      "trial@outlook.com",
    ])
      assert.ok(!data.includes(value));
});
test("permission, shared inbox, missing original password and cross-product ownership fail before reservation", async () => {
  const a = await account();
  settings.permission = false;
  await assert.rejects(publish([a]), /access/);
  settings.permission = true;
  settings.uses = ["riot", "steam"];
  await assert.rejects(publish([a]), /dedicated/);
  settings.uses = ["riot"];
  const broken = makeService({
    originalPassword: async () => {
      throw Error("raw private content");
    },
  });
  await assert.rejects(
    broken.publish({
      accountIds: [String(a._id)],
      requestKey: "missing-pass",
      priceUsd: 1,
    }),
    (error) => error.safe && !error.message.includes("raw private"),
  );
  await mongoose.connection.db
    .collection("epicaccounts")
    .insertOne({ email: encrypt("trial@outlook.com") });
  await assert.rejects(publish([a]), /another inventory/);
  assert.equal((await Account.findById(a._id)).stage, "stock");
  assert.equal(calls.creates, 0);
});
test("same request is idempotent and competing processes can reserve an identity only once", async () => {
  const a = await account();
  const input = {
    accountIds: [String(a._id)],
    requestKey: "same-request",
    priceUsd: 1,
  };
  const [one, two] = await Promise.all([
    service.publish(input),
    makeService().publish(input),
  ]);
  assert.equal(one.id, two.id);
  await service.sync();
  assert.equal(calls.creates, 1);
  await assert.rejects(
    makeService().publish({ ...input, requestKey: "different-request" }),
    /Account is listed|Account is listing/,
  );
  const b = await account("other");
  await assert.rejects(
    service.publish({ ...input, accountIds: [String(b._id)] }),
    /different accounts/,
  );
});
test("accepted create with lost response stays reserved and recovers by exact stock evidence without duplicate create", async () => {
  const a = await account();
  settings.timeoutCreate = true;
  const op = await publish([a]);
  assert.equal(op.state, "unknown");
  assert.equal((await Account.findById(a._id)).stage, "listing");
  assert.equal((await publish([a])).id, op.id);
  assert.equal(calls.creates, 1);
  settings.timeoutCreate = false;
  await service.sync();
  assert.equal((await Operation.findById(op.id)).state, "confirmed");
  assert.equal(calls.creates, 1);
  assert.equal((await Account.findById(a._id)).stage, "listed");
});
test("unaccepted transport timeout never releases its identity or blindly retries a create", async () => {
  const a = await account();
  settings.timeoutCreate = true;
  settings.noCreate = true;
  const op = await publish([a]);
  await service.sync();
  assert.equal((await Operation.findById(op.id)).state, "unknown");
  assert.equal((await Account.findById(a._id)).stage, "listing");
  assert.equal(calls.creates, 1);
  await assert.rejects(publish([a], "other-request"), /Account is listing/);
  assert.equal(calls.creates, 1);
});
test("definite rejection releases only its own reservation", async () => {
  const a = await account(),
    b = await account("other");
  settings.rejectCreate = true;
  await assert.rejects(publish([a]), /rejected/);
  assert.equal((await Account.findById(a._id)).stage, "stock");
  assert.equal((await Account.findById(b._id)).stage, "stock");
  assert.equal((await Operation.findOne()).state, "rejected");
});
test("append freezes the offer, preserves manual price, and never reinserts an account sold just before pause", async () => {
  const a = await account();
  await publish([a]);
  const id = [...offers.keys()][0];
  offers.get(id).price = 4.99;
  const b = await account("next");
  settings.onPause = async () => {
    await buy(id, "trial");
    settings.onPause = null;
  };
  const op = await publish([b], "append-request", 1);
  assert.equal(op.state, "confirmed");
  assert.deepEqual(
    offers.get(id).entries.map((e) => e.accountLogin),
    ["next"],
  );
  assert.equal(offers.get(id).price, 4.99);
  assert.equal((await Account.findById(a._id)).stage, "sold");
  assert.equal(calls.creates, 1);
  assert.equal(calls.pauses, 1);
  assert.equal(calls.resumes, 1);
});
test("owner-paused offer stays paused when exact additional stock is confirmed", async () => {
  await publish([await account()]);
  const id = [...offers.keys()][0];
  offers.get(id).state = "Paused";
  await publish([await account("next")], "append-request");
  assert.equal(offers.get(id).state, "Paused");
  assert.equal(calls.resumes, 0);
});
test("accepted append with lost response keeps ownership and resumes only after exact reconciliation", async () => {
  await publish([await account()]);
  const b = await account("next");
  settings.timeoutUpdate = true;
  const op = await publish([b], "append-request");
  assert.equal(op.state, "unknown");
  assert.equal((await Account.findById(b._id)).stage, "listing");
  settings.timeoutUpdate = false;
  await service.sync();
  assert.equal((await Operation.findById(op.id)).state, "confirmed");
  assert.equal(calls.updates, 1);
  assert.equal(offers.get([...offers.keys()][0]).state, "Active");
});
test("wrong or omitted remote mailbox details cannot confirm an unsold unit", async () => {
  const a = await account();
  settings.mutateCreated = (o) => {
    o.entries[0].emailPassword = "wrong";
  };
  const op = await publish([a]);
  assert.equal(op.state, "unknown");
  assert.equal((await Account.findById(a._id)).stage, "listing");
  assert.equal(
    [...offers.values()][0].state,
    "Paused",
    "a known bad new vault cannot remain on sale",
  );
  await service.sync();
  assert.equal((await Operation.findById(op.id)).state, "unknown");
});
test("a sold entry with bad mailbox delivery remains visibly held for attention on every sync", async () => {
  const a = await account();
  await publish([a]);
  const id = [...offers.keys()][0];
  offers.get(id).entries[0].emailPassword = "wrong";
  await buy(id, "trial");
  await service.sync();
  await service.sync();
  assert.equal((await Account.findById(a._id)).stage, "sold");
  assert.equal((await Sale.findOne()).needsAttention, true);
  assert.equal((await Listing.findOne()).status, "attention");
  assert.match((await Listing.findOne()).lastError, /mailbox|sale/);
  assert.equal((await service.overview()).sales[0].needsAttention, true);
});
test("bad credentials in an existing unsold vault pause it, block append, and leave the new account free", async () => {
  const a = await account();
  await publish([a]);
  const id = [...offers.keys()][0];
  offers.get(id).entries[0].emailPassword = "wrong";
  const b = await account("next");
  await assert.rejects(
    publish([b], "append-request"),
    /credentials need attention/,
  );
  assert.equal((await Account.findById(b._id)).stage, "stock");
  assert.equal(calls.updates, 0);
  assert.equal(offers.get(id).state, "Paused");
  await service.sync();
  assert.equal((await Listing.findOne()).status, "attention");
  assert.equal(offers.get(id).state, "Paused");
});
test("periodic reconciliation pauses a known bad owned vault without an admin publication request", async () => {
  await publish([await account()]);
  const id = [...offers.keys()][0];
  offers.get(id).entries[0].emailPassword = "wrong";
  await service.sync();
  assert.equal(offers.get(id).state, "Paused");
  assert.equal((await Listing.findOne()).status, "attention");
});
test("a crash during an invalid-vault pause leaves a recoverable durable guard", async () => {
  await publish([await account()]);
  const listing = await Listing.findOne();
  await Listing.updateOne(
    { _id: listing._id },
    {
      $set: {
        activeOperationId: "audit-crashed",
        auditPauseUntil: new Date(Date.now() - 1000),
      },
    },
  );
  await service.sync();
  assert.equal((await Listing.findById(listing._id)).activeOperationId, "");
  assert.equal(offers.get(listing.externalId).state, "Paused");
});
test("quantity mismatch prevents complete-stock append and returns only the unsubmitted account", async () => {
  await publish([await account()]);
  const b = await account("next");
  settings.quantityDelta = 1;
  await assert.rejects(
    publish([b], "append-request"),
    /incomplete|inconsistent/,
  );
  assert.equal(calls.updates, 0);
  assert.equal((await Account.findById(b._id)).stage, "stock");
  assert.equal(
    (await Account.findOne({ accountName: "trial" })).stage,
    "listed",
  );
});
test("missing stock without exact order entries remains reserved; quantity alone never guesses a sale", async () => {
  const a = await account();
  await publish([a]);
  const id = [...offers.keys()][0];
  await buy(id, "trial", { details: false });
  await service.sync();
  assert.equal((await Account.findById(a._id)).stage, "listed");
  assert.equal(await Sale.countDocuments(), 0);
  assert.equal((await Listing.findOne()).status, "attention");
});
test("multi-unit order requires all exact delivered identities", async () => {
  const a = await account(),
    b = await account("next");
  await publish([a, b]);
  const id = [...offers.keys()][0];
  await buy(id, "trial", { quantity: 2 });
  await service.sync();
  assert.equal(await Sale.countDocuments(), 0);
  assert.equal((await Account.findById(a._id)).stage, "listed");
});
test("sale application resumes after a crash between the sale ledger and account update; refunds never restore stock", async () => {
  const a = await account();
  await publish([a]);
  const listing = await Listing.findOne();
  const order = await buy(listing.externalId, "trial");
  await Sale.create({
    orderId: order.id,
    listingId: listing._id,
    accountIds: [a._id],
    soldAt: new Date(order.createdDate),
  });
  await service.sync();
  assert.equal((await Account.findById(a._id)).stage, "sold");
  assert.ok((await Sale.findOne()).appliedAt);
  order.state.state = "Canceled";
  await service.sync();
  assert.equal((await Account.findById(a._id)).stage, "sold");
  assert.equal((await Sale.findOne()).needsAttention, true);
});
test("confirmed operation left owning a lock after a crash is finalized without a second upload", async () => {
  const a = await account();
  const op = await publish([a]);
  await Listing.updateOne(
    { _id: op.listingId },
    { $set: { activeOperationId: op.id } },
  );
  await service.sync();
  assert.equal((await Listing.findById(op.listingId)).activeOperationId, "");
  assert.equal(calls.creates, 1);
  assert.equal(calls.updates, 0);
});
test("non-USD readback preserves USD metadata and refuses a repricing append", async () => {
  const a = await account();
  settings.currency = "JPY";
  const op = await publish([a]);
  assert.equal(op.state, "confirmed");
  assert.equal((await Listing.findOne()).priceUsd, 1);
  assert.equal((await Account.findById(a._id)).priceUsd, 1);
  const b = await account("next");
  await assert.rejects(publish([b], "append-request"), /USD price/);
  assert.equal(calls.updates, 0);
  assert.equal((await Account.findById(b._id)).stage, "stock");
});
test("an existing untracked regional offer, even empty, prevents a duplicate create", async () => {
  const a = await account();
  offers.set("manual", {
    id: "manual",
    title: "Owner custom title",
    description: "Manual",
    price: 1,
    state: "Paused",
    section: {},
    entries: [],
  });
  const source = fake.myAccountOffers;
  fake.myAccountOffers = async () => [
    {
      id: "manual",
      offerTitle: "Owner custom title",
      tradeEnvironmentValues: [{ id: "2" }],
    },
  ];
  try {
    await assert.rejects(publish([a]), /untracked/);
    assert.equal(calls.creates, 0);
    assert.equal((await Account.findById(a._id)).stage, "stock");
  } finally {
    fake.myAccountOffers = source;
  }
});
test("valid decimal cents are accepted and a fraction of a cent is rejected", async () => {
  const a = await account();
  await assert.rejects(publish([a], "fractional", 0.291), /two decimals/);
  assert.equal((await publish([a], "valid-cents", 0.29)).state, "confirmed");
  assert.equal([...offers.values()][0].price, 0.29);
});
test("two reconciliation processes cannot resume the same uncertain append twice", async () => {
  await publish([await account()]);
  const b = await account("next");
  settings.timeoutUpdate = true;
  const op = await publish([b], "append-request");
  settings.timeoutUpdate = false;
  await Promise.all([service.sync(), makeService().sync()]);
  assert.equal((await Operation.findById(op.id)).state, "confirmed");
  assert.equal(calls.resumes, 1);
  assert.equal((await Listing.findOne()).activeOperationId, "");
});
test("interrupted old preparation is released by state CAS without sending any credentials", async () => {
  const a = await account();
  const product = productOf(a.toObject());
  const listing = await Listing.create({
    ...product,
    title: "Test title",
    description: "Test description",
    priceUsd: 1,
    activeOperationId: "old-operation",
  });
  await Operation.create({
    _id: "old-operation",
    requestKey: "old-request",
    listingId: listing._id,
    accountIds: [a._id],
    state: "prepared",
  });
  await Operation.collection.updateOne(
    { _id: "old-operation" },
    { $set: { updatedAt: new Date(Date.now() - 20 * 60000) } },
  );
  await Account.updateOne(
    { _id: a._id },
    {
      $set: {
        stage: "listing",
        listingId: String(listing._id),
        saleOperationId: "old-operation",
      },
    },
  );
  await service.sync();
  assert.equal((await Account.findById(a._id)).stage, "stock");
  assert.equal((await Operation.findById("old-operation")).state, "rejected");
  assert.equal(calls.creates, 0);
});
