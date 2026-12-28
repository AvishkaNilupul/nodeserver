// JavaScript, Nexon Studio tests, Node.js 20, MapleStory Global.
"use strict";
const { fetch } = globalThis;
const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const mongoose = require("mongoose");
const express = require("express");
const { MongoMemoryServer } = require("mongodb-memory-server");
process.env.CRED_SECRET = "test-nexon-only";
process.env.PUBLIC_BASE_URL = "https://viewer.invalid";
const { encrypt } = require("../utils/secretBox");
const sales = require("../utils/nexonSales");
const eld = require("../utils/eldoradoAccountOffers");
const Account = require("../models/NexonAccount");
const Session = require("../models/BuyerMailSession");
const Listing = require("../models/NexonListing");
const studio = require("../utils/nexonStudio");
const mail = require("../utils/nexonBuyerMail");
const buyer = require("../routes/buyerMailRoutes");
const worker = require("../utils/buyerSessionWatcher");
const local = require("../tools/nexon-studio/server.cjs");
let db, app, base;
const originalMail = studio.mail;
test.before(async () => {
  db = await MongoMemoryServer.create();
  await mongoose.connect(db.getUri("nexon-sales-test"));
  const server = express();
  server.use(express.urlencoded({ extended: false }), buyer);
  app = server.listen(0, "127.0.0.1");
  await once(app, "listening");
  base = "http://127.0.0.1:" + app.address().port;
});
test.after(async () => {
  app?.closeAllConnections();
  app?.close();
  await mongoose.disconnect();
  await db?.stop();
});
test.beforeEach(async () => {
  studio.mail = originalMail;
  await Promise.all([
    Account.deleteMany({}),
    Listing.deleteMany({}),
    Session.deleteMany({}),
  ]);
});
function fixture(key = "maple-na") {
  const profile = sales.PROFILES[key],
    offerId = key === "maple-na" ? "offer" : "level-offer";
  const orders = [],
    details = {},
    offers = [];
  let stock = [],
    writes = 0,
    state = "Active";
  function save(opts) {
    writes++;
    const dto = eld.offerDto(opts);
    assert.equal(dto.details.hasOriginalEmail, false);
    assert.equal(dto.augmentedGame.gameId, "120");
    assert.equal(dto.augmentedGame.tradeEnvironmentId, "0");
    assert.equal(dto.details.guaranteedDeliveryTime, "Instant");
    assert.equal(dto.details.pricing.pricePerUnit.amount, profile.price);
    stock = dto.accountDeliveryDetails.map((e, i) =>
      eld.fromEntry({ ...e, id: "entry" + i }),
    );
  }
  const offer = () => ({
    id: offerId,
    category: "Account",
    gameId: "120",
    tradeEnvironmentValues: [{ id: "0" }],
    offerTitle: profile.title,
    description: profile.description,
    pricePerUnit: { currency: "USD", amount: profile.price },
    guaranteedDeliveryTime: "Instant",
    hasOriginalEmail: false,
    quantity: stock.length,
    offerState: state,
  });
  const api = {
    offerDto: eld.offerDto,
    offerUrl: eld.offerUrl,
    myAccountOffers: async () => offers,
    epicPermission: async () => ({ canSell: true }),
    uploadImage: async () => ({ largeImage: "cover.jpg" }),
    createAccountOffer: async (opts) => {
      save(opts);
      offers.push(offer());
      return { id: offerId };
    },
    updateAccountOffer: async (id, opts) => {
      assert.equal(id, offerId);
      assert.equal(stock.length, 0);
      save(opts);
    },
    getAccountEntries: async () => stock,
    getAccountOffer: async () => offer(),
    ordersInStates: async () => orders,
    orderAccountDetails: async (id) => details[id],
    resumeAccountOffer: async () => {
      state = "Active";
    },
    pauseAccountOffer: async () => {
      state = "Paused";
    },
  };
  const service = sales.createService({ key, eld: api, inbox: async () => [] });
  function sell(count = 1) {
    const id = "order" + orders.length;
    const o = {
      id,
      offerId,
      state: { state: "Delivered" },
      purchaseQuantity: count,
      createdDate: new Date().toISOString(),
    };
    orders.push(o);
    details[id] = stock.splice(0, count);
    if (!stock.length) state = "Closed";
    return o;
  }
  return {
    api,
    service,
    offers,
    orders,
    details,
    sell,
    get writes() {
      return writes;
    },
    get stock() {
      return stock;
    },
  };
}
async function create(i = 1, over = {}) {
  const a = await Account.create({
    email: "acct" + i + "@example.invalid",
    password: encrypt("game-fixture-" + i),
    signupJobId: new mongoose.Types.ObjectId().toString(),
    nexonTag: "Fixture#000" + i,
    country: "US",
    freshLoginVerifiedAt: new Date(),
    emailVerifiedAt: new Date(),
    ...over,
  });
  return String(a._id);
}
const queue = (ids) => ({ op: "queue", ids, limitedMail: true, price: 1.79 });
async function publish(f, ids) {
  await f.service.action(queue(ids));
  assert.equal(await f.service.tick(), "");
}
const login = (e) =>
  fetch(base + "/mail/login", {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({
      email: e.emailLogin,
      password: e.emailPassword,
    }),
  });
