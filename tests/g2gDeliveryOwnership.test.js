const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
async function loaded(target, stubs, fn) {
  const filename = require.resolve(target),
    original = Module._load;
  const resolved = new Map(
    Object.entries(stubs).map(([name, value]) => [
      require.resolve(name),
      value,
    ]),
  );
  Module._load = function (request, parent) {
    let key;
    try {
      key = Module._resolveFilename(request, parent);
    } catch {}
    return resolved.has(key)
      ? resolved.get(key)
      : original.apply(this, arguments);
  };
  delete require.cache[filename];
  try {
    return await fn(require(filename));
  } finally {
    Module._load = original;
    delete require.cache[filename];
  }
}
function stubs(extra = {}) {
  return {
    "../models/MarketplaceListing": { exists: async () => true },
    "../utils/g2gStockEligibility": {
      inspectArchiveUnits: async (_listing, units, opts) => {
        assert.equal(opts.orderId, "order");
        return {eligible: units, rejected: []};
      },
    },
    "../utils/rentedAccounts": {
      rentedIndex: async () => ({}), isRented: () => false,
    },
    ...extra,
  };
}
const listing = { _id: "listing", set: "set" },
  unit = { orderId: "order", accountId: "id", login: "account" };
test("archive disclosure delegates exact unit and order to the same stock predicate", async () => {
  let observed;
  await loaded("../utils/g2gDeliveryOwnership", stubs({
    "../utils/g2gStockEligibility": {
      inspectArchiveUnits: async (row, units, options) => {
        observed = {row, units, options};
        return {eligible: [], rejected: [{unit: units[0], reason: "advertised rewards are expired"}]};
      },
    },
  }), async mod => {
    await assert.rejects(mod.assertOutstandingOwnership(listing,unit,"order"),/advertised rewards are expired/);
    assert.equal(observed.row,listing); assert.equal(observed.units[0],unit); assert.equal(observed.options.orderId,"order");
  });
});
test("archive disclosure refuses a missing persisted order reservation before reading stock", async()=>{
  await loaded("../utils/g2gDeliveryOwnership",stubs({
    "../models/MarketplaceListing":{exists:async()=>false},
    "../utils/g2gStockEligibility":{inspectArchiveUnits:async()=>{throw Error("must not inspect")}},
  }),mod=>assert.rejects(mod.assertOutstandingOwnership(listing,unit,"order"),/no longer belongs/));
});

test("supplied ownership requires exact sold ledger owner and decrypts current identity for rental exclusion", async () => {
  let query;
  await loaded(
    "../utils/g2gDeliveryOwnership",
    stubs({
      "../models/SuppliedAccount": {
        findOne: (q) => {
          query = q;
          return {
            lean: async () => ({ login: "account", clientSecret: "encrypted" }),
          };
        },
      },
      "../utils/secretBox": {
        decrypt: (x) => (x === "encrypted" ? "current-identity" : x),
      },
      "../utils/rentedAccounts": {
        rentedIndex: async () => ({}),
        isRented: (_i, a) => a.clientSecret === "current-identity",
      },
    }),
    async (mod) => {
      await assert.rejects(
        mod.assertOutstandingOwnership(
          { ...listing, accountOffer: "offer" },
          { ...unit, accountId: "", contentId: "ledger" },
          "order",
        ),
        /rental hold/,
      );
      assert.equal(query.orderId, "order");
      assert.equal(query.offer, "offer");
      assert.equal(query.market, "g2g");
      assert.deepEqual(query.status, { $in: ["sold", "fed"] });
    },
  );
});
test("no-claim ownership requires sold/listing/order ledger anchor and refuses unresolved pool rental", async () => {
  let query;
  await loaded(
    "../utils/g2gDeliveryOwnership",
    stubs({
      "../utils/noclaimStock": { orderNote: (market, id) => market + ":" + id },
      "../models/UnclaimedAccount": {
        findOne: (q) => {
          query = q;
          return {
            lean: async () => ({ login: "account", poolAccountId: "pool" }),
          };
        },
      },
      "../models/AvailableAccount": {
        findById: () => ({
          lean: async () => ({
            username: "account",
            clientSecret: "token",
            claimedNote: "rented to person",
          }),
        }),
      },
    }),
    async (mod) => {
      await assert.rejects(
        mod.assertOutstandingOwnership(
          { ...listing, noclaimStock: true },
          { ...unit, contentId: "ledger" },
          "order",
        ),
        /rental hold/,
      );
      assert.equal(query.status, "sold");
      assert.equal(query.manualListing, "listing");
      assert.equal(query.note, "g2g:order");
    },
  );
});

