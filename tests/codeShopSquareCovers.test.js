"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const sharp = require("sharp");
const {
  createSquareCoverSwap,
  installSessionGuards,
  parseOptions,
  emptyCounters,
} = require("../utils/codeShop/squareCovers");

function image(prefix) {
  return {
    smallImage: prefix + "-small",
    largeImage: prefix + "-large",
    originalSizeImage: prefix + "-original",
  };
}

function live(id) {
  return {
    offerState: "Active",
    offerTitle: id + " title",
    mainOfferImage: image("old-" + id),
    quantity: 8,
    pricePerUnit: { amount: 1.99 },
    secret: "sensitive-test-value",
  };
}

// Evaluate the actual filters and sort keys against a mixed catalog.
function model(rows) {
  const match = (row, filter) => Object.entries(filter).every(([key, value]) => row[key] === value);
  return {
    exists: async (filter) => rows.some((row) => match(row, filter)),
    find(filter) {
      const found = rows.filter((row) => match(row, filter));
      return {
        sort(keys) {
          found.sort((a, b) => {
            for (const [key, direction] of Object.entries(keys)) {
              if (a[key] !== b[key]) return (a[key] < b[key] ? -1 : 1) * direction;
            }
            return 0;
          });
          return this;
        },
        select() {
          return this;
        },
        lean: async () => found,
      };
    },
  };
}

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "square-swap-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const out = path.join(root, "out");
  const products = ["c", "b", "a", "paused", "orphan"].map((id) => ({
    _id: id,
    offer: id === "orphan" ? null : "account-" + id,
    name: "Product " + id,
    createdAt: id,
    status: id === "paused" ? "paused" : "active",
  }));
  const rows = products.map(({ _id, offer }) => ({
    _id: "row-" + _id,
    externalId: _id,
    accountOffer: offer,
    title: "Row " + _id,
    marketplace: "eldorado",
    status: "active",
  }));
  rows.push(
    { ...rows[0], marketplace: "playerauctions", externalId: "foreign" },
    { ...rows[0], status: "delisted", externalId: "closed" },
  );
  const state = { reads: [], uploads: [], updates: [], renders: [], sleeps: [], logs: [], loads: 0 };
  const offers = Object.fromEntries(["a", "b", "c"].map((id) => [id, live(id)]));
  const api = {
    async eldoradoOffer(id) {
      state.reads.push(id);
      return offers[id];
    },
    async eldoradoUploadImage(file) {
      state.uploads.push(file);
      assert.equal((await sharp(file).metadata()).format, "jpeg");
      return image("new");
    },
    async eldoradoUpdateOffer(id, patch) {
      state.updates.push({ id, patch });
      assert.deepEqual(Object.keys(patch), ["mainOfferImage"]);
      offers[id] = { ...offers[id], mainOfferImage: patch.mainOfferImage, quantity: offers[id].quantity - 1 };
      return offers[id];
    },
  };
  const mp = new Proxy(api, {
    get(target, key) {
      if (!Object.hasOwn(target, key)) throw new Error("Forbidden marketplace property " + String(key));
      return target[key];
    },
  });
  const deps = {
    models: { CodeProduct: model(products), MarketplaceListing: model(rows) },
    counters: emptyCounters(),
    getMarketplace() {
      state.loads++;
      return mp;
    },
    async buildCover(product, options) {
      assert.deepEqual(options, { square: true });
      state.renders.push(product._id);
      const temp = path.join(root, product._id + ".jpg");
      await sharp({ create: { width: 1024, height: 1024, channels: 3, background: "#7050bf" } })
        .jpeg()
        .toFile(temp);
      return temp;
    },
    sleep: async (ms) => {
      state.sleeps.push(ms);
    },
    log: (msg) => state.logs.push(msg),
  };
  const run = (...argv) => createSquareCoverSwap(deps).run(["--out", out, ...argv]);
  const read = (file, dir = out) => fs.readFile(path.join(dir, file), "utf8").then(JSON.parse);
  return { root, out, offers, rows, state, api, deps, run, read };
}

test("default preview renders PNGs and plan for only active code-shop Eldorado rows, without loading marketplaces", async (t) => {
  const f = await fixture(t);
  f.deps.getMarketplace = () => assert.fail("marketplaces loaded in preview");
  await fs.mkdir(f.out);
  const summary = await f.run();
  assert.equal(summary.failed, 0);
  assert.deepEqual(f.state.renders, ["a", "b", "c"]);
  const { entries } = await f.read("plan.json");
  assert.deepEqual(
    entries.map((e) => [e.productId, e.productName, e.offerId, e.title]),
    ["a", "b", "c"].map((id) => [id, "Product " + id, id, "Row " + id]),
  );
  for (const { offerId } of entries) {
    for (const [suffix, size] of [
      ["", 1024],
      ["-255", 255],
    ]) {
      const m = await sharp(path.join(f.out, offerId + suffix + ".png")).metadata();
      assert.deepEqual([m.format, m.width, m.height], ["png", size, size]);
    }
    await assert.rejects(fs.stat(path.join(f.root, offerId + ".jpg")), { code: "ENOENT" });
  }
  assert.deepEqual(f.state.sleeps, []);
});