const visit = (cookie, route = "/mail/inbox") =>
  fetch(base + route, { redirect: "manual", headers: { cookie } });
function message(at, body, from = "noreply@nexon.com") {
  return {
    from: { emailAddress: { address: from } },
    subject: "Account Verification",
    body,
    receivedDateTime: new Date(at).toISOString(),
    codes: ["never-return-raw-properties"],
  };
}

test("selected US verified stock only, no mint on preflight or invalid input", async () => {
  const f = fixture();
  const id = await create();
  assert.equal((await f.service.action({ op: "check", ids: [id] })).checked, 1);
  assert.equal(await Session.countDocuments(), 0);
  for (const ids of [
    [],
    [id, id],
    ["junk"],
    [await create(2, { country: "GB" })],
    [await create(3, { freshLoginVerifiedAt: null })],
    [await create(4, { password: "raw" })],
  ])
    await assert.rejects(f.service.action(queue(ids)));
  await assert.rejects(
    f.service.action({ ...queue([id]), limitedMail: false }),
    /confirm_price/,
  );
  await assert.rejects(
    f.service.action({ ...queue([id]), price: 1.59 }),
    /confirm_price/,
  );
  await assert.rejects(
    sales
      .createService({
        inbox: async () => {
          throw Error("sensitive");
        },
      })
      .action(queue([id])),
    /exclusive_mail/,
  );
  await Session.create({
    inboxAddress: "acct1@example.invalid",
    passwordHash: "test",
    kind: "steam",
    expiresAt: new Date(Date.now() + 60000),
  });
  await assert.rejects(f.service.action(queue([id])), /existing_mail_session/);
  assert.equal(f.writes, 0);
  assert.deepEqual(local.action("POST", "/api/nexon/sales"), ["sales"]);
  assert.equal(local.action("GET", "/api/nexon/sales"), null);
});
test("full two-unit offer, paid order, protected mail viewer, cancellation and expiry", async () => {
  const f = fixture(),
    ids = [await create(), await create(2)];
  await publish(f, ids);
  const e = f.stock[0];
  assert.equal(e.accountPassword, "game-fixture-1");
  assert.notEqual(e.accountPassword, e.emailPassword);
  assert.equal(e.emailProviderUrl, "https://viewer.invalid/mail/");
  assert.equal((await login(e)).status, 409);
  await assert.rejects(studio.credentials(ids[0]), /reserved/);
  const before = await Session.findOne({ inboxAddress: e.emailLogin });
  assert.equal(before.isLive(), false);
  assert.equal(before.passwordEnc, "");
  assert.equal((await worker.sweepLiveSessions()).checked, 0);
  const o = f.sell();
  assert.equal(await f.service.tick(), "");
  const row = await Session.findById(before._id);
  assert.equal(row.isLive(), true);
  assert.equal(row.expiresAt - row.soldAt, 7 * 86400000);
  assert.equal(row.isLive(row.expiresAt), false);
  assert.equal(
    (await Session.findOne({ inboxAddress: f.stock[0].emailLogin })).isLive(),
    false,
  );
  assert.equal((await visit("redeemer_mail_sid=" + row._id)).status, 302);
  const response = await login(e);
  assert.equal(response.status, 302);
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const at = +row.soldAt;
  let checks = 0;
  studio.mail = async (path, body) => {
    if (path === "/api/nexon/owner") {
      checks++;
      assert.equal(body.email, e.emailLogin);
      return { ok: true, status: "ok" };
    }
    return {
      ok: true,
      messages: [
        message(at, "New code <ok>"),
        message(at - 1, "old-code"),
        message(at, "other-store", "mail@steampowered.com"),
        message(at, "bad-domain", "noreply@nexon.com.invalid"),
        message(at, "wrong-sender", "support@nexon.com"),
        message(at + 86400000, "future-mail"),
      ],
    };
  };
  const inbox = await visit(cookie);
  assert.equal(inbox.status, 200);
  const html = await inbox.text();
  assert.match(html, /New code &lt;ok&gt;/);
  assert.match(html, /Nexon Account Settings/);
  assert.doesNotMatch(
    html,
    /old-code|other-store|bad-domain|wrong-sender|future-mail|never-return/,
  );
  assert.equal(checks, 2);
  assert.equal((await visit(cookie, "/mail/message/guessed")).status, 302);
  assert.equal((await visit(cookie + "x")).status, 302);
  studio.mail = async (path) =>
    path.includes("owner")
      ? { ok: true, status: ++checks === 4 ? "fail" : "ok" }
      : { ok: true, messages: [message(at, "private-mail")] };
  const denied = await (await visit(cookie)).text();
  assert.doesNotMatch(denied, /private-mail/);
  assert.match(denied, /unavailable/);
  const view = JSON.stringify(await f.service.overview());
  for (const value of [
    e.accountPassword,
    e.emailPassword,
    row.passwordHash,
    String(row._id),
  ])
    assert.ok(!view.includes(value));
  o.state.state = "Canceled";
  await f.service.action({ op: "sync" });
  assert.equal(await f.service.tick(), "order_needs_review");
  assert.equal((await visit(cookie)).status, 302);
  assert.equal((await Session.findById(row._id)).revokedReason, "refunded");
  await assert.rejects(f.service.action(queue([ids[0]])), /already_reserved/);
});
test("only one concurrent publication, uncertain create recovers without reposting", async () => {
  const f = fixture(),
    id = await create();
  const result = await Promise.allSettled([
    f.service.action(queue([id])),
    f.service.action(queue([id])),
  ]);
  assert.equal(result.filter((r) => r.status === "fulfilled").length, 1);
  const send = f.api.createAccountOffer;
  f.api.createAccountOffer = async (opts) => {
    await send(opts);
    throw Error("raw upstream secret");
  };
  await Promise.all([f.service.tick(), f.service.tick()]);
  assert.equal(f.writes, 1);
  assert.equal((await f.service.overview()).issue, "publication_uncertain");
  assert.equal(await f.service.tick(), "");
  assert.equal(f.writes, 1);
  assert.equal((await f.service.overview()).status, "Active");
});
test("unknown stock and partial/mismatched order details never grant mail", async () => {
  const f = fixture();
  await publish(f, [await create(), await create(2)]);
  const o = f.sell(2);
  const entries = f.details[o.id];
  f.orders.length = 0;
  assert.equal(await f.service.tick(), "stock_waiting_for_order");
  f.orders.push(o);
  f.details[o.id] = entries.slice(0, 1);
  assert.equal(await f.service.tick(), "incomplete_order");
  f.details[o.id] = [entries[0], entries[0]];
  assert.equal(await f.service.tick(), "delivery_entry_mismatch");
  assert.equal(await Session.countDocuments({ stage: "sold" }), 0);
  f.details[o.id] = entries;
  assert.equal(await f.service.tick(), "");
  assert.equal(await Session.countDocuments({ stage: "sold" }), 2);
  await f.service.tick();
  assert.equal(f.writes, 1);
});
test("no duplicate offer or blind retries on preflight failure", async () => {
  const f = fixture(),
    id = await create();
  f.offers.push({ tradeEnvironmentId: "0", id: "manual" });
  await f.service.action(queue([id]));
  assert.equal(await f.service.tick(), "existing_maple_offer");
  assert.equal(f.writes, 0);
  f.offers.length = 0;
  f.api.offerDto = () => {
    throw Error("invalid");
  };
  await f.service.action(queue([id]));
  assert.equal(await f.service.tick(), "sync_failed");
  assert.equal((await f.service.overview()).units.length, 0);
  assert.equal(await Session.countDocuments({ revokedAt: null }), 0);
});
test("pause respected, refill only when sold out, never overwrite a changed price", async () => {
  const f = fixture();
  await publish(f, [await create()]);
  await f.service.action({ op: "pause" });
  await f.service.tick();
  await f.service.action(queue([await create(2)]));
  await f.service.tick();
  assert.equal(f.writes, 1);
  assert.equal((await f.service.overview()).status, "Paused");
  await f.service.action({ op: "resume" });
  await f.service.tick();
  assert.equal((await f.service.overview()).status, "Active");
  f.sell();
  assert.equal(await f.service.tick(), "");
  assert.equal(f.writes, 2);
  assert.equal(f.stock[0].accountLogin, "acct2@example.invalid");
  const get = f.api.getAccountOffer;
  f.api.getAccountOffer = async () => ({
    ...(await get()),
    pricePerUnit: { currency: "USD", amount: 3 },
  });
  assert.equal(await f.service.tick(), "offer_price_changed");
  assert.equal(f.writes, 2);
});
test("owned reader fails closed if ledger changes during a read", async () => {
  let count = 0;
  await assert.rejects(
    mail.readOwned(
      { email: "test@example.invalid", signupJobId: "test" },
      5,
      async (p) => {
        if (p.endsWith("owner"))
          return { ok: true, status: ++count === 1 ? "ok" : "fail" };
        return { ok: true, messages: [] };
      },
    ),
    /mail_ownership_changed/,
  );
});

