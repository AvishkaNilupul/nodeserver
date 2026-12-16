"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict"),
  m = require("mongoose"),
  { MongoMemoryServer } = require("mongodb-memory-server");
const { createClaimGate } = require("../utils/twitchSoldClaimGate"),
  { fingerprint } = require("../utils/twitchSessionVault");
const NOW = Date.parse("2026-12-16T08:00:00Z");
let mongo, db, pool, sale, evidence, inventory, gate, original;
test.before(async () => {
  mongo = await MongoMemoryServer.create({ binary: { version: "8.2.6" } });
  await m.connect(mongo.getUri());
  db = m.connection.db;
});
test.after(async () => {
  await m.disconnect();
  await mongo.stop();
});
test.beforeEach(async () => {
  for (const c of await db.listCollections().toArray())
    await db.collection(c.name).deleteMany({});
  pool = {
    _id: new m.Types.ObjectId(),
    usernameLower: "evidence_fixture",
    twitchId: "12345",
    clientSecret: "synthetic_inventory_token",
  };
  sale = {
    _id: new m.Types.ObjectId(),
    login: pool.usernameLower,
    loginLower: pool.usernameLower,
    poolAccountId: String(pool._id),
    twitchId: pool.twitchId,
    source: "noclaim",
    status: "sold",
    game: "Overwatch",
    soldAt: new Date("2026-10-01T00:00:00Z"),
    drops: [],
  };
  const drops = [
    { name: "Reward A", game: "Overwatch", campaign: "Event" },
    { name: "Reward B", game: "Overwatch", campaign: "Event" },
    { name: "Reward B", game: "Overwatch", campaign: "Event" },
  ];
  evidence = {
    _id: String(sale._id),
    version: 1,
    state: "verified",
    kind: "historical_owner_handover",
    login: pool.usernameLower,
    poolId: String(pool._id),
    userId: pool.twitchId,
    soldAt: sale.soldAt,
    drops,
    originalSnapshotHash: fingerprint(JSON.stringify(sale.drops)),
    manifestHash: fingerprint(JSON.stringify(drops)),
    operationHash: "a".repeat(64),
    manifestSourceHash: "b".repeat(64),
  };
  inventory = {
    login: pool.usernameLower,
    twitchId: pool.twitchId,
    drops: [
      {
        benefitId: "benefit-a",
        dropId: "claimed-a",
        gameId: "515025",
        count: 1,
        awardedAt: "2026-09-20T00:00:00Z",
        source: "gameEventDrop",
      },
      {
        benefitId: "benefit-b",
        dropId: "claimed-b",
        gameId: "515025",
        count: 2,
        awardedAt: "2026-09-20T00:00:00Z",
        source: "gameEventDrop",
      },
    ],
    inProgress: [],
  };
  await db.collection("availableaccounts").insertOne(pool);
  await db.collection("unclaimedaccounts").insertOne(sale);
  await db.collection("campaigndrops").insertOne({
    campaignId: "event",
    name: "Event",
    game: "Overwatch",
    drops: [
      { name: "Reward A", benefitId: "benefit-a", dropId: "time-a" },
      { name: "Reward B", benefitId: "benefit-b", dropId: "time-b" },
    ],
  });
  await db.collection("twitchcampaigns").insertOne({
    campaignId: "event",
    startAt: new Date("2026-09-01T00:00:00Z"),
    endAt: new Date("2026-09-30T23:59:59Z"),
  });
  original = await db
    .collection("unclaimedaccounts")
    .findOne({ _id: sale._id });
  gate = createClaimGate({
    db,
    inventory: async () => inventory,
    now: () => NOW,
  });
});
async function saveEvidence(change) {
  if (change) change(evidence);
  await db.collection("twitchsoldsalesevidence").insertOne(evidence);
}
async function unchangedLedger() {
  assert.deepEqual(
    await db.collection("unclaimedaccounts").findOne({ _id: sale._id }),
    original,
  );
}
const evidenceFailure = /sold_reward_(?:evidence_invalid|snapshot_missing)/;

