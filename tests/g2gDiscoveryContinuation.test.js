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

test("continuations stay separate and cycles return verified work with visible failed discovery", async () => {
  const { mp, calls } = loadG2G({ respond: c => okBody({results: [paid(c.params.status, c.params.status)], next: c.params.status + "-older"}) });
  const first = await mp.g2gPendingOrders({maxPages: 1});
  assert.equal(first.length, 2);
  const second = await mp.g2gPendingOrders({maxPages: 1});
  assert.equal(second.length, 2);
  assert.equal(second.discoveryErrors.length, 2);
  assert.ok(second.discoveryErrors.every(error => /repeated pagination cursor/.test(error)));
  assert.equal(calls[2].params.next_key, "preparing-older");
  const before = calls.length;
  await mp.g2gPendingOrders({maxPages: 1});
  assert.ok(calls.slice(before).every(call => call.params.next_key === undefined));
});

test("a rejected saved cursor restarts once, returns the new paid head and retains fresh progress", async () => {
  let changed = false;
  const { mp, calls } = loadG2G({respond: c => {
    if (c.params.status === "delivering") return okBody({results: []});
    const cursor = c.params.next_key;
    if (!changed) return okBody({results: [paid("original")], next: "expired"});
    if (cursor === "expired") throw httpError(400, {code: 4001, messages: [{text: "Invalid next_key"}]});
    return okBody({results: [paid(cursor || "new-paid")], next: cursor ? null : "fresh"});
  }});
  await mp.g2gPendingOrders({maxPages: 1});
  changed = true;
  const before = calls.length;
  const recovered = await mp.g2gPendingOrders({maxPages: 2});
  assert.deepEqual(recovered.map(o => o.orderItemId), ["new-paid"]);
  assert.deepEqual(recovered.discoveryErrors, []);
  assert.deepEqual(recovered.recoveredCursorQueues, ["preparing"]);
  assert.deepEqual(calls.slice(before).filter(c => c.params.status === "preparing").map(c => c.params.next_key), [undefined, "expired", undefined]);
  const after = calls.length;
  assert.deepEqual((await mp.g2gPendingOrders({maxPages: 1})).map(o => o.orderItemId), ["fresh"]);
  assert.equal(calls[after].params.next_key, "fresh");
});

test("a one-page pass gets one recovery head read instead of retrying the rejected saved cursor forever", async () => {
  let changed = false;
  const { mp, calls } = loadG2G({respond: c => {
    if (c.params.status === "delivering") return okBody({results: []});
    if (changed && c.params.next_key === "old") throw httpError(400, {code: 4001});
    return okBody({results: [paid(changed ? "new-paid" : "original")], next: changed ? "fresh" : "old"});
  }});
  await mp.g2gPendingOrders({maxPages: 1});
  changed = true;
  const before = calls.length;
  const orders = await mp.g2gPendingOrders({maxPages: 1});
  assert.deepEqual(orders.map(o => o.orderItemId), ["new-paid"]);
  assert.deepEqual(orders.discoveryErrors, []);
  assert.deepEqual(calls.slice(before).filter(c => c.params.status === "preparing").map(c => c.params.next_key), ["old", undefined]);
});

test("a second rejected continuation uses no second restart and retains all verified paid work", async () => {
  const { mp, calls } = loadG2G({respond: c => {
    if (c.params.status === "delivering") return okBody({results: []});
    if (c.params.next_key) throw httpError(400, {code: 4001});
    const heads = calls.filter(call => call.params.status === "preparing" && !call.params.next_key).length;
    return okBody({results: [paid("head-" + heads)], next: heads === 1 ? "old" : "fresh"});
  }});
  const orders = await mp.g2gPendingOrders({maxPages: 5});
  assert.deepEqual(orders.map(o => o.orderItemId), ["head-1", "head-2"]);
  assert.match(orders.discoveryErrors[0], /rejected again after restarting/);
  assert.equal(calls.filter(c => c.params.status === "preparing").length, 4);
  const before = calls.length;
  await mp.g2gPendingOrders({maxPages: 1});
  assert.equal(calls[before].params.next_key, undefined);
});