test("a lost reservation pauses live stock and an explicit resume rechecks it", async () => {
  const f = fixture();
  await publish(f, [await create()]);
  await Listing.updateOne({}, { $unset: { lastHealthCheck: 1 } });
  const down = sales.createService({
    eld: f.api,
    inbox: async () => {
      throw Error("upstream");
    },
  });
  assert.equal(await down.tick(), "check_inbox_before_resuming");
  assert.equal((await down.overview()).status, "Paused");
  await down.action({ op: "resume" });
  await down.tick();
  assert.equal((await down.overview()).status, "Paused");
  await f.service.tick();
  assert.equal((await f.service.overview()).status, "Paused");
  await f.service.action({ op: "resume" });
  await f.service.tick();
  assert.equal((await f.service.overview()).status, "Active");
});
test("buyer access survives changed offer text and missing offer page", async () => {
  const f = fixture();
  await publish(f, [await create(), await create(2)]);
  const get = f.api.getAccountOffer;
  f.api.getAccountOffer = async () => ({
    ...(await get()),
    description: "manual change",
  });
  f.sell();
  assert.equal(await f.service.tick(), "offer_details_changed");
  assert.equal(await Session.countDocuments({ stage: "sold" }), 1);
  f.api.getAccountOffer = async () => {
    throw Error("not available");
  };
  f.sell();
  await f.service.action({ op: "sync" });
  await f.service.tick();
  assert.equal(await Session.countDocuments({ stage: "sold" }), 2);
});
test("sales endpoints reject anonymous requests, non-superadmins, cross-origin posts and missing consent", async () => {
  const { createRouter } = require("../routes/nexonRoutes");
  const server = express();
  let role = null;
  server.use(
    express.json(),
    (req, res, next) => {
      req.session = role ? { admin: { role, tfa: true } } : {};
      next();
    },
    createRouter(),
  );
  const listener = server.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const post = (origin = "https://redeemhub.lets.game") =>
    fetch("http://127.0.0.1:" + listener.address().port + "/api/nexon/sales", {
      method: "POST",
      headers: { origin, "Content-Type": "application/json" },
      body: JSON.stringify({ op: "queue", ids: [] }),
    });
  try {
    assert.equal((await post()).status, 401);
    role = "admin";
    assert.equal((await post()).status, 403);
    role = "superadmin";
    assert.equal((await post("https://example.invalid")).status, 403);
    assert.equal((await post()).status, 400);
    assert.equal(await Listing.countDocuments(), 0);
  } finally {
    listener.closeAllConnections();
    listener.close();
  }
});