test("verified identity-bound historical evidence supplies an empty snapshot without rewriting the ledger", async () => {
  await saveEvidence();
  const before = await db
    .collection("twitchsoldsalesevidence")
    .findOne({ _id: evidence._id });
  const result = await gate(pool);
  assert.equal(result.minimumDays, 7);
  assert.equal(result.rewards.length, 2);
  assert.deepEqual(
    result.rewards.map((r) => [r.benefitId, r.quantity]).sort(),
    [
      ["benefit-a", 1],
      ["benefit-b", 2],
    ],
  );
  assert.ok(result.rewards.every((r) => r.saleId === String(sale._id)));
  assert.equal(result.publisherDeliveryVerified, false);
  assert.equal(result.snapshotEvidence.length, 1);
  assert.equal(result.snapshotEvidence[0].saleId, String(sale._id));
  assert.equal(result.snapshotEvidence[0].id, evidence._id);
  assert.equal(result.snapshotEvidence[0].manifestHash, evidence.manifestHash);
  await unchangedLedger();
  assert.deepEqual(
    await db
      .collection("twitchsoldsalesevidence")
      .findOne({ _id: evidence._id }),
    before,
  );
});

test("missing historical evidence leaves an empty sale snapshot blocked", async () => {
  await assert.rejects(gate(pool), /sold_reward_snapshot_missing/);
  await unchangedLedger();
});

for (const [name, change] of [
  [
    "wrong sale ID",
    (e) => {
      e._id = String(new m.Types.ObjectId());
    },
  ],
  [
    "wrong pool ID",
    (e) => {
      e.poolId = String(new m.Types.ObjectId());
    },
  ],
  [
    "wrong login",
    (e) => {
      e.login = "another_account";
    },
  ],
  [
    "wrong numeric identity",
    (e) => {
      e.userId = "99999";
    },
  ],
  [
    "changed sale timestamp",
    (e) => {
      e.soldAt = new Date(+sale.soldAt + 1);
    },
  ],
  [
    "invalid sale timestamp",
    (e) => {
      e.soldAt = "invalid-date";
    },
  ],
  [
    "null sale timestamp",
    (e) => {
      e.soldAt = null;
    },
  ],
  [
    "wrong manifest hash",
    (e) => {
      e.manifestHash = "c".repeat(64);
    },
  ],
  [
    "changed manifest with stale hash",
    (e) => {
      e.drops[0].name = "Other reward";
    },
  ],
  [
    "unverified state",
    (e) => {
      e.state = "pending";
    },
  ],
  [
    "unknown version",
    (e) => {
      e.version = 2;
    },
  ],
  [
    "wrong evidence kind",
    (e) => {
      e.kind = "operator_guess";
    },
  ],
  [
    "missing operation provenance hash",
    (e) => {
      delete e.operationHash;
    },
  ],
  [
    "invalid operation provenance hash",
    (e) => {
      e.operationHash = "not-a-hash";
    },
  ],
  [
    "missing manifest provenance hash",
    (e) => {
      delete e.manifestSourceHash;
    },
  ],
  [
    "invalid manifest provenance hash",
    (e) => {
      e.manifestSourceHash = "x".repeat(64);
    },
  ],
  [
    "empty recovered drops",
    (e) => {
      e.drops = [];
      e.manifestHash = fingerprint("[]");
    },
  ],
  [
    "missing recovered drops",
    (e) => {
      delete e.drops;
    },
  ],
])
  test("historical evidence rejects " + name, async () => {
    await saveEvidence(change);
    await assert.rejects(gate(pool), evidenceFailure);
    await unchangedLedger();
  });

for (const source of ["manual", "operator_import", "webbot", null])
  test("historical fallback rejects non-noclaim source " + source, async () => {
    await db
      .collection("unclaimedaccounts")
      .updateOne({ _id: sale._id }, { $set: { source } });
    original = await db
      .collection("unclaimedaccounts")
      .findOne({ _id: sale._id });
    await saveEvidence();
    await assert.rejects(gate(pool), evidenceFailure);
    await unchangedLedger();
  });

