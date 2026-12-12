const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Module = require("node:module");
const policy = require("../utils/g2gChatText");
const transport = require("../utils/g2gHandoverTransport");
const h = (x) =>
  crypto.createHash("sha256").update(JSON.stringify(x)).digest("hex");
const textHash = (x) => crypto.createHash("sha256").update(x).digest("hex");
const seller = "100",
  order = {
    orderItemId: "1234567890123ABCD-1",
    offerId: "G100",
    buyerId: "200",
    purchasedQty: 1,
    deliveredQty: 0,
    refundedQty: 0,
    raw: { seller_id: seller },
  };
const oldText =
  "Order " +
  order.orderItemId +
  "\n\n=== ACCOUNT 1 of 1 ===\n\nUsername: fixture1\nPassword: synthetic\nOpen https://www.twitch.tv/drops/inventory";
const newText = policy.prose(oldText);
function fixture() {
  const rows = new Map(),
    notices = [],
    key = h([seller, order.orderItemId, "unit-1"]),
    orderKey = h([seller, order.orderItemId, "G100", "200"]);
  const matches = (r, q) => Object.entries(q).every(([k, v]) => r[k] === v);
  const find = (q) => [...rows.values()].find((r) => matches(r, q));
  const lean = (r) => ({ lean: async () => r && { ...r } });
  const intents = {
    findOne: (q) => lean(find(q)),
    findOneAndUpdate(q, u) {
      if (!find(q)) rows.set(q._id, { ...u.$setOnInsert });
      return lean(find(q));
    },
    async updateOne(q, u) {
      const r = find(q);
      if (!r) return { modifiedCount: 0 };
      Object.assign(r, u.$set);
      return { modifiedCount: 1 };
    },
  };
  let noticeResult = { sent: 1 };
  const deps = {
    seller,
    intents,
    notify: async (t) => {
      notices.push(t);
      return noticeResult;
    },
  };
  const seed = (extra = {}) =>
    rows.set(key, {
      _id: key,
      orderKey,
      messageHash: h([orderKey, oldText]),
      confirmed: false,
      legacySubmitted: true,
      transport: "legacy",
      lastSendOutcome: "domain_filter",
      domainRejectedTextHash: textHash(oldText),
      domainNoticeAt: null,
      domainRepreparedFrom: "",
      domainRepreparedTo: "",
      ...extra,
    });
  return {
    deps,
    intents,
    notices,
    seed,
    state: () => rows.get(key),
    setNotice: (r) => (noticeResult = r),
    reprepare: (old = oldText, next = newText) =>
      transport.reprepareDomainRefusedMessage(
        order,
        "unit-1",
        textHash(oldText),
        old,
        next,
        deps,
      ),
    send: (body, legacy) =>
      transport.dispatchOrderMessage(
        "200",
        body,
        {
          handover: { order, part: "unit-1" },
          since: new Date(),
          beforeSend: async () => {},
        },
        legacy,
        deps,
      ),
  };
}

