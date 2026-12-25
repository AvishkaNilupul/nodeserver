// Read-only, call-local evidence. No Twitch clients, writes or cross-pass cache.
const settings = require("./settings");
const norm = (g) => settings.normGameName(g);
const loginKey = (s) =>
  String(s || "")
    .trim()
    .toLowerCase();
const id = (v) => String(v || "");
function time(v) {
  if (v == null || v === "" || typeof v === "boolean") return NaN;
  if (!(v instanceof Date) && !["string", "number"].includes(typeof v))
    return NaN;
  return new Date(v).getTime();
}
function enabledGames(af = settings.getAutoFarm()) {
  return [
    ...new Set(
      (Array.isArray(af.reuseDisconnectedSoldGames)
        ? af.reuseDisconnectedSoldGames
        : []
      )
        .filter((g) => typeof g === "string")
        .map(norm)
        .filter(Boolean),
    ),
  ];
}
function covers(soldGames, game) {
  const g = norm(game);
  return (
    !!g &&
    Array.isArray(soldGames) &&
    soldGames.some((s) => {
      const k = norm(s);
      return k && (k.includes(g) || g.includes(k));
    })
  );
}
const rx = (s) =>
  new RegExp(
    "^\\s*" + String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$",
    "i",
  );
const rowGame = (r) => {
  const key = String(r.itemKey || ""),
    i = key.lastIndexOf("|");
  return norm((i >= 0 ? key.slice(i + 1) : "") || r.game);
};
function indexRows(rows, keys) {
  const out = new Map();
  for (const row of rows)
    for (const key of keys(row).filter(Boolean)) {
      if (!out.has(key)) out.set(key, []);
      out.get(key).push(row);
    }
  return out;
}
const lookup = (index, keys) => [
  ...new Set(keys.flatMap((k) => index.get(k) || [])),
];
// A context's pool rows by id and by login, positions in list order. Callers
// ask once per account and per game; walking thousands of rows each time held
// the whole server for up to 7.5 s (2026-12-25). Kept beside the list, never in
// the context, and dropped with it.
const poolIndexes = new WeakMap();
function poolIndex(pools) {
  let index = poolIndexes.get(pools);
  if (!index) {
    const at = pools.map((_, i) => i);
    index = {
      byId: indexRows(at, (i) => ["id:" + String(pools[i]._id)]),
      byLogin: indexRows(at, (i) => [
        "login:" + loginKey(pools[i].usernameLower || pools[i].username),
      ]),
    };
    poolIndexes.set(pools, index);
  }
  return index;
}
// The context's row for a pool id: the first one, as Array.find gave.
function poolById(ctx, poolId) {
  if (!ctx) return undefined;
  const at = poolIndex(ctx.pools).byId.get("id:" + String(poolId));
  return at && ctx.pools[at[0]];
}
const botKeys = (b) => [
  b.clientSecret && "token:" + b.clientSecret,
  b.login && "login:" + loginKey(b.login),
  b.twitchId && "user:" + b.twitchId,
];

// Pure decision. Sales includes ALL settled cycles of this game. An unknown
// date poisons the proof; updatedAt is never substituted for a sale date.
function verifiedFromRows(
  pool,
  game,
  tests,
  sales,
  observations,
  knownIds = [],
) {
  const g = norm(game),
    login = loginKey(pool && (pool.usernameLower || pool.username));
  if (!pool || pool.manualSold || !g || !login || !sales.length) return null;
  if (tests.some((t) => t.active === true)) return null;
  const dates = sales.map(time);
  if (dates.some((t) => !Number.isFinite(t))) return null;
  const newest = Math.max(...dates);
  const users = [
    ...new Set([pool.twitchId, ...knownIds].filter(Boolean).map(String)),
  ];
  let best = null;
  for (const t of tests) {
    const r = t.result || {},
      target = (t.plan || {}).target || {};
    const finished = time(t.finishedAt);
    if (
      t.state !== "verified" ||
      t.active !== false ||
      !Number.isFinite(time(t.holdReleasedAt)) ||
      t.reason !== "disconnected_relink_delivery_pending" ||
      !Number.isFinite(finished) ||
      finished > Date.now() ||
      finished <= newest ||
      loginKey(target.login) !== login ||
      (t.poolId != null && id(t.poolId) !== id(pool._id)) ||
      users.some((u) => id(target.userId) !== u) ||
      ![
        "verified",
        "authorizationRemoved",
        "otherAppsUnchanged",
        "inventoryStable",
        "linkDisconnected",
      ].every((k) => r[k] === true) ||
      r.after?.link?.connected !== false ||
      norm(r.after?.link?.game) !== g
    )
      continue;
    if (
      observations.some(
        (o) =>
          o.connected === true &&
          (!Number.isFinite(
            time(o.lastSeenAt == null ? o.updatedAt : o.lastSeenAt),
          ) ||
            time(o.lastSeenAt == null ? o.updatedAt : o.lastSeenAt) > finished),
      )
    )
      continue;
    if (!best || finished > time(best.finishedAt))
      best = {
        poolId: id(pool._id),
        login,
        userId: id(target.userId),
        game: g,
        finishedAt: new Date(finished),
      };
  }
  return best;
}

