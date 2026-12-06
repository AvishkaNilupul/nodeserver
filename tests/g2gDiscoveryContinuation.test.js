// Focused regression coverage for bounded paid-queue discovery and verified category defaults.
const test = require("node:test");
const assert = require("node:assert");
const Module = require("module");

const SELLER = "5700688";

// A JWT whose only meaningful claim is exp, which is all g2gTokenMsLeft reads.
function jwt(secondsFromNow) {
  const body = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + secondsFromNow }),
  ).toString("base64");
  return "hdr." + body + ".sig";
}

const ACCESS_TOKEN = jwt(3600);
const FRESH_TOKEN = jwt(7200);

// The G2G envelope: 2000 plus a payload, which g2gRequest unwraps.
function okBody(payload) {
  return { data: { code: 2000, payload } };
}

// An axios rejection, shaped the way the real client shapes one.
function httpError(status, data) {
  const e = new Error("Request failed with status code " + status);
  e.response = { status, data };
  return e;
}

// Load utils/marketplaces with axios + the credential store replaced. `respond`
// receives every request the connector makes and returns (or throws) its answer;
// `keys` overrides the stored session — an empty string means "not stored", the
// same way getKeys reads a blank field.
function loadG2G({ respond, keys } = {}) {
  const calls = [];
  const store = {
    marketplaces: {
      g2g: {
        userId: SELLER,
        accessToken: ACCESS_TOKEN,
        refreshToken: "rt-original",
        activeDeviceToken: "adt-original",
        ...(keys || {}),
      },
    },
  };

  const record = async (call) => {
    calls.push(call);
    if (!respond) return okBody({});
    return respond(call, calls.length);
  };
  // g2gRequest calls axios as a function; g2gRefreshAccess uses axios.post. The
  // verb helpers are here so a stray call is RECORDED rather than blowing up as
  // "axios.delete is not a function" — the delist tests assert on that.
  const fakeAxios = async (cfg) =>
    record({
      method: String(cfg.method || "get").toLowerCase(),
      url: cfg.url,
      params: cfg.params || {},
      body: cfg.data,
      headers: cfg.headers || {},
    });
  for (const verb of ["get", "post", "put", "patch", "delete"]) {
    fakeAxios[verb] = async (url, a, b) => {
      const cfg = (verb === "get" || verb === "delete" ? a : b) || {};
      return record({
        method: verb,
        url,
        params: cfg.params || {},
        body: verb === "get" || verb === "delete" ? undefined : a,
        headers: cfg.headers || {},
      });
    };
  }

  const mpPath = require.resolve("../utils/marketplaces");
  const settingsPath = require.resolve("../utils/settings");
  const secretPath = require.resolve("../utils/secretBox");
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "axios") return fakeAxios;
    if (request === "./g2gSessionLock") return { withG2gSessionLock: fn => fn({assertOwned: async () => {}}) };
    try {
      const file = Module._resolveFilename(request, parent, isMain);
      // loadSettings returns the SAME object every time, so setKeys' writes are
      // visible to the next getKeys without a real saveSettings.
      if (file === settingsPath) {
        return { loadSettings: () => store, saveSettings: async () => {}, updateSettings: async mutate => mutate(store) };
      }
      // Identity crypto: the store then holds plaintext, so a test can assert
      // on what was actually written back. decrypt() already passes plain
      // values straight through, so this only neutralises encrypt().
      if (file === secretPath) {
        const same = (v) => (v == null ? "" : String(v));
        return { encrypt: same, decrypt: same, isEncrypted: () => false };
      }
    } catch {
      /* not a resolvable module — fall through */
    }
    return origLoad.apply(this, arguments);
  };
  delete require.cache[mpPath];
  delete require.cache[settingsPath];
  delete require.cache[secretPath];
  let mp;
  try {
    mp = require(mpPath);
  } finally {
    Module._load = origLoad;
    delete require.cache[mpPath];
    delete require.cache[settingsPath];
    delete require.cache[secretPath];
  }
  return { mp, calls, store, g2g: () => store.marketplaces.g2g };
}

function paid(id, status = "preparing") {
  return { order_item_id: id, order_item_status: status, seller_sub_status: "to_deliver", purchased_qty: 1, delivered_qty: 0 };
}

test("a bounded paid scan returns found work and resumes its opaque cursor next pass", async () => {
  const { mp, calls } = loadG2G({ respond: c => {
    if (c.params.status === "delivering") return okBody({results: []});
    const cursor = c.params.next_key;
    return okBody({ results: [paid(cursor ? cursor.after : "first")], next: !cursor ? {after: "second"} : cursor.after === "second" ? {after: "third"} : null });
  }});
  assert.deepEqual((await mp.g2gPendingOrders({maxPages: 1})).map(o => o.orderItemId), ["first"]);
  assert.deepEqual((await mp.g2gPendingOrders({maxPages: 1})).map(o => o.orderItemId), ["second"]);
  assert.deepEqual((await mp.g2gPendingOrders({maxPages: 1})).map(o => o.orderItemId), ["third"]);
  assert.deepEqual((await mp.g2gPendingOrders({maxPages: 1})).map(o => o.orderItemId), ["first"]);
  assert.deepEqual(calls.filter(c => c.params.status === "preparing").map(c => c.params.next_key), [undefined, {after: "second"}, {after: "third"}, undefined]);
});

