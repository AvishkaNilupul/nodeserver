const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
async function harness(fn) {
  const filename = require.resolve("../utils/eldoradoFulfiller"),
    original = Module._load,
    claimed = [];
  const inputs = [
    { accountId: "a", login: "first" },
    { accountId: "b", login: "second" },
  ];
  const stubs = {
    "../models/MarketplaceListing": {},
    "../models/BotAccount": {
      findById: (id) => ({
        lean: async () => ({
          login: id === "a" ? "first" : "second",
          credPassword: "synthetic",
        }),
      }),
    },
    "../routes/shopRoutes": { availableAccountsForSet: async () => inputs },
    "../utils/listedLogins": {
      loginsOnActiveListings: async () => new Set(),
      notListed: (rows) => rows,
    },
    "../utils/secretBox": { decrypt: (x) => x },
    "../utils/dropReservation": {
      reserveSetOnAccount: async (id, set, opts) => {
        claimed.push({ id, set, opts });
        return true;
      },
      releaseSetForAccounts: async () => {},
      releaseAccountsForTag: async () => {
        throw Error("must not release tags");
      },
    },
    "../utils/settings": {},
    "../utils/marketplaces": {},
    "../models/UnclaimedAccount": {},
    "../utils/eldoradoFarmService": {},
  };
  const map = new Map(
    Object.entries(stubs).map(([key, value]) => [require.resolve(key), value]),
  );
  Module._load = function (request, parent) {
    let id;
    try {
      id = Module._resolveFilename(request, parent);
    } catch {}
    return map.has(id) ? map.get(id) : original.apply(this, arguments);
  };
  delete require.cache[filename];
  try {
    return await fn(require(filename), claimed, inputs);
  } finally {
    Module._load = original;
    delete require.cache[filename];
  }
}
test("shared archive claimer preserves existing default marketplace selection and claim tag", async () =>
  harness(async (eld, claimed) => {
    const out = await eld.claimAccountsForSet({ _id: "set" }, 1);
    assert.equal(out[0].login, "first");
    assert.equal(claimed.length, 1);
    assert.equal(claimed[0].id, "a");
    assert.equal(claimed[0].opts.soldToUsername, "eldorado");
  }));
test("G2G optional available filter excludes held candidates before any reservation", async () =>
  harness(async (eld, claimed) => {
    const out = await eld.claimAccountsForSet({ _id: "set" }, 1, {
      claimTag: "g2g",
      candidateFilter: async (candidates) =>
        candidates.filter((row) => row.accountId === "b"),
    });
    assert.equal(out[0].login, "second");
    assert.deepEqual(
      claimed.map((x) => x.id),
      ["b"],
    );
    assert.equal(claimed[0].opts.soldToUsername, "g2g");
  }));
test("a refused or failing candidate lookup makes no fresh claims", async () =>
  harness(async (eld, claimed) => {
    assert.deepEqual(
      await eld.claimAccountsForSet({ _id: "set" }, 1, {
        candidateFilter: async () => [],
      }),
      [],
    );
    await assert.rejects(
      eld.claimAccountsForSet({ _id: "set" }, 1, {
        candidateFilter: async () => {
          throw Error("lookup unavailable");
        },
      }),
      /lookup unavailable/,
    );
    assert.equal(claimed.length, 0);
  }));