test("G2G claimed/unclaimed and farm guides contain menu paths; other markets retain original bytes", () => {
  const g = require("../utils/g2gFulfiller"),
    eld = require("../utils/eldoradoFulfiller"),
    farm = require("../utils/g2gFarmService"),
    shared = require("../utils/farmHandover");
  for (const unclaimed of [true, false]) {
    const other = eld.eldoradoDeliveryCode("fixture1", "synthetic", {
      unclaimed,
    });
    const ours = g.g2gDeliveryCode("fixture1", "synthetic", { unclaimed });
    assert.match(other, /https:\/\/www\.twitch\.tv\/drops\/inventory/);
    assert.equal(policy.hasWebAddress(ours), false);
    assert.match(ours, /Drops & Rewards > Inventory/);
    assert.match(ours, /synthetic/);
  }
  const original = shared.connectFirstText("Rust");
  assert.match(original, /https:\/\/www\.twitch\.tv\/drops\/campaigns/);
  const msg = farm.farmMessage([{ login: "fixture1", password: "synthetic" }], {
    game: "Rust",
    days: 30,
  });
  assert.equal(policy.hasWebAddress(msg), false);
  assert.match(msg, /Drops & Rewards > All Campaigns/);
  assert.equal(shared.connectFirstText("Rust"), original);
});
test("template prose loses all addresses before credentials are rendered, and credentials are never rewritten", () => {
  const template =
    "Username: {login}\nPassword: {password}\nHelp https://help.example.com/a and www.example.net; open example.org or 192.0.2.1";
  const g = require("../utils/g2gFulfiller");
  const out = g.deliveryBlock(
    { login: "fixture1", password: "synthetic" },
    { deliveryTemplate: template },
  );
  assert.equal(policy.hasWebAddress(out), false);
  assert.match(out, /Password: synthetic/);
  const bad = g.g2gDeliveryCode("name.example", "synthetic");
  assert.match(bad, /name\.example/);
  assert.throws(() => g.deliveryMessages(order, [bad]), /operator review/);
  for (const value of [
    "https://example.com",
    "example.org",
    "mail@example.net",
    "192.0.2.3",
    "www.example.com",
  ])
    assert.throws(() => policy.assertNoWebAddress(value), /operator review/);
  assert.equal(
    policy.hasWebAddress("on Twitch open Drops & Rewards > Inventory"),
    false,
  );
});
test("a follow-up containing a web address is rejected before any transport or network call", async () => {
  await assert.rejects(
    require("../utils/g2gChat").sendToBuyer("200", "Tip: open example.com"),
    /operator review/,
  );
});
test("only an explicit domain-filter send rejection is classified, never a timeout or a similar diagnostic", () => {
  assert.equal(
    policy.isDomainFilterRefusal(
      policy.markDomainFilterRefusal(
        Error("Message is blocked by domain filter."),
      ),
    ),
    true,
  );
  for (const text of [
    "timeout",
    "socket closed",
    "domain filter suspected",
    "Message is blocked by domain filter. after ACK",
  ])
    assert.equal(
      policy.isDomainFilterRefusal(policy.markDomainFilterRefusal(Error(text))),
      false,
    );
});
test("definite refusal persists the rejected hash, sends Telegram, and an acknowledged notice is not repeated", async () => {
  const f = fixture();
  let calls = 0;
  await assert.rejects(
    f.send("Synthetic body", async (_b, _t, o) => {
      await o.beforeSend();
      calls++;
      throw policy.markDomainFilterRefusal(
        Error("Message is blocked by domain filter."),
      );
    }),
    /domain filter/,
  );
  assert.equal(f.state().lastSendOutcome, "domain_filter");
  assert.equal(f.state().domainRejectedTextHash, textHash("Synthetic body"));
  assert.equal(f.notices.length, 1);
  assert.ok(f.state().domainNoticeAt);
  assert.equal(calls, 1);
  await assert.rejects(
    f.send("Synthetic body", async (_b, _t, o) => {
      await o.beforeSend();
      calls++;
    }),
    /outstanding/,
  );
  assert.equal(calls, 1);
  assert.equal(f.notices.length, 1);
  assert.doesNotMatch(f.notices[0], /synthetic|Password|fixture1/i);
});
test("reprepare changes only a refused unsent plan; one verified send, restart and retry never send it twice", async () => {
  const f = fixture();
  f.seed();
  let sends = 0;
  await f.reprepare();
  assert.equal(f.state().domainRepreparedFrom, textHash(oldText));
  assert.equal(f.state().legacySubmitted, false);
  const legacy = async (_b, t, o) => {
    await o.beforeSend();
    assert.equal(t, newText);
    sends++;
    return { confirmed: true };
  };
  assert.equal((await f.send(newText, legacy)).confirmed, true);
  assert.equal((await f.send(newText, legacy)).alreadySent, true);
  assert.equal(sends, 1);
  assert.equal(f.notices.length, 1);
});
test("crash after intent CAS but before listing save does not re-arm an already submitted replacement", async () => {
  const f = fixture();
  f.seed();
  await f.reprepare();
  let sends = 0;
  await assert.rejects(
    f.send(newText, async (_b, _t, o) => {
      await o.beforeSend();
      sends++;
      throw Error("timeout after submission");
    }),
    /timeout/,
  );
  await f.reprepare();
  assert.equal(f.state().legacySubmitted, true);
  await assert.rejects(
    f.send(newText, async (_b, _t, o) => {
      await o.beforeSend();
      sends++;
    }),
    /outstanding/,
  );
  assert.equal(sends, 1);
});
test("all ambiguous, confirmed, browser, already re-prepared, changed-credential and unrelated plans require operator review", async () => {
  for (const extra of [
    { lastSendOutcome: "" },
    { confirmed: true },
    { transport: "browser" },
    { legacySubmitted: false },
    { domainRejectedTextHash: "wrong" },
    { domainRepreparedFrom: "already-used" },
  ]) {
    const f = fixture();
    f.seed(extra);
    await assert.rejects(f.reprepare(), /operator review/);
    assert.equal(f.notices.length, 0);
  }
  for (const [old, next] of [
    [
      oldText.replace("synthetic", "rotated"),
      newText.replace("synthetic", "rotated"),
    ],
    [oldText, newText + " extra"],
    [oldText, newText.replace("fixture1", "fixture2")],
  ]) {
    const f = fixture();
    f.seed();
    await assert.rejects(f.reprepare(old, next), /operator review/);
  }
});
test("a second definite refusal never authorizes another plan change or another submission", async () => {
  const f = fixture();
  f.seed();
  await f.reprepare();
  let sends = 0;
  await assert.rejects(
    f.send(newText, async (_b, _t, o) => {
      await o.beforeSend();
      sends++;
      throw policy.markDomainFilterRefusal(
        Error("Message is blocked by domain filter."),
      );
    }),
    /domain filter/,
  );
  await assert.rejects(
    transport.reprepareDomainRefusedMessage(
      order,
      "unit-1",
      textHash(newText),
      newText,
      newText + " revised",
      f.deps,
    ),
    /operator review/,
  );
  await assert.rejects(
    f.send(newText, async (_b, _t, o) => {
      await o.beforeSend();
      sends++;
    }),
    /outstanding/,
  );
  assert.equal(sends, 1);
});
test("Telegram zero-send remains pending and retries before any re-prepare or delivery", async () => {
  const f = fixture();
  f.seed();
  f.setNotice({ sent: 0 });
  await assert.rejects(f.reprepare(), /Telegram/);
  assert.equal(f.state().legacySubmitted, true);
  assert.equal(f.state().domainRepreparedFrom, "");
  f.setNotice({ sent: 1 });
  await f.reprepare();
  assert.equal(f.notices.length, 2);
  assert.equal(f.state().legacySubmitted, false);
});