test("only a verified active offer renews near expiry, a manual pause remains paused", async () => {
  const f = fixture();
  await publish(f, [await create()]);
  const get = f.api.getAccountOffer,
    resume = f.api.resumeAccountOffer;
  let count = 0;
  f.api.getAccountOffer = async () => ({
    ...(await get()),
    expireDate: new Date(
      Date.now() + (count ? 20 : 1) * 86400000,
    ).toISOString(),
  });
  f.api.resumeAccountOffer = async () => {
    count++;
    await resume();
  };
  assert.equal(await f.service.tick(), "");
  assert.equal(count, 1);
  await f.service.action({ op: "pause" });
  await f.service.tick();
  await f.service.tick();
  assert.equal(count, 1);
  assert.equal((await f.service.overview()).status, "Paused");
});

// The pool can report a failed IMAP read in an HTTP 200 response.
// Intercept only the local mail service. Keep the listing and viewer checks real.
function mailPool(t, respond) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const u = new URL(url);
    assert.equal(u.origin, "http://127.0.0.1:3999");
    const owner = u.pathname === "/api/nexon/owner";
    const email = owner
      ? JSON.parse(init.body).email
      : decodeURIComponent(u.pathname.split("/")[3]);
    const unit = email.split("@")[0];
    calls.push([unit, owner ? "owner" : "read"]);
    const reply = await respond({ unit, owner, calls });
    return (
      reply ||
      Response.json(
        owner ? { ok: true, status: "ok" } : { ok: true, messages: [] },
      )
    );
  });
  return calls;
}
const imapUnavailable = () =>
  Response.json({
    ok: false,
    via: "graph",
    error: "Outlook IMAP read failed; check inbox access",
  });
