// A free Epic game used to send one Telegram message per account that did not
// own it (47 at once on 2026-12-22), and all of them again after a restart.
// The owner wants one message per game. The real watcher and claimer run here
// against in-memory rows; Epic, Telegram and the claim worker are stubbed.
const test = require("node:test");
const assert = require("node:assert");
const path = require("node:path");

const DAY = 24 * 60 * 60 * 1000;
const util = (name) => path.join(__dirname, "../utils", name + ".js");
const model = (name) => path.join(__dirname, "../models", name + ".js");

function matches(row, query) {
  return Object.entries(query).every(([key, want]) => {
    if (key === "$or") return want.some((q) => matches(row, q));
    if (key === "autoClaimLog.status") return (row.autoClaimLog || []).some((e) => e.status === want);
    const have = row[key] === undefined ? null : row[key];
    if (want === null || typeof want !== "object" || want instanceof Date) return have === want;
    return Object.entries(want).every(([op, v]) => {
      if (op === "$in") return v.includes(have);
      if (op === "$nin") return !v.includes(have);
      if (op === "$ne") return have !== v;
      if (op === "$lte") return have !== null && have <= v;
      throw new Error("query operator not in the fake: " + op);
    });
  });
}

function fakeModel(rows) {
  return {
    rows,
    find(query = {}) {
      const hits = rows.filter((row) => matches(row, query));
      const chain = Promise.resolve(hits);
      chain.select = () => chain;
      chain.lean = async () => hits.map((row) => ({ ...row }));
      return chain;
    },
    estimatedDocumentCount: async () => rows.length,
    async findOneAndUpdate(query, update) {
      const row = rows.find((r) => matches(r, query));
      const before = row ? { ...row } : null;
      if (row) Object.assign(row, update.$set);
      else rows.push({ ...query, ...update.$set });
      return before;
    },
    async updateOne(query, update) {
      const row = rows.find((r) => matches(r, query));
      if (row) Object.assign(row, update.$set);
    },
    async updateMany(query, update) {
      for (const row of rows.filter((r) => matches(r, query))) Object.assign(row, update.$set);
    },
  };
}

const account = (n) => ({
  _id: "id" + n,
  accountId: "acc" + n,
  status: "ok",
  sold: false,
  library: [],
  autoClaimLog: [],
  save: async () => {},
});

const feedGame = (id, start, end) => ({
  id,
  namespace: "ns-" + id,
  title: "Game " + id,
  price: { totalPrice: { fmtPrice: { originalPrice: "$14.99" } } },
  promotions: {
    promotionalOffers: [{
      promotionalOffers: [{ startDate: start, endDate: end, discountSetting: { discountPercentage: 0 } }],
    }],
  },
});

// Loads the watcher and claimer fresh, which is what a restart does: their
// memory is empty and only the database rows carry over.
function boot(db, { autoClaim = false, claimStatus = "disabled", telegramUp = true, feed = [] } = {}) {
  const messages = [];
  const stubs = {
    [model("EpicAccount")]: db.accounts,
    [model("EpicFreebie")]: db.freebies,
    [util("telegram")]: {
      async sendTelegram(text) {
        messages.push(text);
        return telegramUp ? { sent: 1, failed: 0 } : { sent: 0, failed: 1 };
      },
    },
    [util("settings")]: { getEpicAutoClaim: () => ({ enabled: autoClaim }) },
    [util("epicAccountToken")]: { accountAccessToken: async () => "token" },
    [util("epicClient")]: { getLibraryRecords: async () => [] },
    [util("epicAutoClaim")]: {
      attemptAutoClaim: async () => ({ attempted: autoClaim, status: claimStatus }),
    },
    [util("epicClaimBackoff")]: { until: () => 0 },
    [require.resolve("axios")]: {
      get: async () => ({ data: { data: { Catalog: { searchStore: { elements: feed } } } } }),
    },
  };
  for (const name of ["epicWatcher", "epicClaimer"]) delete require.cache[util(name)];
  for (const [file, exports] of Object.entries(stubs)) {
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
  }
  process.env.PUBLIC_BASE_URL = "https://panel.example";
  return { messages, claimer: require(util("epicClaimer")), watcher: require(util("epicWatcher")) };
}

// The watcher starts the claimer without waiting for it.
async function settle(claimer) {
  await new Promise((resolve) => setImmediate(resolve));
  while (claimer.status().running) await new Promise((resolve) => setImmediate(resolve));
}

const known = (id, extra = {}) => ({
  offerId: id,
  namespace: "ns-" + id,
  title: "Game " + id,
  originalPrice: "$14.99",
  active: true,
  upcoming: false,
  startDate: new Date(Date.now() - 1000),
  endDate: new Date(Date.now() + 7 * DAY),
  liveNotifiedAt: null,
  ...extra,
});

const fleet = (freebies) => ({
  accounts: fakeModel(Array.from({ length: 47 }, (_, i) => account(i + 1))),
  freebies: fakeModel(freebies),
});

test("a game going live sends one message with the account count, also across a restart", async () => {
  const db = fleet([known("a", { upcoming: true })]);
  const feed = [feedGame("a", new Date(Date.now() - 1000), new Date(Date.now() + DAY))];

  const first = boot(db, { feed });
  await first.watcher.runOnce();
  await settle(first.claimer);
  assert.strictEqual(first.messages.length, 1);
  assert.match(first.messages[0], /is LIVE — Game a/);
  assert.match(first.messages[0], /47 accounts still need it/);
  assert.match(first.messages[0], /https:\/\/panel\.example\/epic-accounts\.html/);

  const restarted = boot(db, { feed });
  await restarted.watcher.runOnce();
  await restarted.claimer.runOnce();
  assert.deepStrictEqual(restarted.messages, []);
});

test("two games nobody was told about share one message", async () => {
  const db = fleet([known("a"), known("b")]);
  db.accounts.rows[0].sold = true;
  const { claimer, messages } = boot(db);
  await claimer.runOnce();
  await claimer.runOnce();
  assert.strictEqual(messages.length, 1);
  assert.match(messages[0], /• Game a \(worth \$14\.99\) — 46 accounts\n• Game b \(worth \$14\.99\) — 46 accounts/);
});

test("a game still live after 3 days gets one reminder", async () => {
  const db = fleet([known("a", { claimNotifiedAt: new Date(Date.now() - 3 * DAY - 1000) })]);
  const { claimer, messages } = boot(db);
  await claimer.runOnce();
  await claimer.runOnce();
  assert.strictEqual(messages.length, 1);
});

test("with auto-claim on, the accounts it could not claim come as one summary", async () => {
  const db = fleet([known("a", { upcoming: true })]);
  const feed = [feedGame("a", new Date(Date.now() - 1000), new Date(Date.now() + DAY))];
  const { watcher, claimer, messages } = boot(db, { feed, autoClaim: true, claimStatus: "error" });
  await watcher.runOnce();
  await settle(claimer);
  assert.strictEqual(messages.length, 2);
  assert.doesNotMatch(messages[0], /still need it/);
  assert.match(messages[1], /^🎁 Epic claims needed\n• Game a .* — 47 accounts/);
});

test("nothing is sent when auto-claim gets every account, and a failed send is tried again", async () => {
  const claimed = boot(fleet([known("a")]), { autoClaim: true, claimStatus: "claimed" });
  await claimed.claimer.runOnce();
  assert.deepStrictEqual(claimed.messages, []);

  const db = fleet([known("a")]);
  await boot(db, { telegramUp: false }).claimer.runOnce();
  const next = boot(db);
  await next.claimer.runOnce();
  assert.strictEqual(next.messages.length, 1);
});
