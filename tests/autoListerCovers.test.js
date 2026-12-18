// Exercise the real event/stack publisher with entirely local stand-ins.
const test = require("node:test");
const assert = require("node:assert/strict");

test("regular auto-list covers", async (t) => {
  const settings = require("../utils/settings");
  const mp = require("../utils/marketplaces");
  const covers = require("../utils/listingCover");
  const reservations = require("../utils/dropReservation");
  const rows = require("../models/MarketplaceListing");
  const set = {
    _id: "set",
    coverGame: "Overwatch 2",
    items: [{ game: "Overwatch 2", name: "Tier Skip", qty: 2 }],
  };
  const bundle = {
    set,
    task: { game: set.coverGame, save: async () => {} },
    accounts: ["one", "two"].map((login) => ({ login, accountId: login })),
    descriptions: { gameflip: "A", ggsel: "B" },
    title: "Overwatch 2 Twitch Drops",
    price: 2,
    split: { holdBack: 0 },
  };

  // autoLister captures these functions by reference on import.
  const reserve = t.mock.method(
    reservations,
    "reserveSetOnAccount",
    async () => true,
  );
  t.mock.method(
    require("../utils/gameflipFulfiller"),
    "gameflipCodeHeldLogins",
    async () => new Set(),
  );
  t.mock.method(
    require("../utils/pricingEvidence"),
    "evidenceFor",
    async () => ({}),
  );
  t.mock.method(rows, "create", async () => ({}));
  t.mock.method(settings, "getAutoFarm", () => ({ ggselEnabled: true }));
  t.mock.method(mp, "ggselResolveCategoryId", async () => "test");
  const {
    publishStackedListing,
    retryMissingSecondaries,
  } = require("../utils/autoLister");

  const calls = [];
  const render = t.mock.method(
    covers,
    "buildSetCover",
    async () => "cover.png",
  );
  t.mock.method(mp, "gameflipPublish", async ({ imagePath }) => {
    calls.push(["primary", imagePath]);
    return { externalId: "primary" };
  });
  t.mock.method(mp, "ggselPublish", async ({ coverImagePath }) => {
    calls.push(["secondary", coverImagePath]);
    return { externalId: "secondary" };
  });
  t.mock.method(require("fs/promises"), "unlink", async (path) => {
    calls.push(["cleanup", path]);
  });

  await t.test(
    "one claimed cover is shared and cleaned after both uploads",
    async () => {
      await publishStackedListing(bundle);
      assert.equal(render.mock.callCount(), 1);
      assert.deepEqual(render.mock.calls[0].arguments, [
        set,
        { kind: "claimed", marketplace: "eldorado", showTotal: false },
      ]);
      assert.deepEqual(calls.splice(0), [
        ["primary", "cover.png"],
        ["secondary", "cover.png"],
        ["cleanup", "cover.png"],
      ]);
    },
  );

  await t.test(
    "a failed reservation still releases the temporary cover",
    async () => {
      reserve.mock.mockImplementationOnce(async () => {
        throw new Error("unavailable");
      });
      await assert.rejects(publishStackedListing(bundle), /unavailable/);
      assert.deepEqual(calls.splice(0), [["cleanup", "cover.png"]]);
    },
  );

  await t.test(
    "if both renderers fail, publishing can continue without an image",
    async () => {
      render.mock.mockImplementationOnce(async () => {
        throw new Error("no image");
      });
      await publishStackedListing(bundle);
      assert.deepEqual(calls.splice(0), [
        ["primary", ""],
        ["secondary", ""],
      ]);
    },
  );

  await t.test(
    "the global pause blocks secondary retries before rendering",
    async (ctx) => {
      ctx.mock.method(settings, "getAutoFarm", () => ({
        autoListSkipGames: ["*"],
      }));
      const previous = render.mock.callCount();
      assert.equal(await retryMissingSecondaries(bundle.task), null);
      assert.equal(render.mock.callCount(), previous);
      assert.deepEqual(calls, []);
    },
  );
});
