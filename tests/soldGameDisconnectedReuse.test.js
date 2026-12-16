const { test } = require("node:test");
const assert = require("node:assert/strict");
const reuse = require("../utils/disconnectedGameReuse");
const guard = require("../utils/soldGameGuard");
const {
  noclaimRelistEligibility,
} = require("../utils/noclaimRelistEligibility");
const Pool = require("../models/AvailableAccount"),
  Bot = require("../models/BotAccount");
const Ledger = require("../models/UnclaimedAccount"),
  Drop = require("../models/DropLog");
const Tests = require("../models/TwitchReuseTest"),
  Sets = require("../models/DropSet");
const settings = require("../utils/settings");
const sale = new Date("2026-12-10T00:00:00Z"),
  finished = new Date("2026-12-11T00:00:00Z");
const later = new Date("2026-12-12T00:00:00Z");
const pool = {
  _id: "123456789012345678901234",
  username: "Fixture",
  usernameLower: "fixture",
  twitchId: "123",
  clientSecret: "fixture-token",
  soldGames: ["overwatch"],
  claimedAt: later,
  claimedNote: "noclaim-farm:Overwatch",
};
function proofRow() {
  return {
    login: "FIXTURE",
    state: "verified",
    active: false,
    poolId: pool._id,
    holdReleasedAt: finished,
    reason: "disconnected_relink_delivery_pending",
    finishedAt: finished,
    plan: { target: { login: "FIXTURE", userId: "123" } },
    result: {
      verified: true,
      authorizationRemoved: true,
      otherAppsUnchanged: true,
      inventoryStable: true,
      linkDisconnected: true,
      after: { link: { game: "Overwatch", connected: false } },
    },
  };
}
const verify = (
  row = proofRow(),
  sales = [sale],
  observations = [],
  p = pool,
) => reuse.verifiedFromRows(p, "overwatch", [row], sales, observations);
test("verified Twitch disconnect suffices; normalized game and case-insensitive login", () => {
  assert.equal(verify().finishedAt.getTime(), finished.getTime());
  assert.deepEqual(
    reuse.enabledGames({
      reuseDisconnectedSoldGames: ["Overwatch™", "overwatch", "", false],
    }),
    ["overwatch"],
  );
  assert.ok(verify({ ...proofRow(), poolId: undefined }));
});
const badCases = [
  [
    "wrong game",
    (r) => {
      r.result.after.link.game = "Overwatch 2";
    },
  ],
  [
    "wrong login",
    (r) => {
      r.plan.target.login = "another";
    },
  ],
  [
    "wrong pool id",
    (r) => {
      r.poolId = "other-pool";
    },
  ],
  [
    "wrong userId",
    (r) => {
      r.plan.target.userId = "456";
    },
  ],
  [
    "missing known userId",
    (r) => {
      delete r.plan.target.userId;
    },
  ],
  [
    "active test",
    (r) => {
      r.active = true;
    },
  ],
  [
    "missing active flag",
    (r) => {
      delete r.active;
    },
  ],
  [
    "unverified state",
    (r) => {
      r.state = "closed";
    },
  ],
  [
    "missing hold release",
    (r) => {
      delete r.holdReleasedAt;
    },
  ],
  [
    "invalid hold release",
    (r) => {
      r.holdReleasedAt = "bad";
    },
  ],
  [
    "wrong reason",
    (r) => {
      r.reason = "already_disconnected";
    },
  ],
  [
    "missing finishedAt",
    (r) => {
      delete r.finishedAt;
    },
  ],
  [
    "invalid finishedAt",
    (r) => {
      r.finishedAt = "bad";
    },
  ],
  [
    "finishedAt at newest sale",
    (r) => {
      r.finishedAt = sale;
    },
  ],
  [
    "finishedAt before newest sale",
    (r) => {
      r.finishedAt = new Date(+sale - 1);
    },
  ],
  [
    "future finishedAt",
    (r) => {
      r.finishedAt = new Date(Date.now() + 60000);
    },
  ],
  [
    "connected link",
    (r) => {
      r.result.after.link.connected = true;
    },
  ],
  [
    "missing link flag",
    (r) => {
      delete r.result.after.link.connected;
    },
  ],
  ...[
    "verified",
    "authorizationRemoved",
    "otherAppsUnchanged",
    "inventoryStable",
    "linkDisconnected",
  ].flatMap((flag) => [
    [
      flag + " false",
      (r) => {
        r.result[flag] = false;
      },
    ],
    [
      flag + " missing",
      (r) => {
        delete r.result[flag];
      },
    ],
  ]),
];
for (const [name, mutate] of badCases)
  test("fails closed: " + name, () => {
    const row = proofRow();
    mutate(row);
    assert.equal(verify(row), null);
  });