async function due() {
  await Listing.updateOne({}, { $unset: { lastHealthCheck: 1 } });
}

test("a brief read failure on unit two retries with ownership checks and no market writes", async (t) => {
  const f = fixture();
  await publish(f, [await create(), await create(2)]);
  await due();
  let reads = 0;
  const calls = mailPool(t, ({ unit, owner }) => {
    if (unit === "acct2" && !owner && ++reads === 1) return imapUnavailable();
  });
  const pause = t.mock.method(f.api, "pauseAccountOffer");
  const wait = t.mock.fn(async () => {});
  const svc = sales.createService({ eld: f.api, wait });
  assert.equal(await svc.tick(), "");
  const view = await svc.overview();
  assert.equal(view.status, "Active");
  assert.equal(pause.mock.callCount(), 0);
  assert.equal(wait.mock.callCount(), 1);
  assert.deepEqual(
    calls.filter((x) => x[0] === "acct2").map((x) => x[1]),
    ["owner", "read", "owner", "read", "owner"],
  );
  assert.equal(view.lastMailIncident.outcome, "recovered");
  assert.equal(view.lastMailIncident.unit, 2);
  assert.equal(view.lastMailIncident.attempts, 2);
  assert.equal(f.writes, 1);
});

test("persistent read failures pause once, keep the cause through healthy checks and require explicit resume", async (t) => {
  const f = fixture();
  await publish(f, [await create()]);
  await due();
  let down = true;
  const calls = mailPool(t, ({ owner }) => {
    if (!owner && down) return imapUnavailable();
  });
  const pause = t.mock.method(f.api, "pauseAccountOffer");
  const resume = t.mock.method(f.api, "resumeAccountOffer");
  const svc = sales.createService({ eld: f.api, wait: async () => {} });
  assert.equal(await svc.tick(), "check_inbox_before_resuming");
  assert.equal(calls.filter((x) => x[1] === "read").length, 3);
  const view = await svc.overview();
  assert.equal(view.status, "Paused");
  assert.equal(view.lastMailIncident.outcome, "blocked");
  assert.equal(view.lastPause.reason, "imap_read_failed");
  down = false;
  await svc.tick();
  const recovered = await svc.overview();
  assert.equal(recovered.status, "Paused");
  assert.deepEqual(recovered.lastPause, view.lastPause);
  assert.equal(pause.mock.callCount(), 1);
  assert.equal(resume.mock.callCount(), 0);
  await svc.action({ op: "resume" });
  assert.equal(await svc.tick(), "");
  assert.equal((await svc.overview()).status, "Active");
  assert.equal(resume.mock.callCount(), 1);
  assert.equal(f.writes, 1);
});