const POOL_FIELDS = {
  username: 1,
  usernameLower: 1,
  twitchId: 1,
  clientSecret: 1,
  soldGames: 1,
  manualSold: 1,
  status: 1,
};
async function loadEvidence(
  pools,
  {
    games = enabledGames(),
    ignoreSoldAt = null,
    ignoreSetId = "",
    knownUserIds = new Map(),
    exactBotLogins = false,
  } = {},
) {
  games = enabledGames({ reuseDisconnectedSoldGames: games });
  // Tokens are needed for the read-only identity join, never retained in the
  // returned/cached holdings context.
  const safePools = pools.map((p) => ({
    _id: p._id,
    username: p.username,
    usernameLower: p.usernameLower,
    twitchId: p.twitchId,
    soldGames: p.soldGames,
    manualSold: p.manualSold,
    status: p.status,
  }));
  const ctx = {
    games,
    pools: safePools,
    byPool: new Map(),
    byAccount: new Map(),
    campaigns: [],
  };
  if (!games.length || !pools.length) return ctx;
  const Bot = require("../models/BotAccount");
  const logins = [
    ...new Set(
      pools.map((p) => loginKey(p.usernameLower || p.username)).filter(Boolean),
    ),
  ];
  // Exact stored spellings (raw + lowercased). Case-insensitive regexes
  // cannot use an index: on production DropLog they scan the whole login
  // index per login (1.3 s for 10 logins, past 20 s at a few hundred).
  const spellings = (values) => [
    ...new Set(
      values
        .flatMap((v) => [String(v || "").trim(), loginKey(v)])
        .filter(Boolean),
    ),
  ];
  // 1. The proof rows, first. Only an account with a test row for its own
  //    login can ever get evidence (verifiedFromRows needs one), so the
  //    heavier history reads below are scoped to those accounts. Every other
  //    pool still gets its (empty) entry in the loop, exactly as before.
  const tests = await require("../models/TwitchReuseTest")
    .find(
      {
        login: {
          $in: spellings(pools.flatMap((p) => [p.usernameLower, p.username])),
        },
      },
      {
        login: 1,
        poolId: 1,
        state: 1,
        active: 1,
        holdReleasedAt: 1,
        reason: 1,
        finishedAt: 1,
        "plan.target": 1,
        "result.verified": 1,
        "result.authorizationRemoved": 1,
        "result.otherAppsUnchanged": 1,
        "result.inventoryStable": 1,
        "result.linkDisconnected": 1,
        "result.after.link.game": 1,
        "result.after.link.connected": 1,
      },
    )
    .lean();
  const tested = new Set(tests.map((t) => loginKey(t.login)));
  const scoped = pools.filter((p) =>
    tested.has(loginKey(p.usernameLower || p.username)),
  );
  let bots = [],
    ledgers = [],
    drops = [],
    sets = [];
  if (scoped.length) {
    const scopedLogins = [
      ...new Set(
        scoped
          .map((p) => loginKey(p.usernameLower || p.username))
          .filter(Boolean),
      ),
    ];
    // Bots keep the case-insensitive login join (a renamed or differently
    // cased twin must not hide a sale or relink); scoped, so it stays small.
    bots = await Bot.find(
      {
        $or: [
          {
            clientSecret: {
              $in: scoped.map((p) => p.clientSecret).filter(Boolean),
            },
          },
          { login: { $in: exactBotLogins ? spellings(scoped.flatMap((p) => [p.username, p.usernameLower])) : scopedLogins.map(rx) } },
          ...(!exactBotLogins ? [{ twitchId: { $in: scoped.map((p) => p.twitchId).filter(Boolean) } }] : []),
        ],
      },
      {
        login: 1,
        clientSecret: 1,
        twitchId: 1,
        soldAt: 1,
        soldSetId: 1,
        soldBulkOrderId: 1,
        resellerId: 1,
      },
    ).lean();
    const aliases = [
      ...new Set([
        ...scopedLogins,
        ...bots.map((b) => loginKey(b.login)).filter(Boolean),
      ]),
    ];
    const loginSpellings = spellings([
      ...scoped.flatMap((p) => [p.usernameLower, p.username]),
      ...bots.map((b) => b.login),
    ]);
    const ids = [...scoped, ...bots].map((p) => p._id);
    const DropLog = require("../models/DropLog");
    // Only this game's rows matter (sales of G, relink observations of G).
    // Rows with no game name are kept; rowGame() reads their itemKey.
    const gameNames = [
      ...(await DropLog.distinct("game")).filter((n) =>
        games.includes(norm(n)),
      ),
      "",
      null,
    ];
    const committed = {
      $or: [
        { soldAt: { $ne: null } },
        { soldSetId: { $gt: "" } },
        { soldToUsername: { $gt: "" } },
        { soldBulkOrderId: { $gt: "" } },
        { connected: true },
      ],
    };
    [ledgers, drops, sets] = await Promise.all([
      require("../models/UnclaimedAccount")
        .find(
          {
            source: "noclaim",
            status: { $in: ["sold", "removed"] },
            $or: [
              { poolAccountId: { $in: scoped.map((p) => id(p._id)) } },
              { loginLower: { $in: aliases } },
            ],
          },
          {
            poolAccountId: 1,
            loginLower: 1,
            game: 1,
            status: 1,
            soldAt: 1,
            lastCheckedAt: 1,
          },
        )
        .lean(),
      DropLog.find(
        {
          $or: [
            { account: { $in: ids }, game: { $in: gameNames } },
            { login: { $in: loginSpellings }, game: { $in: gameNames } },
          ],
          $and: [committed],
        },
        {
          account: 1,
          login: 1,
          itemKey: 1,
          game: 1,
          soldAt: 1,
          soldSetId: 1,
          soldToUsername: 1,
          soldBulkOrderId: 1,
          connected: 1,
          lastSeenAt: 1,
          updatedAt: 1,
        },
      ).lean(),
      require("../models/DropSet")
        .find(
          {
            _id: {
              $in: [
                ...new Set(
                  bots
                    .map((b) => b.soldSetId)
                    .filter((s) => /^[a-f0-9]{24}$/i.test(s)),
                ),
              ],
            },
          },
          { coverGame: 1, "items.game": 1, "items.itemKey": 1 },
        )
        .lean(),
    ]);
  }
  const setGames = new Map(
    sets.map((s) => [
      id(s._id),
      new Set(
        [norm(s.coverGame), ...(s.items || []).map(rowGame)].filter(Boolean),
      ),
    ]),
  );
  const botsByIdentity = indexRows(bots, botKeys);
  const ledgerIndex = indexRows(ledgers, (l) => [
    l.poolAccountId && "id:" + l.poolAccountId,
    l.loginLower && "login:" + loginKey(l.loginLower),
  ]);
  const dropIndex = indexRows(drops, (d) => [
    d.account && "id:" + d.account,
    d.login && "login:" + loginKey(d.login),
  ]);
  const testIndex = indexRows(tests, (t) => [loginKey(t.login)]);
  for (let i = 0; i < pools.length; i++) {
    const p = pools[i];
    const login = loginKey(p.usernameLower || p.username);
    const matches = lookup(botsByIdentity, botKeys({ ...p, login }));
    const names = new Set([login, ...matches.map((b) => loginKey(b.login))]);
    const accountIds = new Set([id(p._id), ...matches.map((b) => id(b._id))]);
    const keys = [...accountIds]
      .map((a) => "id:" + a)
      .concat([...names].map((n) => "login:" + n));
    const forAccount = lookup(dropIndex, keys);
    const accountLedgers = lookup(ledgerIndex, [
      "id:" + p._id,
      ...[...names].map((n) => "login:" + n),
    ]);
    const evidence = new Map();
    for (const g of games) {
      const sales = accountLedgers
        .filter((l) => norm(l.game) === g)
        .map((l) =>
          l.status === "sold" ? l.soldAt : (l.soldAt ?? l.lastCheckedAt),
        );
      for (const d of forAccount) {
        if (
          rowGame(d) !== g ||
          (d.soldAt == null &&
            !d.soldSetId &&
            !d.soldToUsername &&
            !d.soldBulkOrderId)
        )
          continue;
        if (
          Number.isFinite(time(ignoreSoldAt)) &&
          time(d.soldAt) === time(ignoreSoldAt)
        )
          continue;
        if (ignoreSetId && id(d.soldSetId) === id(ignoreSetId)) continue;
        sales.push(d.soldAt);
      }
      for (const b of matches) {
        if (
          b.soldAt == null &&
          !b.soldSetId &&
          !b.soldBulkOrderId &&
          !b.resellerId
        )
          continue;
        if (
          Number.isFinite(time(ignoreSoldAt)) &&
          time(b.soldAt) === time(ignoreSoldAt)
        )
          continue;
        if (ignoreSetId && id(b.soldSetId) === id(ignoreSetId)) continue;
        // An unidentified bot sale cannot prove it was a different game.
        if (
          !setGames.get(id(b.soldSetId))?.size ||
          setGames.get(id(b.soldSetId)).has(g)
        )
          sales.push(b.soldAt);
      }
      const proof = verifiedFromRows(
        p,
        g,
        testIndex.get(login) || [],
        sales,
        forAccount.filter((d) => rowGame(d) === g),
        [
          ...matches.map((b) => b.twitchId),
          ...(knownUserIds.get(id(p._id)) || []),
        ],
      );
      if (proof) evidence.set(g, proof);
    }
    ctx.byPool.set(id(p._id), evidence);
    for (const a of accountIds) {
      // Conflicting pool identities fail closed instead of last-row wins.
      if (ctx.byAccount.has(a)) ctx.byAccount.set(a, null);
      else ctx.byAccount.set(a, { pool: safePools[i], evidence });
    }
  }
  return ctx;
}
function evidenceFor(ctx, pool, game) {
  const proof = ctx?.byPool.get(id(pool?._id))?.get(norm(game));
  return matchesEvidence(proof, pool, game) ? proof : null;
}
function matchesEvidence(proof, pool, game) {
  return (
    !!proof &&
    proof.poolId === id(pool?._id) &&
    proof.login === loginKey(pool?.usernameLower || pool?.username) &&
    proof.game === norm(game) &&
    (!pool?.twitchId || id(pool.twitchId) === proof.userId) &&
    Number.isFinite(time(proof.finishedAt))
  );
}
async function forCandidates(candidates) {
  if (!enabledGames().length || !candidates.length) return null;
  const pools = await require("../models/AvailableAccount")
    .find(
      {
        $or: [
          {
            clientSecret: {
              $in: candidates.map((c) => c.clientSecret).filter(Boolean),
            },
          },
          {
            usernameLower: {
              $in: candidates.map((c) => loginKey(c.login)).filter(Boolean),
            },
          },
        ],
      },
      POOL_FIELDS,
    )
    .lean();
  const at = candidates.map((_, i) => i);
  const bySecret = indexRows(at, (i) => [candidates[i].clientSecret]);
  const byLogin = indexRows(at, (i) => ["login:" + loginKey(candidates[i].login)]);
  const knownUserIds = new Map(
    pools.map((p) => [
      id(p._id),
      [
        ...new Set([
          ...(bySecret.get(p.clientSecret) || []),
          ...(byLogin.get("login:" + loginKey(p.usernameLower || p.username)) || []),
        ]),
      ]
        .sort((a, b) => a - b)
        .map((i) => candidates[i].twitchId)
        .filter(Boolean),
    ]),
  );
  const ctx = await loadEvidence(pools, { knownUserIds });
  await loadCampaigns(ctx);
  return ctx;
}
function candidatePool(ctx, cand) {
  if (!ctx?.pools) return null;
  const index = poolIndex(ctx.pools);
  const matches = new Set([
    ...((cand.poolAccountId && index.byId.get("id:" + id(cand.poolAccountId))) || []),
    ...(index.byLogin.get("login:" + loginKey(cand.login)) || []),
  ]);
  if (matches.size !== 1) return null;
  const p = ctx.pools[[...matches][0]];
  // A different config/live identity must not borrow a pool row's proof.
  if (
    (cand.twitchId && p.twitchId && id(cand.twitchId) !== id(p.twitchId)) ||
    loginKey(cand.login) !== loginKey(p.usernameLower || p.username)
  )
    return null;
  if (
    cand.twitchId &&
    [...(ctx.byPool.get(id(p._id))?.values() || [])].some(
      (proof) => proof.userId !== id(cand.twitchId),
    )
  )
    return null;
  return p;
}
function unsoldGames(pool, games, ctx) {
  return (Array.isArray(games) ? games : [games]).filter(
    (g) => !evidenceFor(ctx, pool, g),
  );
}
async function farmExclusion(game, base, original, { pools } = {}) {
  if (!enabledGames().includes(norm(game))) return original;
  pools =
    pools ||
    (await require("../models/AvailableAccount")
      .find({ $and: [base, { $nor: [original] }] }, POOL_FIELDS)
      .lean());
  const ctx = await loadEvidence(pools);
  const ids = pools.filter((p) => evidenceFor(ctx, p, game)).map((p) => p._id);
  return ids.length ? { $or: [original, { _id: { $in: ids } }] } : original;
}

