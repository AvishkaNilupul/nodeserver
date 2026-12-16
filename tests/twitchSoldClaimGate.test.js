"use strict";
const test = require("node:test"),
  assert = require("node:assert/strict");
const { claimedEvidence, saleAge } = require("../utils/twitchSoldClaimGate");
const NOW = Date.parse("2026-12-16T05:00:00Z");
function fixture() {
  return {
    login: "fixture",
    userId: "1234",
    now: NOW,
    sales: [
      {
        _id: "sale",
        game: "Overwatch",
        soldAt: new Date(NOW - 7 * 86400000),
        drops: [{ game: "Overwatch", name: "Reward", campaign: "Event" }],
      },
    ],
    campaigns: [
      {
        campaignId: "campaign",
        name: "Event",
        game: "Overwatch",
        startAt: "2026-11-01",
        endAt: "2026-12-01",
        drops: [{ benefitId: "benefit", name: "Reward" }],
      },
    ],
    inventory: {
      login: "fixture",
      twitchId: "1234",
      drops: [
        {
          benefitId: "benefit",
          dropId: "reward",
          gameId: "515025",
          count: 1,
          awardedAt: "2026-11-20",
          source: "gameEventDrop",
        },
      ],
      inProgress: [],
    },
  };
}
test("seven full days is inclusive, with exact campaign benefit evidence", () => {
  const r = claimedEvidence(fixture());
  assert.equal(r.minimumDays, 7);
  assert.equal(r.rewards[0].benefitId, "benefit");
  assert.equal(r.publisherDeliveryVerified, false);
});
for (const [name, change, code] of [
  [
    "one millisecond early",
    (f) => {
      f.sales[0].soldAt = new Date(NOW - 7 * 86400000 + 1);
    },
    "sale_under_seven_days",
  ],
  [
    "latest sale governs",
    (f) => {
      f.sales.push({ ...f.sales[0], soldAt: new Date(NOW - 86400000) });
    },
    "sale_under_seven_days",
  ],
  [
    "missing sale date",
    (f) => {
      f.sales[0].soldAt = null;
    },
    "sale_date_missing",
  ],
  [
    "other sold game",
    (f) => {
      f.sales[0].game = "Rust";
    },
    "sold_scope_overwatch_only",
  ],
  [
    "wrong numeric identity",
    (f) => {
      f.inventory.twitchId = "9999";
    },
    "claim_identity_mismatch",
  ],
  [
    "empty snapshot",
    (f) => {
      f.sales[0].drops = [];
    },
    "sold_reward_snapshot_missing",
  ],
  [
    "unknown campaign",
    (f) => {
      f.campaigns = [];
    },
    "sold_campaign_ambiguous",
  ],
  [
    "duplicate campaign names",
    (f) => {
      f.campaigns.push({ ...f.campaigns[0], campaignId: "other" });
    },
    "sold_campaign_ambiguous",
  ],
  [
    "benefit ambiguity",
    (f) => {
      f.campaigns[0].drops.push({ name: "Reward", benefitId: "other" });
    },
    "sold_benefit_ambiguous",
  ],
  [
    "name-only claimed collision",
    (f) => {
      f.inventory.drops[0].benefitId = "different";
      f.inventory.drops[0].name = "Reward";
    },
    "sold_reward_not_claimed",
  ],
  [
    "in-progress claim alone",
    (f) => {
      f.inventory.drops[0].source = "inProgressClaimed";
    },
    "sold_reward_not_claimed",
  ],
  [
    "old reused benefit",
    (f) => {
      f.inventory.drops[0].awardedAt = "2026-10-01";
    },
    "sold_reward_campaign_unproven",
  ],
  [
    "later reused benefit",
    (f) => {
      f.inventory.drops[0].awardedAt = "2026-12-10";
    },
    "sold_reward_campaign_unproven",
  ],
  [
    "unknown campaign dates",
    (f) => {
      f.campaigns[0].startAt = null;
    },
    "campaign_window_missing",
  ],
  [
    "quantity incomplete",
    (f) => {
      f.sales[0].drops.push({ ...f.sales[0].drops[0] });
    },
    "sold_reward_quantity_incomplete",
  ],
  [
    "one promised copy unclaimed",
    (f) => {
      f.inventory.inProgress.push({
        game: "Overwatch",
        campaign: "Event",
        name: "Reward",
        claimed: false,
      });
    },
    "sold_reward_still_unclaimed",
  ],
])
  test("claim gate rejects " + name, () => {
    const f = fixture();
    change(f);
    assert.throws(() => claimedEvidence(f), new RegExp(code));
  });