test("continued paid scans read new head orders while making bounded progress on old work", async () => {
  let head = "original";
  const { mp, calls } = loadG2G({ respond: c => {
    if (c.params.status === "delivering") return okBody({results: []});
    const cursor = c.params.next_key;
    return okBody({results: [paid(cursor || head)], next: !cursor ? "second" : cursor === "second" ? "third" : null});
  }});
  assert.deepEqual((await mp.g2gPendingOrders({maxPages: 2})).map(o => o.orderItemId), ["original", "second"]);
  head = "new-paid";
  const before = calls.length;
  assert.deepEqual((await mp.g2gPendingOrders({maxPages: 2})).map(o => o.orderItemId), ["new-paid", "third"]);
  assert.deepEqual(calls.slice(before).filter(c => c.params.status === "preparing").map(c => c.params.next_key), [undefined, "third"]);
});

test("a later queue failure does not advance past paid work the caller never received", async () => {
  let fail = true;
  const { mp, calls } = loadG2G({respond: c => {
    if (c.params.status === "delivering") {
      if (fail) throw httpError(500, {code: 5001});
      return okBody({results: []});
    }
    return okBody({results: [paid(c.params.next_key || "first")], next: "older"});
  }});
  await assert.rejects(mp.g2gPendingOrders({maxPages: 1}), /500/);
  fail = false;
  assert.deepEqual((await mp.g2gPendingOrders({maxPages: 1})).map(o => o.orderItemId), ["first"]);
  assert.deepEqual(calls.filter(c => c.params.status === "preparing").map(c => c.params.next_key), [undefined, undefined]);
});

test("a now-empty queue discards its stale continuation", async () => {
  let empty = false;
  const { mp, calls } = loadG2G({ respond: c => okBody(c.params.status === "delivering" || empty ? {results: []} : {results: [paid("paid")], next: c.params.next_key ? "third" : "second"}) });
  await mp.g2gPendingOrders({maxPages: 2});
  empty = true;
  assert.deepEqual(await mp.g2gPendingOrders({maxPages: 2}), []);
  const before = calls.length;
  await mp.g2gPendingOrders({maxPages: 2});
  assert.ok(calls.slice(before).every(c => c.params.next_key === undefined));
});

test("continuations stay separate for preparing and delivering, and reject cycles across passes", async () => {
  const { mp, calls } = loadG2G({ respond: c => okBody({results: [paid(c.params.status, c.params.status)], next: c.params.status + "-older"}) });
  const first = await mp.g2gPendingOrders({maxPages: 1});
  assert.equal(first.length, 2);
  await assert.rejects(mp.g2gPendingOrders({maxPages: 1}), /repeated pagination cursor/);
  assert.equal(calls[2].params.next_key, "preparing-older");
});

test("a stale to-deliver sub-status never revives terminal orders, while partial delivery remains eligible", async () => {
  const { mp } = loadG2G({respond: c => okBody({results: c.params.status === "preparing" ? [
    ...["cancelled", "canceled", "refunded", "completed"].map(status => paid(status, status)),
    paid("paid"),
  ] : [{...paid("partial", "delivering"), purchased_qty: 3, delivered_qty: 2}]})});
  assert.deepEqual((await mp.g2gPendingOrders()).map(o => o.orderItemId), ["paid", "partial"]);
});

test("The Division 2 resolves its verified PC taxonomy without an existing offer", async () => {
  const { mp } = loadG2G({respond: c => okBody(c.url.includes("/my_offers") ? {results: []} : c.url.includes("/collection/") ? {results: [
    {collection_id: "lgc_25783_platform", label: {en: "Platform"}, is_required: true, children: [
      {dataset_id: "lgc_25783_platform_30053", value: "PlayStation 4"},
      {dataset_id: "lgc_25783_platform_30052", value: "PC"},
      {dataset_id: "lgc_25783_platform_30054", value: "Xbox One"},
    ]},
  ]} : {results: [{relation_id: "8a8ff098-a6e0-459a-bb07-1dab49e8577e"}]})});
  const shape = await mp.g2gResolveOfferShape({brandId: "lgc_game_25783"});
  assert.equal(shape.relationId, "8a8ff098-a6e0-459a-bb07-1dab49e8577e");
  assert.deepEqual(shape.attributes, [{collection_id: "lgc_25783_platform", dataset_id: "lgc_25783_platform_30052"}]);
});

test("The Division 2 refuses changed or ambiguous Platform choices", async () => {
  for (const values of [["PlayStation 4"], ["PC", "PC"]]) {
    const { mp } = loadG2G({respond: c => okBody(c.url.includes("/my_offers") ? {results: []} : c.url.includes("/collection/") ? {results: [{collection_id: "platform", label: {en: "Platform"}, is_required: true, children: values.map((value, n) => ({dataset_id: String(n), value}))}]} : {results: [{relation_id: "division"}]})});
    await assert.rejects(mp.g2gResolveOfferShape({brandId: "lgc_game_25783"}), /G2G needs Platform/);
  }
});