for (const date of [null, undefined, "bad", "", false, {}])
  test("fails closed on sale date " + String(date), () => {
    assert.equal(verify(proofRow(), [sale, date]), null);
  });
test("no known sale cannot qualify; known Twitch ids must all agree", () => {
  assert.equal(verify(proofRow(), []), null);
  assert.equal(
    reuse.verifiedFromRows(
      pool,
      "overwatch",
      [proofRow()],
      [sale],
      [],
      ["456"],
    ),
    null,
  );
  const r = proofRow();
  delete r.plan.target.userId;
  assert.ok(verify(r, [sale], [], { ...pool, twitchId: "" }));
});
test("relink veto uses lastSeenAt, then updatedAt only if absent", () => {
  assert.equal(
    verify(proofRow(), [sale], [{ connected: true, lastSeenAt: later }]),
    null,
  );
  assert.equal(
    verify(proofRow(), [sale], [{ connected: true, updatedAt: later }]),
    null,
  );
  assert.equal(
    verify(
      proofRow(),
      [sale],
      [{ connected: true, lastSeenAt: "bad", updatedAt: sale }],
    ),
    null,
  );
  assert.equal(verify(proofRow(), [sale], [{ connected: true }]), null);
  assert.ok(
    verify(
      proofRow(),
      [sale],
      [{ connected: true, lastSeenAt: sale, updatedAt: later }],
    ),
  );
});
test("second reuse requires a NEW disconnect after the reuse-cycle sale", () => {
  assert.equal(verify(proofRow(), [sale, later]), null);
  const next = proofRow();
  next.finishedAt = new Date(+later + 1);
  assert.ok(verify(next, [sale, later]));
});
function context(proof = verify()) {
  const evidence = new Map(proof ? [["overwatch", proof]] : []);
  return {
    games: ["overwatch"],
    pools: [pool],
    byPool: new Map([[pool._id, evidence]]),
    byAccount: new Map([[pool._id, { pool, evidence }]]),
    campaigns: [
      { name: "Old", game: "Overwatch", startAt: sale },
      { name: "New", game: "Overwatch", startAt: later },
    ],
  };
}
test("lister evidence waives only soldGames; every other exclusion survives", () => {
  const check = (extra = {}) =>
    noclaimRelistEligibility({
      pool,
      game: "Overwatch",
      reuseEvidence: verify(),
      ...extra,
    });
  assert.equal(check().allowed, true);
  assert.equal(check({ reuseEvidence: null }).allowed, false);
  assert.equal(
    check({ reuseEvidence: { ...verify(), game: "rust" } }).allowed,
    false,
  );
  for (const extra of [
    { pool: { ...pool, manualSold: true } },
    { pool: { ...pool, claimedAt: null } },
    { ledgers: [{ status: "listed" }] },
    { ledgers: [{ status: "manual" }] },
    { ledgers: [{ status: "sold", soldAt: later }] },
    { ledgers: [{ status: "sold" }] },
    { botSales: [{ resellerId: "holder", soldAt: sale }] },
    { botSales: [{ soldAt: later }] },
    { botSales: [{ soldBulkOrderId: "order" }] },
    { pool: { ...pool, soldGames: [] }, botSales: [{ soldAt: sale }] },
  ])
    assert.equal(check(extra).allowed, false, JSON.stringify(extra));
  assert.equal(
    check({
      ledgers: [{ status: "sold", soldAt: sale, cycleClosedAt: finished }],
    }).allowed,
    true,
  );
});
test("only post-disconnect copies count; older copies of other games are untouched", () => {
  const drops = [
    { game: "Overwatch", awardedAt: sale },
    { game: "Overwatch", awardedAt: finished },
    { game: "Overwatch", awardedAt: later },
    { game: "Overwatch" },
    { game: "Rust", awardedAt: sale },
    { game: "Overwatch", campaign: "Old" },
    { game: "Overwatch", campaign: "New" },
  ];
  assert.deepEqual(reuse.filterDrops(drops, pool, context()), [
    drops[2],
    drops[4],
    drops[6],
  ]);
  const items = [
    {
      game: "Overwatch",
      qty: 5,
      waves: [
        { campaign: "Old", qty: 3 },
        { campaign: "New", qty: 2 },
      ],
    },
    { game: "Overwatch", qty: 100 },
    { game: "Rust", qty: 3 },
  ];
  assert.deepEqual(
    reuse
      .filterHoldingItems(items, pool, context())
      .map((i) => [i.game, i.qty]),
    [
      ["Overwatch", 2],
      ["Rust", 3],
    ],
  );
  assert.deepEqual(reuse.filterHoldingItems(items, pool, context(null)), [
    items[2],
  ]);
  const ambiguous = {
    ...context(),
    campaigns: [
      ...context().campaigns,
      { name: "New", game: "Overwatch", startAt: sale },
    ],
  };
  assert.equal(reuse.filterDrops([drops[6]], pool, ambiguous).length, 0);
  assert.equal(
    reuse.candidatePool(context(), { login: "Fixture", twitchId: "wrong" }),
    null,
  );
  assert.equal(
    reuse.matchesEvidence(verify(), { ...pool, twitchId: "456" }, "overwatch"),
    false,
  );
});
test("commitments before finishedAt become history; later/invalid commitments still block", () => {
  const row = { account: pool._id, game: "Overwatch", soldAt: sale };
  const opts = { reuseContext: context() },
    games = new Set(["overwatch"]);
  assert.equal(guard.takenFromRows([row], games, opts).size, 0);
  for (const soldAt of [finished, later, "bad", false, ""])
    assert.equal(
      guard.takenFromRows([{ ...row, soldAt }], games, opts).size,
      1,
    );
  assert.equal(
    guard.takenFromRows([{ ...row, soldAt: later }], games, {
      ...opts,
      ignoreSoldAt: later,
    }).size,
    0,
  );
  assert.equal(guard.takenFromRows([row], games).size, 1);
});
test("one projected batch reads closed ledger history, all DropLog sales and bot sold game", async (t) => {
  const queries = [];
  const find = (model, rows) =>
    t.mock.method(model, "find", (q, p) => {
      queries.push([model.modelName, q, p]);
      return { lean: async () => rows };
    });
  find(Bot, [
    {
      _id: "223456789012345678901234",
      login: "fixture",
      twitchId: "123",
      soldAt: sale,
      soldSetId: "323456789012345678901234",
    },
  ]);
  const testRead = find(Tests, [proofRow()]);
  find(Ledger, [
    {
      poolAccountId: pool._id,
      game: "Overwatch",
      status: "sold",
      soldAt: sale,
      cycleClosedAt: finished,
    },
  ]);
  find(Drop, [{ account: pool._id, game: "Overwatch", soldAt: sale }]);
  t.mock.method(Drop, "distinct", async () => ["Overwatch", "Rust", ""]);
  find(Sets, [{ _id: "323456789012345678901234", coverGame: "Overwatch" }]);
  const ctx = await reuse.loadEvidence(
    [
      { ...pool, password: "fixture-password" },
      {
        ...pool,
        _id: "423456789012345678901234",
        username: "Second",
        usernameLower: "second",
        clientSecret: "second-token",
        twitchId: "456",
      },
    ],
    { games: ["overwatch"] },
  );
  assert.ok(reuse.evidenceFor(ctx, pool, "overwatch"));
  assert.equal(testRead.mock.callCount(), 1);
  // Exact stored spellings (indexable), never a case-insensitive regex.
  assert.deepEqual(
    new Set(testRead.mock.calls[0].arguments[0].login.$in),
    new Set(["fixture", "Fixture", "second", "Second"]),
  );
  const dropQuery = queries.find(([n]) => n === "DropLog")[1];
  for (const branch of dropQuery.$or) {
    assert.deepEqual(branch.game.$in, ["Overwatch", "", null]);
    for (const v of Object.values(branch)) assert.equal(v instanceof RegExp, false);
    if (branch.login) for (const v of branch.login.$in) assert.equal(typeof v, "string");
  }
  const q = queries.find(([n]) => n === "UnclaimedAccount")[1];
  assert.equal("cycleClosedAt" in q, false);
  assert.deepEqual(Object.keys(testRead.mock.calls[0].arguments[0]), ["login"]);
  assert.ok(testRead.mock.calls[0].arguments[1]["plan.target"]);
  assert.equal(testRead.mock.calls[0].arguments[1].holdCipher, undefined);
  assert.equal(ctx.pools[0].clientSecret, undefined);
  assert.equal(ctx.pools[0].password, undefined);
  assert.equal(ctx.byAccount.get(pool._id).pool.clientSecret, undefined);
});
test("accounts with no disconnect test cost one test read and no history reads", async (t) => {
  const testRead = t.mock.method(Tests, "find", () => ({ lean: async () => [] }));
  for (const m of [Bot, Ledger, Drop, Sets])
    for (const method of ["find", "distinct"])
      t.mock.method(m, method, () => {
        throw Error("unexpected history read " + m.modelName + "." + method);
      });
  const ctx = await reuse.loadEvidence([pool], { games: ["overwatch"] });
  assert.equal(testRead.mock.callCount(), 1);
  assert.equal(reuse.evidenceFor(ctx, pool, "overwatch"), null);
  // Still present (empty), so the sold-game guard keeps its stricter rule.
  assert.ok(ctx.byAccount.get(pool._id));
  assert.equal(ctx.byAccount.get(pool._id).evidence.size, 0);
});
test("OFF exception and guard prep add ZERO model reads and preserve original query identity", async (t) => {
  t.mock.method(settings, "getAutoFarm", () => ({
    reuseDisconnectedSoldGames: [],
  }));
  for (const m of [Pool, Bot, Ledger, Drop, Tests, Sets])
    for (const method of ["find", "distinct"])
      t.mock.method(m, method, () => {
        throw Error("unexpected OFF read " + m.modelName + "." + method);
      });
  const clause = { soldGames: { $ne: "overwatch" } };
  assert.equal(await reuse.farmExclusion("Overwatch", {}, clause), clause);
  assert.equal(
    await guard.prepareReuseContext([pool._id], {
      items: [{ game: "Overwatch" }],
    }),
    null,
  );
  assert.equal(await reuse.forCandidates([{ login: "fixture" }]), null);
  assert.deepEqual(
    await require("../utils/recycledReusePreview").countRecycledReuseAllowance(
      {},
    ),
    { chunkA: 0, chunkB: 0, chunkC: {}, historicalLedgersBlocked: 0 },
  );
});