test("all sold reward quantities must be present", () => {
  const f = fixture();
  f.sales[0].drops.push({ ...f.sales[0].drops[0] });
  f.inventory.drops[0].count = 2;
  assert.equal(claimedEvidence(f).rewards[0].quantity, 2);
});
test("unclaimed future campaigns do not block a fulfilled old sale", () => {
  const f = fixture();
  f.inventory.inProgress.push({
    game: "Overwatch",
    campaign: "Future event",
    name: "Reward",
    claimed: false,
  });
  assert.equal(claimedEvidence(f).rewards.length, 1);
});
test("missing history cannot use pool timestamps as sale time", () =>
  assert.throws(() => saleAge([], NOW), /sold_history_missing/));

test("Twitch service-error retries are reads with bounded backoff", async () => {
  const { readClaimInventory } = require("../utils/twitchSoldClaimGate");
  let reads = 0;
  const waits = [];
  const result = await readClaimInventory(
    async () => {
      if (++reads < 3) throw Error("service error");
      return { ok: true };
    },
    "synthetic",
    async (ms) => waits.push(ms),
  );
  assert.equal(result.ok, true);
  assert.equal(reads, 3);
  assert.deepEqual(waits, [1000, 2000]);
});
test("persistent claim-read service error becomes a symbolic infrastructure stop", async () => {
  const { readClaimInventory } = require("../utils/twitchSoldClaimGate");
  let reads = 0;
  await assert.rejects(
    readClaimInventory(
      async () => {
        reads++;
        throw Error("service error");
      },
      "synthetic",
      async () => {},
    ),
    /claim_inventory_unavailable/,
  );
  assert.equal(reads, 3);
});
test("token, integrity and unknown failures are never retried by the claim gate", async () => {
  const { readClaimInventory } = require("../utils/twitchSoldClaimGate");
  for (const error of [
    Object.assign(Error("service error"), { code: "integrity_failed" }),
    Object.assign(Error("service error"), { code: "token_invalid" }),
    Error("unexpected"),
  ]) {
    let reads = 0;
    await assert.rejects(
      readClaimInventory(
        async () => {
          reads++;
          throw error;
        },
        "synthetic",
        async () => {
          assert.fail("unexpected retry");
        },
      ),
    );
    assert.equal(reads, 1);
  }
});

function fullCandidateFixture() {
  const f = fixture();
  f.sales[0].source = "noclaim";
  f.sales[0].drops = Array.from({ length: 3 }, () => ({
    game: "Overwatch",
    name: "Reward",
    campaign: "Event",
    itemKey: "reward|overwatch",
  }));
  f.campaigns[0].drops = Array.from({ length: 3 }, (_, i) => ({
    name: "Reward",
    dropId: "time-based-" + i,
    benefitId: "benefit-" + i,
  }));
  f.inventory.drops = Array.from({ length: 3 }, (_, i) => ({
    benefitId: "benefit-" + i,
    dropId: "claimed-" + i,
    gameId: "515025",
    count: 1,
    awardedAt: "2026-11-20",
    source: "gameEventDrop",
  }));
  return f;
}

test("a generated no-claim duplicate-name group requires all exact candidate benefits, never one arbitrary match", () => {
  const r = claimedEvidence(fullCandidateFixture());
  assert.deepEqual(r.rewards.map((r) => r.benefitId).sort(), [
    "benefit-0",
    "benefit-1",
    "benefit-2",
  ]);
  assert.equal(r.rewards.length, 3);
  assert.ok(r.rewards.every((r) => r.quantity === 1 && r.claimedCount === 1));
  assert.equal(r.publisherDeliveryVerified, false);
});

