const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { publicRow, buildUpdate, blockers } =
  require("../routes/leagueAccountRoutes")._internal;
const { createRouter } = require("../routes/leagueAccountRoutes");
const {
  validate,
  importAccount,
} = require("../tools/league-signup/cloud-import.cjs");

const id = "6f0000000000000000000001";
const base = {
  _id: id,
  localId: "league-fixture-123",
  accountName: "Fixture",
  stage: "signup_pending",
  requestedServer: "JP1",
  requestedCountry: "JP",
  proxyCountry: "JP",
  password: "private-password",
  email: "private@example.test",
  birthDate: "1994-01-01",
};
const pending = {
  version: 1,
  account: {
    localId: base.localId,
    accountName: base.accountName,
    status: "reserved",
    password: "fixture-secret",
    email: "fixture@outlook.com",
    birthDate: "1994-01-01",
    requestedCountry: "JP",
    proxyCountry: "JP",
    requestedServer: "JP1",
  },
};

function memoryCollection() {
  const rows = new Map();
  const matches = (row, filter) =>
    Object.entries(filter).every(([key, value]) => row[key] === value);
  return {
    rows,
    async updateOne(filter, update) {
      let row = rows.get(filter.localId);
      if (!row && update.$setOnInsert) {
        if (
          [...rows.values()].some(
            (value) => value.loginKey === update.$setOnInsert.loginKey,
          )
        ) {
          const error = Error("duplicate");
          error.code = 11000;
          throw error;
        }
        row = { _id: id, ...structuredClone(update.$setOnInsert) };
        rows.set(filter.localId, row);
      }
      if (row && matches(row, filter) && update.$set)
        Object.assign(row, update.$set);
      return {};
    },
    async findOne(filter) {
      const row = rows.get(filter.localId);
      return row && matches(row, filter) ? row : null;
    },
  };
}

test("requested server never satisfies League setup checks or leaks saved credentials", () => {
  const row = publicRow(base);
  const serialized = JSON.stringify(row);
  for (const secret of [base.password, base.email, base.birthDate])
    assert.ok(!serialized.includes(secret));
  assert.ok(row.blockers.includes("Signup unfinished"));
  const created = {
    ...base,
    stage: "stock",
    requestedServer: "JP1",
    country: "JP",
    gameServer: "JP1",
    regionCheckedAt: new Date(),
    loginVerifiedAt: new Date(),
    emailVerified: true,
  };
  assert.ok(blockers(created).includes("Complete initial League setup"));
  assert.equal(
    blockers({
      ...created,
      gameInitialized: true,
      gameInitializedAt: new Date(),
    }).length,
    0,
  );
  assert.ok(
    blockers({
      ...created,
      stage: "listed",
      gameInitialized: true,
      gameInitializedAt: new Date(),
    }).length,
  );
  assert.throws(
    () =>
      buildUpdate(
        { gameInitialized: true, gameEvidence: "Client setup" },
        base,
      ),
    /Complete signup/,
  );
  assert.throws(
    () =>
      buildUpdate(
        {
          regionCheck: {
            country: "JP",
            gameServer: "JP1",
            evidence: "Profile",
          },
        },
        base,
      ),
    /Complete signup/,
  );
});

test("League checks require actual evidence and preserve unknown numeric fields", () => {
  const current = { ...base, stage: "stock" };
  assert.throws(
    () => buildUpdate({ gameInitialized: true }, current),
    /evidence/,
  );
  assert.throws(
    () => buildUpdate({ gameInitialized: "true" }, current),
    /Invalid League/,
  );
  assert.throws(
    () =>
      buildUpdate(
        {
          regionCheck: { country: "JP", gameServer: "AP", evidence: "Client" },
        },
        current,
      ),
    /supported League server/,
  );
  assert.throws(
    () =>
      buildUpdate(
        { regionCheck: { country: "JP", gameServer: "JP1", evidence: "" } },
        current,
      ),
    /evidence/,
  );
  assert.throws(() => buildUpdate({ level: "30" }, current), /Invalid level/);
  assert.deepEqual(
    buildUpdate({ level: null, skinCount: 0, championCount: null }, current),
    {
      level: null,
      skinCount: 0,
      championCount: null,
      inventoryCheckedAt: null,
      inventoryEvidence: "",
    },
  );
  const rechecked = buildUpdate(
    {
      skinCount: 0,
      inventoryCheck: "Observed native collection and currency balances",
    },
    current,
  );
  assert.ok(rechecked.inventoryCheckedAt instanceof Date);
  assert.equal(
    rechecked.inventoryEvidence,
    "Observed native collection and currency balances",
  );
  const update = buildUpdate(
    {
      gameInitialized: true,
      gameEvidence: "League client profile opened after setup",
      regionCheck: {
        country: "JP",
        gameServer: "JP1",
        evidence: "Riot profile and League client",
      },
      loginVerified: true,
      emailVerified: true,
      stage: "listed",
    },
    current,
  );
  assert.equal(update.gameInitialized, true);
  assert.equal(update.gameServer, "JP1");
  assert.ok(update.gameInitializedAt instanceof Date);
  assert.ok(update.loginVerifiedAt instanceof Date);
  assert.equal(update.stage, undefined);
});