test("repeated server rejection cannot hide a new head or pin its invalid continuation", async () => {
  let changed = false, head = "original";
  const { mp, calls } = loadG2G({respond: c => {
    if (c.params.status === "delivering") return okBody({results: []});
    if (changed && c.params.next_key) throw httpError(410, {code: 4101});
    return okBody({results: [paid(head), paid(head)], next: "bad"});
  }});
  await mp.g2gPendingOrders({maxPages: 1});
  changed = true;
  for (const id of ["new-paid", "newer-paid", "newest-paid"]) {
    head = id;
    const before = calls.length;
    const orders = await mp.g2gPendingOrders({maxPages: 2});
    assert.deepEqual(orders.map(o => o.orderItemId), [id]);
    assert.equal(orders.discoveryErrors.length, 1);
    assert.match(orders.discoveryErrors[0], /rejected pagination cursor/);
    assert.equal(Object.keys(orders).includes("discoveryErrors"), false);
    assert.equal(calls[before].params.next_key, undefined);
    assert.ok(calls.slice(before).filter(c => c.params.status === "preparing").length <= 3);
  }
});

test("in-band cursor rejection recovers but generic and authentication errors still throw", async () => {
  for (const failure of ["cursor", "server", "auth"]) {
    let changed = false;
    const { mp, calls } = loadG2G({respond: c => {
      if (c.params.status === "delivering") return okBody({results: []});
      if (changed && c.params.next_key) {
        if (failure === "cursor") return {data: {code: 4001, messages: [{text: "Pagination cursor expired"}]}};
        throw httpError(failure === "auth" ? 403 : 500, {code: 5001});
      }
      return okBody({results: [paid("paid")], next: changed ? "fresh" : "old"});
    }});
    await mp.g2gPendingOrders({maxPages: 1});
    changed = true;
    if (failure === "cursor") {
      const orders = await mp.g2gPendingOrders({maxPages: 2});
      assert.deepEqual(orders.discoveryErrors, []);
      assert.deepEqual(orders.recoveredCursorQueues, ["preparing"]);
    } else {
      await assert.rejects(mp.g2gPendingOrders({maxPages: 2}), new RegExp(failure === "auth" ? "403" : "500"));
      assert.equal(calls.filter(c => !c.params.next_key && c.params.status === "preparing").length, 2);
    }
  }
});

test("failed cursor recovery resets immediately even when the later queue prevents an atomic commit", async () => {
  let changed = false, failLater = true;
  const { mp, calls } = loadG2G({respond: c => {
    if (c.params.status === "delivering") {
      if (changed && failLater) throw httpError(500, {code: 5001});
      return okBody({results: []});
    }
    if (changed && c.params.next_key === "old") throw httpError(400, {code: 4001});
    return okBody({results: [paid("head")], next: changed ? "fresh" : "old"});
  }});
  await mp.g2gPendingOrders({maxPages: 1});
  changed = true;
  await assert.rejects(mp.g2gPendingOrders({maxPages: 2}), /500/);
  failLater = false;
  const before = calls.length;
  await mp.g2gPendingOrders({maxPages: 1});
  assert.equal(calls[before].params.next_key, undefined);
});

test("recovery failure keeps an earlier verified head visible, but never reports unsafe empty success", async () => {
  for (const hasPaid of [true, false]) {
    let changed = false, recovery = false;
    const { mp } = loadG2G({respond: c => {
      if (c.params.status === "delivering") return okBody({results: []});
      if (changed && c.params.next_key) {
        recovery = true;
        throw httpError(400, {code: 4001});
      }
      if (recovery) throw httpError(500, {code: 5001});
      return okBody({results: hasPaid ? [paid("known-paid")] : [], next: "old"});
    }});
    await mp.g2gPendingOrders({maxPages: 1});
    changed = true;
    if (hasPaid) {
      const orders = await mp.g2gPendingOrders({maxPages: 2});
      assert.deepEqual(orders.map(o => o.orderItemId), ["known-paid"]);
      assert.match(orders.discoveryErrors[0], /recovery failed \(HTTP 500\)/);
    } else {
      await assert.rejects(mp.g2gPendingOrders({maxPages: 2}), /recovery failed/);
    }
  }
});

test("a failed recovery before any verified head throws and discards the saved bad cursor", async () => {
  let changed = false, failHead = true;
  const { mp, calls } = loadG2G({respond: c => {
    if (c.params.status === "delivering") return okBody({results: []});
    if (changed && c.params.next_key) throw httpError(400, {code: 4001});
    if (changed && failHead) throw httpError(403, {code: 4031});
    return okBody({results: [paid("paid")], next: changed ? null : "old"});
  }});
  await mp.g2gPendingOrders({maxPages: 1});
  changed = true;
  await assert.rejects(mp.g2gPendingOrders({maxPages: 1}), /403/);
  failHead = false;
  const before = calls.length;
  assert.deepEqual((await mp.g2gPendingOrders({maxPages: 1})).map(o => o.orderItemId), ["paid"]);
  assert.equal(calls[before].params.next_key, undefined);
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