test("reservation rejection and permission errors never retry or leak provider text", async (t) => {
  const f = fixture();
  await publish(f, [await create()]);
  await due();
  let denied = true;
  const calls = mailPool(t, ({ owner }) => {
    if (owner && denied)
      return Response.json(
        { ok: false, error: "mail_ownership_changed" },
        { status: 409 },
      );
    if (!owner)
      return Response.json({
        ok: false,
        error:
          "Outlook IMAP permission unavailable; reconnect this inbox: private@example.invalid",
      });
  });
  const wait = t.mock.fn(async () => {});
  const svc = sales.createService({ eld: f.api, wait });
  assert.equal(await svc.tick(), "check_inbox_before_resuming");
  assert.equal(calls.length, 1);
  assert.equal(
    (await svc.overview()).lastPause.reason,
    "mail_ownership_changed",
  );
  denied = false;
  await svc.action({ op: "resume" });
  assert.equal(await svc.tick(), "check_inbox_before_resuming");
  const view = await svc.overview();
  assert.equal(view.status, "Paused");
  assert.equal(view.lastMailIncident.reason, "mail_access_denied");
  assert.equal(wait.mock.callCount(), 0);
  assert.doesNotMatch(
    JSON.stringify(await Listing.findOne().lean()),
    /private@example|reconnect this inbox/,
  );
});

test("a viewer revoked during retry blocks further inbox reads and resumption", async (t) => {
  const f = fixture();
  await publish(f, [await create()]);
  await due();
  const calls = mailPool(t, ({ owner }) => {
    if (!owner) return Response.json({ ok: false }, { status: 503 });
  });
  const svc = sales.createService({
    eld: f.api,
    wait: async () => {
      await Session.updateOne({}, { $set: { revokedAt: new Date() } });
    },
  });
  assert.equal(await svc.tick(), "check_inbox_before_resuming");
  assert.equal((await svc.overview()).lastPause.reason, "viewer_unavailable");
  assert.equal(calls.length, 2);
  assert.equal((await svc.overview()).status, "Paused");
});

