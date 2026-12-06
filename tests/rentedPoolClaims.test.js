const test = require("node:test");
const assert = require("node:assert/strict");
const RenterAccount = require("../models/RenterAccount");
const AvailableAccount = require("../models/AvailableAccount");
const renters = require("../utils/rentedAccounts");
test("pool rental claims remain excluded without a current renter row, by token and normalized login", async () => {
  const rf = RenterAccount.find,
    pf = AvailableAccount.find;
  try {
    RenterAccount.find = () => ({
      lean: async () => [{ login: "current", clientSecret: "current-token" }],
    });
    AvailableAccount.find = (query, projection) => {
      assert.equal(query.status, "claimed");
      assert.ok(
        query.claimedNote.test("Rented to test-renter until 2026-12-31"),
      );
      assert.ok(!query.claimedNote.test("returned from rental"));
      assert.deepEqual(projection, { clientSecret: 1, username: 1 });
      return {
        lean: async () => [
          { username: " OrphanClaim ", clientSecret: "held-token" },
        ],
      };
    };
    const idx = await renters.rentedIndex({ fresh: true });
    assert.ok(renters.isRented(idx, { login: "current" }));
    assert.ok(renters.isRented(idx, { login: "orphanclaim" }));
    assert.ok(
      renters.isRented(idx, { clientSecret: "held-token", login: "renamed" }),
    );
    assert.ok(!renters.isRented(idx, { login: "free-stock" }));
  } finally {
    RenterAccount.find = rf;
    AvailableAccount.find = pf;
    renters.__resetCache();
  }
});
test("a failed pool read refuses the stock index instead of treating every account as available", async () => {
  const rf = RenterAccount.find,
    pf = AvailableAccount.find;
  try {
    RenterAccount.find = () => ({ lean: async () => [] });
    AvailableAccount.find = () => ({
      lean: async () => {
        throw new Error("pool unavailable");
      },
    });
    await assert.rejects(
      renters.rentedIndex({ fresh: true }),
      /pool unavailable/,
    );
  } finally {
    RenterAccount.find = rf;
    AvailableAccount.find = pf;
    renters.__resetCache();
  }
});