test("OFF actual managed, farm2 and no-claim count/claim keep original filters and zero added reads", async (t) => {
  t.mock.method(settings, "getAutoFarm", () => ({
    reuseDisconnectedSoldGames: [],
    poolReserve: 0,
  }));
  const integrity = require("../utils/fleetIntegrity"),
    pristine = require("../utils/pristineReserve");
  t.mock.method(integrity, "claimFence", async () => ({
    exclude: [],
    taken: new Map(),
  }));
  t.mock.method(integrity, "readNoclaimHomes", async () => new Map());
  t.mock.method(integrity, "reportFencedRows", async () => {});
  t.mock.method(pristine, "farmClaimFilter", async () => ({}));
  t.mock.method(pristine, "farmGuard", async () => ({ protect: 0 }));
  t.mock.method(Ledger, "distinct", async () => []);
  for (const m of [Pool, Bot, Drop, Tests, Sets])
    t.mock.method(m, "find", () => {
      throw Error("OFF added read " + m.modelName);
    });
  const claim = t.mock.method(Pool, "findOneAndUpdate", async () => null);
  const count = t.mock.method(Pool, "countDocuments", async () => 0);
  const brain = require("../utils/autoFarmer");
  await brain.claimPoolAccounts(1, "auto-farm: Overwatch (fixture)", {
    preferGame: "Overwatch",
  });
  assert.equal(claim.mock.callCount(), 2); // recycled pass, generic pass
  for (const call of claim.mock.calls)
    assert.deepEqual(call.arguments[0].$and[0].soldGames, { $ne: "overwatch" });
  await require("../utils/farm2/steps/decide").recycledPoolCount("Overwatch");
  assert.deepEqual(count.mock.calls[0].arguments[0].$and[0].soldGames, {
    $ne: "overwatch",
  });
  const fleet = require("../utils/noclaimFleet");
  await fleet.spendable("Overwatch");
  await fleet.claimForGame("Overwatch", 1);
  assert.deepEqual(
    count.mock.calls[1].arguments[0].$and[0],
    fleet.readyPoolQuery("Overwatch"),
  );
  assert.deepEqual(
    claim.mock.calls[2].arguments[0].$and[0],
    fleet.readyPoolQuery("Overwatch"),
  );
});