test("invalid scopes and pacing fail before the first marketplace call", async (t) => {
  const f = await fixture(t);
  for (const args of [
    [],
    ["--only", "a,foreign"],
    ["--only", "closed"],
    ["--only", "orphan"],
    ["--only", "paused"],
    ["--only", "../a"],
    ["--all", "--limit", "1"],
    ["--limit", "0"],
    ["--all", "--gap-ms", "1999"],
    ["--all", "--gap-ms", "2147483648"],
    ["--all", "--all"],
  ]) {
    await assert.rejects(f.run("--apply", ...args));
  }
  assert.equal(f.state.loads, 0);
  assert.deepEqual(f.state.renders, []);
  assert.equal(parseOptions([]).gapMs, 5000);
});

test("apply journals before upload and before update, sends only the image, and records a sale", async (t) => {
  const f = await fixture(t);
  const before = {
    mainOfferImage: image("old-a"),
    offerTitle: "a title",
    price: 1.99,
    quantity: 8,
    offerState: "Active",
  };
  const upload = f.api.eldoradoUploadImage;
  f.api.eldoradoUploadImage = async (file) => {
    const {
      entries: [e],
    } = await f.read("manifest.json");
    assert.equal(e.status, "read");
    assert.deepEqual(e.before, before);
    return upload(file);
  };
  const update = f.api.eldoradoUpdateOffer;
  f.api.eldoradoUpdateOffer = async (id, patch) => {
    const {
      entries: [e],
    } = await f.read("manifest.json");
    assert.deepEqual([e.before, e.status, e.uploaded], [before, "uploaded", image("new")]);
    assert.deepEqual(patch, { mainOfferImage: image("new") });
    return update(id, patch);
  };
  const summary = await f.run("--apply", "--limit", "1");
  assert.deepEqual(summary, { swapped: 1, skipped: 0, failed: 0, out: f.out });
  const {
    entries: [e],
  } = await f.read("manifest.json");
  assert.equal(e.status, "swapped");
  assert.deepEqual(e.after, { ...before, mainOfferImage: image("new"), quantity: 7 });
  assert.deepEqual(f.state.reads, ["a"]);
  assert.match(f.state.logs[0], /a Product a swapped qty 8→7/);
  assert.deepEqual(f.state.sleeps, []);
  await assert.rejects(fs.stat(f.state.uploads[0]), { code: "ENOENT" });
  assert.equal((await sharp(path.join(f.out, "a.png")).metadata()).format, "png");
  await assert.rejects(f.run("--apply", "--limit", "1"), /Output directory/);
  assert.deepEqual((await f.read("manifest.json")).entries[0], e);
});

test("missing and paused offers stay untouched, with one gap between consecutive reads", async (t) => {
  const f = await fixture(t);
  f.offers.a = null;
  f.offers.b.offerState = "Paused";
  f.deps.sleep = async (ms) => f.state.sleeps.push([ms, f.state.reads.length]);
  const result = await f.run("--apply", "--all", "--gap-ms", "2710");
  assert.equal(result.skipped, 2);
  assert.deepEqual(f.state.sleeps, [
    [2710, 1],
    [2710, 2],
  ]);
  assert.deepEqual(f.state.renders, ["c"]);
  assert.deepEqual(
    f.state.updates.map((u) => u.id),
    ["c"],
  );
  assert.deepEqual(
    (await f.read("manifest.json")).entries.map((e) => e.reason),
    ["Offer not found", "Offer is not Active", undefined],
  );
});

for (const [name, patch] of [
  ["wrong image", { mainOfferImage: image("wrong") }],
  ["title change", { offerTitle: "other" }],
  ["price change", { pricePerUnit: { amount: 3 } }],
  ["closed offer", { offerState: "Closed" }],
  ["quantity increase", { quantity: 9 }],
  ["absent quantity", { quantity: null }],
]) {
  test(name + " fails verification, saves readback and stops the batch", async (t) => {
    const f = await fixture(t);
    const update = f.api.eldoradoUpdateOffer;
    f.api.eldoradoUpdateOffer = async (...args) => ({ ...(await update(...args)), ...patch });
    const result = await f.run("--apply", "--all");
    assert.equal(result.failed, 1);
    assert.deepEqual(f.state.reads, ["a"]);
    assert.deepEqual(f.state.sleeps, []);
    const {
      entries: [entry],
    } = await f.read("manifest.json");
    assert.equal(entry.status, "failed");
    assert.ok(entry.after);
    assert.deepEqual(entry.before.mainOfferImage, image("old-a"));
  });
}