test("League imports retain one identity and preserve sold, verified and operator-owned data on retries", async () => {
  const collection = memoryCollection();
  const run = (payload) =>
    importAccount({
      payload,
      collection,
      encrypt: (value) => "encrypted:" + value,
    });
  assert.equal((await run(pending)).stage, "signup_pending");
  const row = collection.rows.get(base.localId);
  assert.match(row.password, /^encrypted:/);
  assert.match(row.email, /^encrypted:/);
  assert.equal(row.gameServer, null);
  assert.equal(row.gameInitialized, false);
  assert.equal(row.level, null);
  assert.equal(row.emailVerified, false);
  row.notes = "Preserve operator notes";
  const completed = {
    version: 1,
    account: {
      ...pending.account,
      status: "created",
      completedAt: "2026-11-29T15:00:00Z",
    },
  };
  assert.equal((await run(completed)).stage, "stock");
  assert.equal(row.notes, "Preserve operator notes");
  assert.equal(collection.rows.size, 1);
  row.gameServer = "JP1";
  row.gameInitialized = true;
  row.stage = "listed";
  await run(completed);
  assert.equal(row.stage, "listed");
  assert.equal(row.gameInitialized, true);
  row.stage = "sold";
  row.soldAt = new Date();
  await run(completed);
  assert.equal(row.stage, "sold");
  assert.ok(row.soldAt);
  await assert.rejects(
    run({
      version: 1,
      account: { ...completed.account, localId: "another-123" },
    }),
    /Duplicate/,
  );
  await assert.rejects(
    run({
      version: 1,
      account: { ...completed.account, requestedServer: "NA1" },
    }),
    /mismatched/,
  );
  assert.equal(row.requestedServer, "JP1");
  assert.equal(collection.rows.size, 1);
});

test("import validation rejects invalid targets and completion while ignoring injected game verification", async () => {
  for (const change of [
    { requestedServer: "KR" },
    { requestedCountry: "ZZ" },
    { birthDate: "1994-02-31" },
    { password: "enc:fixture" },
  ]) {
    assert.throws(() =>
      validate({ version: 1, account: { ...pending.account, ...change } }),
    );
  }
  assert.throws(
    () =>
      validate({
        version: 1,
        account: { ...pending.account, status: "created" },
      }),
    /Missing completion/,
  );
  const collection = memoryCollection();
  await importAccount({
    payload: {
      version: 1,
      account: {
        ...pending.account,
        gameInitialized: true,
        gameServer: "JP1",
        level: 30,
      },
    },
    collection,
    encrypt: (value) => "encrypted:" + value,
  });
  const row = collection.rows.get(base.localId);
  assert.equal(row.gameInitialized, false);
  assert.equal(row.gameServer, null);
  assert.equal(row.level, null);
});

test("normal League HTTP routes enforce operator scope, category check and stock concurrency", async (t) => {
  let checks = 0;
  let stored = null;
  let account = { ...base };
  let writes = 0;
  const query = (data) => ({
    sort() {
      return this;
    },
    limit() {
      return this;
    },
    lean: async () => data,
  });
  const AccountModel = {
    find: () => query([account]),
    findById: () => query(account),
    findOneAndUpdate: () => {
      writes++;
      return query(null);
    },
  };
  const StateModel = {
    findById: () => query(stored),
    updateOne: async (_filter, update) => {
      stored = update.$set;
    },
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = req.get("x-test-role")
      ? { admin: { role: req.get("x-test-role") } }
      : {};
    next();
  });
  app.use(
    createRouter({
      AccountModel,
      StateModel,
      eld: {
        epicPermission: async (game) => {
          assert.equal(game, "17");
          checks++;
          return {
            canSell: true,
            epicIsHighRisk: false,
            allowHighRiskOffers: false,
            error: "",
          };
        },
      },
    }),
  );
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "x-test-role": "superadmin",
  };
  assert.equal(
    (
      await fetch(url + "/api/league/accounts", {
        headers: { Accept: "application/json" },
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await fetch(url + "/api/league/accounts", {
        headers: { ...headers, "x-test-role": "admin" },
      })
    ).status,
    403,
  );
  const data = await fetch(url + "/api/league/accounts", { headers }).then(
    (response) => response.json(),
  );
  assert.equal(data.summary.completed, 0);
  assert.equal(data.summary.pending, 1);
  assert.equal(data.summary.ready, 0);
  assert.equal(data.accounts[0].password, undefined);
  assert.ok(data.servers.some((server) => server.code === "JP1"));
  const checked = await fetch(url + "/api/league/eldorado/check", {
    method: "POST",
    headers,
    body: "{}",
  }).then((response) => response.json());
  assert.equal(checked.permission.canSell, true);
  assert.equal(stored.restricted, false);
  assert.equal(checks, 1);
  const patch = (body) =>
    fetch(url + "/api/league/accounts/" + id, {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    });
  assert.equal((await patch({ emailVerified: true })).status, 400);
  assert.equal(writes, 0);
  account = { ...base, stage: "listed" };
  assert.equal((await patch({ notes: "change" })).status, 409);
  assert.equal(writes, 0);
  account = { ...base, stage: "stock" };
  assert.equal((await patch({ notes: "change" })).status, 409);
  assert.equal(writes, 1);
  assert.equal(
    (
      await fetch(url + "/api/league/eldorado/check", {
        method: "POST",
        headers: { ...headers, Origin: "https://attacker.test" },
        body: "{}",
      })
    ).status,
    403,
  );
  assert.equal(checks, 1);
});