// Unclaimed inventory supplies no award time. A campaign starting after the
// disconnect is also proof every copy was earned after it. Ambiguous campaign
// names use the earliest date; missing dates never become firstSeenAt/readAt.
async function loadCampaigns(ctx) {
  if (!ctx.games.length) return;
  ctx.campaigns = await require("../models/TwitchCampaign")
    .find(
      {
        game: {
          $in: ctx.games.map(
            (g) =>
              new RegExp(
                "^[^a-z0-9]*" + g.replace(/ +/g, "[^a-z0-9]+") + "[^a-z0-9]*$",
                "i",
              ),
          ),
        },
      },
      { campaignId: 1, name: 1, game: 1, startAt: 1 },
    )
    .lean();
}
function earnedAfter(drop, proof, campaigns = []) {
  const at = time(drop.awardedAt);
  if (Number.isFinite(at)) return at > time(proof.finishedAt);
  const rows = campaigns.filter(
    (c) =>
      norm(c.game) === proof.game &&
      (drop.campaignId
        ? c.campaignId === drop.campaignId
        : loginKey(c.name) === loginKey(drop.campaign)),
  );
  return (
    rows.length > 0 &&
    rows.every((c) => time(c.startAt) > time(proof.finishedAt))
  );
}
function filterDrops(drops, pool, ctx) {
  if (!ctx?.games.length || !pool) return drops;
  return drops.filter((d) => {
    const g = rowGame(d);
    const proof = evidenceFor(ctx, pool, g);
    if (!ctx.games.includes(g) || (!proof && !covers(pool.soldGames, g)))
      return true;
    return (
      !!proof && d.connected !== true && earnedAfter(d, proof, ctx.campaigns)
    );
  });
}
function filterHoldingItems(items, pool, ctx) {
  if (!ctx?.games.length || !pool) return items;
  return items.flatMap((it) => {
    const g = rowGame(it);
    const proof = evidenceFor(ctx, pool, g);
    if (!ctx.games.includes(g) || (!proof && !covers(pool.soldGames, g)))
      return [it];
    if (!proof) return [];
    if (Number.isFinite(time(it.awardedAt)))
      return earnedAfter(it, proof, ctx.campaigns) ? [it] : [];
    const waves = (it.waves || []).filter((w) =>
      earnedAfter({ ...w, game: it.game }, proof, ctx.campaigns),
    );
    const qty = Math.min(
      Number(it.qty) || 1,
      waves.reduce((n, w) => n + (Number(w.qty) || 1), 0),
    );
    return qty > 0 ? [{ ...it, waves, qty }] : [];
  });
}
module.exports = {
  time,
  norm,
  covers,
  enabledGames,
  verifiedFromRows,
  POOL_FIELDS,
  loadEvidence,
  poolById,
  evidenceFor,
  matchesEvidence,
  farmExclusion,
  loadCampaigns,
  earnedAfter,
  filterDrops,
  filterHoldingItems,
  rowGame,
  forCandidates,
  candidatePool,
  unsoldGames,
};