test("upload exception removes temp, leaves old image recoverable, and keeps error payloads private", async (t) => {
  const f = await fixture(t);
  f.api.eldoradoUploadImage = () => {
    throw new Error("sensitive-test-value");
  };
  assert.equal((await f.run("--apply", "--all")).failed, 1);
  const manifest = await f.read("manifest.json");
  assert.equal(manifest.entries[0].status, "failed");
  assert.doesNotMatch(JSON.stringify([manifest, f.state.logs]), /sensitive-test-value/);
  await assert.rejects(fs.stat(path.join(f.root, "a.jpg")), { code: "ENOENT" });
  assert.deepEqual(f.state.updates, []);
});

test("a swallowed refresh attempt or a listing retired during upload stops before the PUT", async (t) => {
  for (const guard of [true, false]) {
    const f = await fixture(t);
    f.api.eldoradoUploadImage = async () => {
      if (guard) f.deps.counters.refreshBlocked++;
      else f.rows.find((row) => row.externalId === "a").status = "delisted";
      return image("new");
    };
    assert.equal((await f.run("--apply", "--all")).failed, 1);
    assert.deepEqual(f.state.reads, ["a"]);
    assert.deepEqual(f.state.updates, []);
  }
});

test("rollback previews locally and restores only swapped entries with matching current ownership", async (t) => {
  const f = await fixture(t);
  f.offers.b.offerState = "Paused";
  await f.run("--apply", "--all");
  const manifest = path.join(f.out, "manifest.json");
  const run = (dir, ...args) =>
    createSquareCoverSwap(f.deps).run(["--out", path.join(f.root, dir), "--rollback", manifest, ...args]);
  f.state.reads.length = 0;
  f.state.updates.length = 0;
  f.state.sleeps.length = 0;
  const loads = f.state.loads;
  await run("preview");
  assert.equal(f.state.loads, loads);
  const result = await run("rollback", "--apply");
  assert.equal(result.swapped, 2);
  assert.deepEqual(f.state.reads, ["a", "c"]);
  assert.deepEqual(f.state.sleeps, [5000]);
  assert.deepEqual(
    f.state.updates,
    ["a", "c"].map((id) => ({ id, patch: { mainOfferImage: image("old-" + id) } })),
  );
  const { entries } = await f.read("rollback-result.json", path.join(f.root, "rollback"));
  assert.deepEqual(
    entries.map((e) => e.after.mainOfferImage.largeImage),
    ["old-a-large", "old-c-large"],
  );
  assert.equal(f.state.uploads.length, 2);

  f.offers.a.offerState = "Closed";
  assert.equal((await run("closed", "--apply")).failed, 1);
  assert.deepEqual(f.state.reads, ["a", "c", "a"]);
  assert.equal(f.state.updates.length, 2);
  f.rows.find((row) => row.externalId === "c").accountOffer = "foreign";
  const previousLoads = f.state.loads;
  await assert.rejects(run("foreign", "--apply"), /outside the active code-shop/);
  assert.equal(f.state.loads, previousLoads);
});

test("rollback also restores a failed entry whose update was sent (write landed, readback failed)", async (t) => {
  const f = await fixture(t);
  const update = f.api.eldoradoUpdateOffer;
  f.api.eldoradoUpdateOffer = async (id, patch) => {
    const after = await update(id, patch);
    if (id === "b") throw new Error("readback timed out");
    return after;
  };
  assert.equal((await f.run("--apply", "--all")).failed, 1);
  const manifest = path.join(f.out, "manifest.json");
  const { entries } = await f.read("manifest.json");
  assert.deepEqual(entries.map((e) => [e.offerId, e.status, e.updateSent === true]), [["a", "swapped", true], ["b", "failed", true]]);
  f.api.eldoradoUpdateOffer = update;
  f.state.updates.length = 0;
  const result = await createSquareCoverSwap(f.deps).run(["--out", path.join(f.root, "rb"), "--rollback", manifest, "--apply"]);
  assert.equal(result.swapped, 2);
  assert.deepEqual(f.state.updates, ["a", "b"].map((id) => ({ id, patch: { mainOfferImage: image("old-" + id) } })));
});