test("recovered snapshot still requires each promised campaign identity", async () => {
  await saveEvidence((e) => {
    delete e.drops[0].campaign;
    e.manifestHash = fingerprint(JSON.stringify(e.drops));
  });
  await assert.rejects(
    gate(pool),
    /sold_reward_(?:evidence_invalid|identity_missing)/,
  );
  await unchangedLedger();
});
test("recovered snapshot still excludes another game's promised rewards", async () => {
  await saveEvidence((e) => {
    e.drops[0].game = "Rust";
    e.manifestHash = fingerprint(JSON.stringify(e.drops));
  });
  await assert.rejects(
    gate(pool),
    /sold_reward_(?:evidence_invalid|identity_missing)/,
  );
  await unchangedLedger();
});
test("historical evidence cannot bypass a recent sale", async () => {
  sale.soldAt = new Date(NOW - 7 * 86400000 + 1);
  await db
    .collection("unclaimedaccounts")
    .updateOne({ _id: sale._id }, { $set: { soldAt: sale.soldAt } });
  original = await db
    .collection("unclaimedaccounts")
    .findOne({ _id: sale._id });
  evidence.soldAt = sale.soldAt;
  await saveEvidence();
  await assert.rejects(gate(pool), /sale_under_seven_days/);
  await unchangedLedger();
});
test("historical evidence cannot broaden the sold game scope", async () => {
  await db
    .collection("unclaimedaccounts")
    .updateOne({ _id: sale._id }, { $set: { game: "Rust" } });
  original = await db
    .collection("unclaimedaccounts")
    .findOne({ _id: sale._id });
  await saveEvidence();
  await assert.rejects(gate(pool), /sold_scope_overwatch_only/);
  await unchangedLedger();
});
test("recovered quantities still require all copies claimed", async () => {
  await saveEvidence();
  inventory.drops[1].count = 1;
  await assert.rejects(gate(pool), /sold_reward_quantity_incomplete/);
  await unchangedLedger();
});
test("recovered claims still require the original account identity", async () => {
  await saveEvidence();
  inventory.twitchId = "other-user";
  await assert.rejects(gate(pool), /claim_identity_mismatch/);
  await unchangedLedger();
});
test("a genuine stored snapshot is not overridden by unrelated historical evidence", async () => {
  await db
    .collection("unclaimedaccounts")
    .updateOne({ _id: sale._id }, { $set: { drops: evidence.drops } });
  original = await db
    .collection("unclaimedaccounts")
    .findOne({ _id: sale._id });
  await saveEvidence((e) => {
    e.state = "pending";
    e.login = "another_account";
    e.drops = [];
  });
  const result = await gate(pool);
  assert.equal(result.rewards.length, 2);
  await unchangedLedger();
});

for (const field of ["operationHash", "manifestSourceHash"])
  test("historical evidence rejects a non-string " + field, async () => {
    await saveEvidence((e) => {
      e[field] = ["a".repeat(64)];
    });
    await assert.rejects(gate(pool), /sold_reward_evidence_invalid/);
    await unchangedLedger();
  });

for (const malformed of [null, "missing snapshot", { invalid: true }])
  test(
    "historical fallback cannot overwrite a malformed stored snapshot " +
      JSON.stringify(malformed),
    async () => {
      await db
        .collection("unclaimedaccounts")
        .updateOne({ _id: sale._id }, { $set: { drops: malformed } });
      original = await db
        .collection("unclaimedaccounts")
        .findOne({ _id: sale._id });
      evidence.originalSnapshotHash = fingerprint(JSON.stringify(malformed));
      await saveEvidence();
      await assert.rejects(gate(pool), /sold_reward_evidence_invalid/);
      await unchangedLedger();
    },
  );

test("a missing legacy snapshot uses a distinct absent-value hash without mutating the sale", async () => {
  await db
    .collection("unclaimedaccounts")
    .updateOne({ _id: sale._id }, { $unset: { drops: "" } });
  original = await db
    .collection("unclaimedaccounts")
    .findOne({ _id: sale._id });
  evidence.originalSnapshotHash = fingerprint(JSON.stringify({ absent: true }));
  await saveEvidence();
  const result = await gate(pool);
  assert.equal(result.rewards.length, 2);
  await unchangedLedger();
});