test("chat searches past the newest thirty messages for a manually pasted account", async () => {
  const chat = require("../utils/g2gChat");
  let page = 0;
  const channel = {
    createPreviousMessageListQuery: () => ({
      hasNext: true,
      load: async () =>
        ++page === 1
          ? Array.from({ length: 100 }, (_, i) => ({
              createdAt: 2000 + i,
              message: "newer",
              sender: { userId: "buyer" },
            }))
          : [
              {
                createdAt: 1500,
                message: "exact planned body",
                sender: { userId: "seller" },
              },
            ],
    }),
  };
  assert.equal(
    await chat.__test.alreadyInChannel(
      channel,
      "seller",
      "exact planned body",
      new Date(1000),
    ),
    true,
  );
  assert.equal(page, 2);
});
test("chat refuses incomplete or unreadable history instead of interpreting it as unsent", async () => {
  const chat = require("../utils/g2gChat");
  await assert.rejects(
    chat.__test.alreadyInChannel(
      {
        createPreviousMessageListQuery: () => ({
          load: async () => [{ createdAt: 2000 }],
        }),
      },
      "seller",
      "body",
      new Date(1000),
    ),
    /could not establish/,
  );
  await assert.rejects(
    chat.__test.alreadyInChannel(
      {
        createPreviousMessageListQuery: () => ({
          load: async () => {
            throw Error("history offline");
          },
        }),
      },
      "seller",
      "body",
      new Date(1000),
    ),
    /history offline/,
  );
});
test("chat runs ownership check after channel/history awaits immediately before actual SDK send", async () => {
  const sequence = [];
  const channel = {
    url: "g2g_dm_seller_buyer",
    customType: "dm",
    memberCount: 2,
    members: [{ userId: "seller" }, { userId: "buyer" }],
    createPreviousMessageListQuery: () => ({
      hasNext: false,
      load: async () => {
        sequence.push("history");
        return [];
      },
    }),
    sendUserMessage: () => {
      sequence.push("SEND");
      throw Error("must not disclose");
    },
  };
  await loaded(
    "../utils/g2gChat",
    {
      "../utils/marketplaces": {
        g2gSellerId: () => "seller",
        g2gChatProfile: async () => ({
          session_tokens: [{ session_token: "fixture" }],
        }),
      },
      "@sendbird/chat": {
        default: {
          init: () => ({
            connect: async () => sequence.push("connect"),
            disconnect: async () => {},
            groupChannel: {
              createMyGroupChannelListQuery: () => ({
                next: async () => [channel],
              }),
            },
          }),
        },
      },
      "@sendbird/chat/groupChannel": { GroupChannelModule: class {} },
    },
    async (chat) => {
      await assert.rejects(
        chat.sendToBuyer("buyer", "body", {
          since: new Date(1000),
          beforeSend: async () => {
            sequence.push("ownership");
            throw Error("rental acquired");
          },
        }),
        /rental acquired/,
      );
      assert.deepEqual(sequence, ["connect", "history", "ownership"]);
    },
  );
});
test('an archive unit with no source bundle cannot bypass identity checks as a nonarchive lane',async()=>{
 await loaded('../utils/g2gDeliveryOwnership',stubs(),mod=>assert.rejects(mod.assertOutstandingOwnership({...listing,set:null},unit,'order'),/bundle reservation cannot be established/));
});
