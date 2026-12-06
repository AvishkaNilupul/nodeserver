const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
test("Epic proof source exposes only in-process login identities for distinct coverage", async () => {
  const file = require.resolve("../utils/epicG2g"),
    original = Module._load;
  const models = [
    "EpicAccount",
    "EpicSalesState",
    "EpicG2gUnit",
    "BuyerMailSession",
  ];
  const stubs = Object.fromEntries(
    models.map((name) => [require.resolve("../models/" + name), {}]),
  );
  stubs[require.resolve("../models/EpicSalesState")] = {
    db: { readyState: 1 },
  };
  stubs[require.resolve("../models/EpicSale")] = {
    findOne: () => ({
      lean: async () => ({
        accounts: [
          { login: "First", epicAccountId: "same-id" },
          { login: " first ", epicAccountId: "same-id" },
          { login: "Second", epicAccountId: "other-id" },
        ],
        deliveredAt: new Date(),
      }),
    }),
  };
  stubs[require.resolve("../utils/epicSales")] = {};
  stubs[require.resolve("../utils/marketplaces")] = {};
  Module._load = function (request, parent) {
    if (request === "mongoose") return { connection: { readyState: 1 } };
    let key;
    try {
      key = Module._resolveFilename(request, parent);
    } catch {}
    return Object.hasOwn(stubs, key)
      ? stubs[key]
      : original.apply(this, arguments);
  };
  delete require.cache[file];
  try {
    const proof = await require(file).proofFor("proof-order");
    assert.deepEqual(proof.identityLogins, ["First", " first ", "Second"]);
    assert.equal(proof.accounts, 2);
  } finally {
    Module._load = original;
    delete require.cache[file];
  }
});