test("actual fulfiller reuses the same reserved unit and skips it after its verified message stamp", async () => {
  const f = fixture();
  f.seed();
  const file = require.resolve("../utils/g2gFulfiller"),
    load = Module._load;
  let sends = 0,
    ownershipChecks = 0;
  const listing = {
    units: [
      {
        login: "fixture1",
        accountId: "reserved",
        orderId: order.orderItemId,
        messagedAt: null,
        g2gHandoverVersion: 2,
        g2gHandoverOrdinal: 1,
        g2gHandoverTotal: 1,
        g2gHandoverHash: textHash(oldText),
      },
    ],
    markModified() {},
    async save() {},
  };
  const mocks = new Map(
    Object.entries({
      "../utils/g2gChat": {
        MAX_MESSAGE_CHARS: 5000,
        sendToBuyer: async (b, t, o) =>
          transport.dispatchOrderMessage(
            b,
            t,
            o,
            async (_b, _t, opts) => {
              await opts.beforeSend();
              sends++;
              return { confirmed: true };
            },
            f.deps,
          ),
      },
      "../utils/g2gHandoverTransport": {
        reprepareDomainRefusedMessage: (...a) =>
          transport.reprepareDomainRefusedMessage(...a, f.deps),
      },
      "../utils/g2gOrderGuard": {
        assertFreshDisclosure: async () => {},
        readFreshOrder: async () => order,
        assertPaidOutstanding: () => {},
      },
      "../utils/g2gDeliveryOwnership": {
        assertOutstandingOwnership: async (_l, u, id) => {
          ownershipChecks++;
          assert.equal(u.accountId, "reserved");
          assert.equal(id, order.orderItemId);
        },
      },
    }).map(([k, v]) => [require.resolve(k), v]),
  );
  Module._load = function (r, parent) {
    let p;
    try {
      p = Module._resolveFilename(r, parent);
    } catch {}
    return mocks.has(p) ? mocks.get(p) : load.apply(this, arguments);
  };
  delete require.cache[file];
  try {
    const g = require(file),
      body = (t) => t.split("=== ACCOUNT 1 of 1 ===\n\n")[1];
    await g.sendDeliveryMessages(listing, order, [body(newText)], {
      resume: true,
      previousBlocks: [body(oldText)],
    });
    assert.ok(listing.units[0].messagedAt);
    assert.equal(listing.units.length, 1);
    assert.equal(listing.units[0].accountId, "reserved");
    await g.sendDeliveryMessages(listing, order, [body(newText)], {
      resume: true,
      previousBlocks: [body(oldText)],
    });
    assert.equal(sends, 1);
    assert.equal(ownershipChecks, 1);
    const sentUnit = listing.units[0];
    sentUnit.messagedAt = null;
    sentUnit.g2gOperatorNotifiedAt = new Date();
    sentUnit.g2gHandoverHash = textHash(oldText);
    await assert.rejects(
      g.sendDeliveryMessages(listing, order, [body(newText)], {
        resume: true,
        previousBlocks: [body(oldText)],
      }),
      /operator review/,
    );
    assert.equal(sends, 1);
  } finally {
    Module._load = load;
    delete require.cache[file];
  }
});