test("session guards block and count refreshes, Eldorado cookies and settings saves", () => {
  let request, response, rejected;
  const axios = {
    interceptors: {
      request: {
        use: (fn) => {
          request = fn;
        },
      },
      response: {
        use: (fn, fail) => {
          response = fn;
          rejected = fail;
        },
      },
    },
  };
  const logs = [];
  const settings = { saveSettings: () => assert.fail("original save called") };
  const counters = installSessionGuards({ axios, settings, log: (msg) => logs.push(msg) });
  assert.throws(() => request({ url: "/api/authentication/refreshTokens" }), /refresh blocked/);
  const req = request({ url: "https://eldorado.gg/api/offer" });
  assert.throws(() => req.beforeRedirect({ path: "/api/authentication/refreshTokens" }), /refresh blocked/);
  for (const host of ["eldorado.gg", "www.eldorado.gg", "noteldorado.gg", "eldorado.gg.example"]) {
    const r = {
      config: { url: "/api", baseURL: "https://" + host },
      headers: { "set-cookie": ["secret"], other: "ok" },
    };
    assert.equal(response(r), r);
    assert.equal(r.headers.other, "ok");
    assert.equal("set-cookie" in r.headers, host === "noteldorado.gg" || host === "eldorado.gg.example");
  }
  const err = Object.assign(new Error(), {
    response: { config: req, headers: { "Set-Cookie": "secret" } },
  });
  assert.throws(
    () => rejected(err),
    (e) => e === err,
  );
  assert.deepEqual(err.response.headers, {});
  settings.saveSettings({ secret: true });
  assert.deepEqual(counters, { refreshBlocked: 2, cookiesStripped: 3, savesBlocked: 1 });
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /secret/);
});

test("CLI never imports marketplaces for preview and installs all guards before loading the connector for apply", async (t) => {
  const f = await fixture(t);
  const { main } = require("../scripts/code-shop-eldorado-square-covers");
  const Module = require("node:module");
  const originalLoad = Module._load;
  const events = [];
  const settings = { saveSettings: () => assert.fail("unguarded save") };
  const originalSave = settings.saveSettings;
  const axios = {
    interceptors: {
      request: { use: () => events.push("request guard") },
      response: { use: () => events.push("response guard") },
    },
  };
  const modules = {
    dotenv: { config() {} },
    axios,
    "../utils/settings": settings,
    mongoose: {
      connect: async () => events.push("connect"),
      disconnect: async () => events.push("disconnect"),
    },
    "../models/CodeProduct": f.deps.models.CodeProduct,
    "../models/MarketplaceListing": f.deps.models.MarketplaceListing,
    "../utils/codeShop/cover": { createCover: () => ({ build: f.deps.buildCover }) },
  };
  t.mock.method(Module, "_load", function (name, parent, ...args) {
    if (parent?.filename.endsWith("/scripts/code-shop-eldorado-square-covers.js")) {
      if (name === "../utils/marketplaces") {
        assert.notEqual(settings.saveSettings, originalSave);
        events.push("connector");
        return f.deps.getMarketplace();
      }
      assert.ok(Object.hasOwn(modules, name), "unexpected CLI dependency");
      return modules[name];
    }
    return originalLoad.call(this, name, parent, ...args);
  });
  const logs = [];
  t.mock.method(console, "log", (message) => logs.push(message));
  t.mock.method(console, "error", (message) => logs.push(message));
  assert.equal(await main(["--apply"]), 1);
  assert.deepEqual(events, []);
  assert.equal(await main(["--out", f.out]), 0);
  assert.deepEqual(events.splice(0), ["connect", "disconnect"]);
  assert.equal(await main(["--apply", "--only", "a", "--out", path.join(f.root, "apply")]), 0);
  assert.deepEqual(events, ["request guard", "response guard", "connect", "connector", "disconnect"]);
  assert.match(
    logs.at(-1),
    /swapped=1 skipped=0 failed=0.*refreshBlocked=0 cookiesStripped=0 savesBlocked=0/,
  );
});

test("a failed atomic before or upload checkpoint prevents the next marketplace step", async (t) => {
  for (const status of ["read", "uploaded"]) {
    const f = await fixture(t);
    f.deps.fs = {
      ...fs,
      async rename(src, dest) {
        const data = JSON.parse(await fs.readFile(src, "utf8"));
        if (data.entries.at(-1)?.status === status) throw new Error("simulated disk failure");
        return fs.rename(src, dest);
      },
    };
    assert.equal((await f.run("--apply", "--all")).failed, 1);
    assert.deepEqual(f.state.reads, ["a"]);
    assert.equal(f.state.uploads.length, status === "read" ? 0 : 1);
    assert.deepEqual(f.state.updates, []);
    const {
      entries: [e],
    } = await f.read("manifest.json");
    assert.equal(e.status, "failed");
    assert.deepEqual(e.before.mainOfferImage, image("old-a"));
  }
});