for (const [name, change] of [
  ["missing generated-snapshot source", (f) => delete f.sales[0].source],
  [
    "manual snapshot",
    (f) => {
      f.sales[0].source = "manual";
    },
  ],
  [
    "imported snapshot",
    (f) => {
      f.sales[0].source = "operator_import";
    },
  ],
  [
    "other producer",
    (f) => {
      f.sales[0].source = "webbot";
    },
  ],
  ["missing time-based ID", (f) => delete f.campaigns[0].drops[1].dropId],
  [
    "duplicate time-based ID",
    (f) => {
      f.campaigns[0].drops[1].dropId = f.campaigns[0].drops[0].dropId;
    },
  ],
  ["missing benefit ID", (f) => delete f.campaigns[0].drops[1].benefitId],
  [
    "shared benefit ID",
    (f) => {
      f.campaigns[0].drops[1].benefitId = f.campaigns[0].drops[0].benefitId;
    },
  ],
  [
    "only a subset was sold",
    (f) => {
      f.sales[0].drops.pop();
    },
  ],
  [
    "sold multiplicity exceeds catalog",
    (f) => {
      f.sales[0].drops.push({ ...f.sales[0].drops[0] });
    },
  ],
  [
    "catalog has additional same-name candidate",
    (f) => {
      f.campaigns[0].drops.push({
        name: "Reward",
        dropId: "extra-time-based",
        benefitId: "extra-benefit",
      });
    },
  ],
  [
    "two sold rows contribute to the same group",
    (f) => {
      f.sales.push({
        ...f.sales[0],
        _id: "second-sale",
        drops: f.sales[0].drops.map((r) => ({ ...r })),
      });
    },
  ],
])
  test("full candidate proof rejects " + name, () => {
    const f = fullCandidateFixture();
    change(f);
    assert.throws(() => claimedEvidence(f), /sold_benefit_ambiguous/);
  });

for (const [name, change, code] of [
  [
    "one exact candidate missing",
    (f) => {
      f.inventory.drops.pop();
    },
    "sold_reward_not_claimed",
  ],
  [
    "same-name claim with another benefit",
    (f) => {
      f.inventory.drops[1].benefitId = "unrelated";
      f.inventory.drops[1].name = "Reward";
    },
    "sold_reward_not_claimed",
  ],
  [
    "duplicate claimed row",
    (f) => {
      f.inventory.drops.push({ ...f.inventory.drops[0] });
    },
    "sold_reward_not_claimed",
  ],
  [
    "wrong game for a candidate",
    (f) => {
      f.inventory.drops[1].gameId = "other-game";
    },
    "sold_reward_not_claimed",
  ],
  [
    "in-progress claim without game-event proof",
    (f) => {
      f.inventory.drops[1].source = "inProgressClaimed";
    },
    "sold_reward_not_claimed",
  ],
  [
    "one candidate has zero quantity",
    (f) => {
      f.inventory.drops[1].count = 0;
    },
    "sold_reward_quantity_incomplete",
  ],
  [
    "one candidate has fractional quantity",
    (f) => {
      f.inventory.drops[1].count = 0.5;
    },
    "sold_reward_quantity_incomplete",
  ],
  [
    "one candidate predates campaign",
    (f) => {
      f.inventory.drops[1].awardedAt = "2026-10-01";
    },
    "sold_reward_campaign_unproven",
  ],
  [
    "one candidate postdates campaign",
    (f) => {
      f.inventory.drops[1].awardedAt = "2026-12-10";
    },
    "sold_reward_campaign_unproven",
  ],
  [
    "one matching copy remains unclaimed",
    (f) => {
      f.inventory.inProgress.push({
        game: "Overwatch",
        campaign: "Event",
        name: "Reward",
        claimed: false,
      });
    },
    "sold_reward_still_unclaimed",
  ],
  [
    "wrong account identity",
    (f) => {
      f.inventory.twitchId = "different-account";
    },
    "claim_identity_mismatch",
  ],
])
  test("full candidate proof retains the guard for " + name, () => {
    const f = fullCandidateFixture();
    change(f);
    assert.throws(() => claimedEvidence(f), new RegExp(code));
  });

for (const placement of ["before", "after"])
  test("full candidate proof rejects a benefit also promised under another name " + placement + " the group", () => {
    const f = fullCandidateFixture();
    f.campaigns[0].drops.push({
      name: "Alias reward",
      dropId: "alias-time-based",
      benefitId: "benefit-0",
    });
    const alias = {
      name: "Alias reward",
      game: "Overwatch",
      campaign: "Event",
      itemKey: "alias reward|overwatch",
    };
    if (placement === "before") f.sales[0].drops.unshift(alias);
    else f.sales[0].drops.push(alias);
    assert.throws(() => claimedEvidence(f), /sold_benefit_ambiguous/);
  });

test("full candidate proof rejects a whitespace-only time-based ID", () => {
  const f = fullCandidateFixture();
  f.campaigns[0].drops[1].dropId = "   ";
  assert.throws(() => claimedEvidence(f), /sold_benefit_ambiguous/);
});