test("OFF actual soldGameGuard keeps legacy twin/drop reads and legacy result", async (t) => {
  t.mock.method(settings, "getAutoFarm", () => ({
    reuseDisconnectedSoldGames: [],
  }));
  t.mock.method(
    require("../utils/accountTwins"),
    "twinIndex",
    async () => new Map(),
  );
  for (const m of [Pool, Bot, Tests, Sets, Ledger])
    t.mock.method(m, "find", () => {
      throw Error("OFF added read " + m.modelName);
    });
  const read = t.mock.method(Drop, "find", () => ({
    lean: async () => [{ account: pool._id, game: "Overwatch", soldAt: sale }],
  }));
  assert.deepEqual(
    await guard.sameGameTakenAccounts([pool._id], {
      items: [{ game: "Overwatch" }],
    }),
    new Set([pool._id]),
  );
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual(read.mock.calls[0].arguments[1], {
    account: 1,
    itemKey: 1,
    game: 1,
    soldAt: 1,
    soldSetId: 1,
    soldToUsername: 1,
  });
});

test("OFF actual operator retains sold-game rejection with ZERO added model reads", async (t) => {
  const Module = require("node:module"),
    originalLoad = Module._load;
  const renter = {
    _id: "holder",
    username: "holder",
    botHost: "fixture",
    botFile: "fixture.json",
    maxAccounts: 10,
  };
  const stack = {
    host: "fixture",
    file: "fixture.json",
    remaining: 10,
    accounts: 0,
    running: true,
  };
  t.mock.method(settings, "getAutoFarm", () => ({
    reuseDisconnectedSoldGames: [],
  }));
  t.mock.method(require("../models/Renter"), "findOne", async () => renter);
  t.mock.method(
    require("../models/RenterAccount"),
    "countDocuments",
    async () => 0,
  );
  t.mock.method(require("../utils/botHosts"), "resolveHost", () => ({
    id: "fixture",
  }));
  for (const m of [Pool, Bot, Ledger, Drop, Tests, Sets])
    t.mock.method(m, "find", () => {
      throw Error("OFF added read " + m.modelName);
    });
  let moves = 0;
  Module._load = function (request, parent, isMain) {
    if (
      parent?.filename.endsWith("/utils/operatorFarm.js") &&
      request === "../routes/renterAdminRoutes"
    )
      return {
        rentalStackOptions: async () => ({ bots: [stack] }),
        usableForHolder: () => true,
        gatherPoolEligibility: async () => ({
          eligible: [{ ...pool, status: "available" }],
        }),
        movePoolAccountToRenter: async () => {
          moves++;
          return "fixture";
        },
      };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    await assert.rejects(
      require("../utils/operatorFarm").farmFreshAccounts({
        game: "Overwatch",
        days: 1,
        count: 1,
      }),
      /No eligible pristine/,
    );
    assert.equal(moves, 0);
  } finally {
    Module._load = originalLoad;
  }
});