test("forced sync checks recent inboxes, handles two timeouts, and preserves a marketplace pause", async (t) => {
  const f = fixture();
  await publish(f, [await create()]);
  await f.api.pauseAccountOffer("offer");
  const resume = t.mock.method(f.api, "resumeAccountOffer");
  const wait = t.mock.fn(async () => {});
  let reads = 0;
  mailPool(t, ({ owner }) => {
    if (!owner && ++reads <= 2)
      return Response.json({ ok: false, error: "Outlook IMAP read timed out" });
  });
  const svc = sales.createService({ eld: f.api, wait });
  await svc.action({ op: "sync" });
  assert.equal(await svc.tick(), "");
  const view = await svc.overview();
  assert.equal(view.status, "Paused");
  assert.equal(view.lastMailIncident.reason, "mail_timeout");
  assert.equal(view.lastMailIncident.attempts, 3);
  assert.equal(view.lastPause.reason, "observed_on_marketplace");
  assert.deepEqual(
    wait.mock.calls.map((c) => c.arguments[0]),
    [3000, 17000],
  );
  assert.equal(resume.mock.callCount(), 0);
  await svc.action({ op: "resume" });
  assert.equal(await svc.tick(), "");
  assert.equal(reads, 4);
  assert.equal(resume.mock.callCount(), 1);
  await svc.action({ op: "pause" });
  assert.equal(await svc.tick(), "");
  assert.equal((await svc.overview()).lastPause.reason, "manual");
  await svc.tick();
  assert.equal((await svc.overview()).status, "Paused");
});

test("ownership change after recovery on the final owner read still blocks delivery", async (t) => {
  const f = fixture();
  await publish(f, [await create()]);
  let owners = 0,
    reads = 0;
  mailPool(t, ({ owner }) => {
    if (owner && ++owners === 3)
      return Response.json({ ok: true, status: "fail" });
    if (!owner && ++reads === 1) throw new TypeError("fetch failed");
  });
  const svc = sales.createService({ eld: f.api, wait: async () => {} });
  await svc.action({ op: "sync" });
  assert.equal(await svc.tick(), "check_inbox_before_resuming");
  const view = await svc.overview();
  assert.equal(owners, 3);
  assert.equal(view.lastPause.reason, "mail_ownership_changed");
  assert.equal(view.lastMailIncident.attempts, 2);
  assert.equal(view.status, "Paused");
});

test("progressed profile rejects fresh, unverified and oversized selections without reservations", async () => {
  const f = fixture("maple-kronos-lethe-88");
  const fresh = await create();
  const id = await create(2, {
    saleProfile: "maple-kronos-lethe-88",
    gameAccess: "verified",
  });
  const pending = await create(3, { saleProfile: "maple-kronos-lethe-88" });
  const enqueue = (ids, extra = {}) =>
    f.service.action({
      op: "queue",
      ids,
      limitedMail: true,
      price: 7.99,
      ...extra,
    });
  await assert.rejects(enqueue([fresh]), /profile_mismatch/);
  await assert.rejects(enqueue([pending]), /game_verification/);
  await assert.rejects(enqueue([id, pending]), /select_one_or_two/);
  await assert.rejects(enqueue([id], { price: 1.79 }), /confirm_price/);
  await assert.rejects(
    fixture().service.action(queue([id])),
    /profile_mismatch/,
  );
  const tested = await create(4, { gameAccess: "verified" });
  await assert.rejects(
    fixture().service.action(queue([tested])),
    /separate_offer/,
  );
  assert.equal(await Session.countDocuments(), 0);
  assert.equal(f.writes, 0);
  assert.throws(
    () => sales.createService({ key: "toString" }),
    /unknown_sale_profile/,
  );
  assert.throws(
    () => sales.action({ key: "constructor", op: "sync" }),
    /unknown_sale_profile/,
  );
});