for (const [name, change] of [
  [
    "quantity property instead of repeated copies",
    (e) => {
      e.drops[0].qty = 17;
    },
  ],
  [
    "injected benefit ID",
    (e) => {
      e.drops[0].benefitId = "benefit-a";
    },
  ],
  [
    "blank promised name",
    (e) => {
      e.drops[0].name = " ";
    },
  ],
  [
    "oversized promised campaign",
    (e) => {
      e.drops[0].campaign = "x".repeat(301);
    },
  ],
  [
    "oversized recovered list",
    (e) => {
      e.drops = Array.from({ length: 2001 }, () => ({ ...e.drops[0] }));
    },
  ],
])
  test("historical evidence rejects " + name, async () => {
    await saveEvidence((e) => {
      change(e);
      e.manifestHash = fingerprint(JSON.stringify(e.drops));
    });
    await assert.rejects(gate(pool), /sold_reward_evidence_invalid/);
    await unchangedLedger();
  });

test("recovered handover evidence cannot enter the generated full-candidate-set mapping branch", async () => {
  evidence.drops = Array.from({ length: 3 }, () => ({
    name: "Reward A",
    game: "Overwatch",
    campaign: "Event",
  }));
  evidence.manifestHash = fingerprint(JSON.stringify(evidence.drops));
  await db.collection("campaigndrops").updateOne(
    { campaignId: "event" },
    {
      $set: {
        drops: Array.from({ length: 3 }, (_, i) => ({
          name: "Reward A",
          benefitId: "candidate-" + i,
          dropId: "candidate-time-" + i,
        })),
      },
    },
  );
  inventory.drops = Array.from({ length: 3 }, (_, i) => ({
    benefitId: "candidate-" + i,
    dropId: "candidate-claimed-" + i,
    gameId: "515025",
    source: "gameEventDrop",
    count: 1,
    awardedAt: "2026-09-20T00:00:00Z",
  }));
  await saveEvidence();
  await assert.rejects(gate(pool), /sold_benefit_ambiguous/);
  await unchangedLedger();
});

for (const [name, update] of [
  ["removed original pool binding", { $unset: { poolAccountId: "" } }],
  [
    "foreign original pool binding",
    { $set: { poolAccountId: "another-pool" } },
  ],
  ["removed both original logins", { $unset: { login: "", loginLower: "" } }],
  [
    "conflicting original display login",
    { $set: { login: "another_account" } },
  ],
  [
    "conflicting original normalized login",
    { $set: { loginLower: "another_account" } },
  ],
  ["blank original login", { $set: { login: " " } }],
  ["non-string original login", { $set: { login: ["evidence_fixture"] } }],
  ["foreign original Twitch identity", { $set: { twitchId: "99999" } }],
  ["foreign original user identity", { $set: { userId: "99999" } }],
  ["blank original Twitch identity", { $set: { twitchId: "" } }],
])
  test(
    "historical evidence rejects " +
      name +
      " even when another sale lookup field still matches",
    async () => {
      await db
        .collection("unclaimedaccounts")
        .updateOne({ _id: sale._id }, update);
      original = await db
        .collection("unclaimedaccounts")
        .findOne({ _id: sale._id });
      await saveEvidence();
      await assert.rejects(gate(pool), /sold_reward_evidence_invalid/);
      await unchangedLedger();
    },
  );

test("legacy sale with one matching login and no optional original numeric fields still uses bound evidence", async () => {
  await db
    .collection("unclaimedaccounts")
    .updateOne({ _id: sale._id }, { $unset: { login: "", twitchId: "" } });
  original = await db
    .collection("unclaimedaccounts")
    .findOne({ _id: sale._id });
  await saveEvidence();
  const result = await gate(pool);
  assert.equal(result.rewards.length, 2);
  await unchangedLedger();
});