test("two separate products publish and deliver independently with seven days from each sale", async () => {
  const fresh = fixture(),
    progressed = fixture("maple-kronos-lethe-88");
  const myOffers = async () => [...fresh.offers, ...progressed.offers];
  fresh.api.myAccountOffers = progressed.api.myAccountOffers = myOffers;
  await publish(fresh, [await create(), await create(2)]);
  const original = await Listing.findById("maple-na").lean();
  const id = await create(3, {
    saleProfile: "maple-kronos-lethe-88",
    gameAccess: "verified",
  });
  await progressed.service.action({
    op: "queue",
    ids: [id],
    price: 7.99,
    limitedMail: true,
  });
  assert.equal(await progressed.service.tick(), "");
  assert.deepEqual(await Listing.findById("maple-na").lean(), original);
  assert.equal(fresh.stock.length, 2);
  assert.equal(progressed.stock.length, 1);
  assert.equal((await progressed.service.overview()).price, 7.99);
  assert.equal((await sales.overview()).offers.length, 2);
  const e = progressed.stock[0];
  assert.equal((await login(e)).status, 409);
  await assert.rejects(studio.credentials(id), /reserved/);
  progressed.sell();
  assert.equal(await progressed.service.tick(), "");
  const session = await Session.findOne({ nexonAccountId: id });
  assert.equal(session.stage, "sold");
  assert.equal(session.expiresAt - session.soldAt, 7 * 86400000);
  assert.equal(session.isLive(), true);
  assert.equal((await login(e)).status, 302);
  assert.deepEqual(await Listing.findById("maple-na").lean(), original);
  assert.equal(await Session.countDocuments({ stage: "listed" }), 2);
  assert.equal(fresh.writes, 1);
  assert.equal(progressed.writes, 1);
  progressed.orders[0].state.state = "Canceled";
  await progressed.service.action({ op: "sync" });
  assert.equal(await progressed.service.tick(), "order_needs_review");
  assert.equal((await Session.findById(session._id)).revokedReason, "refunded");
  assert.equal(
    await Session.countDocuments({ stage: "listed", revokedAt: null }),
    2,
  );
});

test("progressed uncertain creation reconciles its exact delivery entry without adopting fresh stock", async () => {
  const fresh = fixture(),
    progressed = fixture("maple-kronos-lethe-88");
  const myOffers = async () => [...fresh.offers, ...progressed.offers];
  fresh.api.myAccountOffers = progressed.api.myAccountOffers = myOffers;
  await publish(fresh, [await create()]);
  const id = await create(3, {
    saleProfile: "maple-kronos-lethe-88",
    gameAccess: "verified",
  });
  const make = progressed.api.createAccountOffer;
  progressed.api.createAccountOffer = async (opts) => {
    await make(opts);
    return {};
  };
  await progressed.service.action({
    op: "queue",
    ids: [id],
    price: 7.99,
    limitedMail: true,
  });
  assert.equal(await progressed.service.tick(), "waiting_for_offer_id");
  assert.equal((await progressed.service.overview()).pending, true);
  assert.equal(await progressed.service.tick(), "");
  assert.equal(
    (await progressed.service.overview()).url.endsWith("/level-offer"),
    true,
  );
  assert.equal(progressed.writes, 1);
  assert.equal(fresh.stock.length, 1);
});

test("a profile change cannot reserve an account already queued for another product", async () => {
  const id = await create();
  const fresh = fixture(),
    progressed = fixture("maple-kronos-lethe-88");
  await fresh.service.action(queue([id]));
  await Account.updateOne(
    { _id: id },
    { $set: { saleProfile: "maple-kronos-lethe-88", gameAccess: "verified" } },
  );
  await assert.rejects(
    progressed.service.action({
      op: "queue",
      ids: [id],
      price: 7.99,
      limitedMail: true,
    }),
    /already_reserved/,
  );
  assert.equal(await fresh.service.tick(), "account_profile_mismatch");
  assert.equal(await Session.countDocuments(), 0);
  assert.equal(fresh.writes + progressed.writes, 0);
});
