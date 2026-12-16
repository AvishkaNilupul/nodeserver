"use strict";
const crypto = require("crypto");
const box = require("./secretBox");
const vault = require("./twitchSessionVault");
const { custody } = require("./twitchReuseCustody");
const { createClient } = require("./twitchConnections");
const { check, loginName, fingerprint } = vault;

function sessionView(row) {
  return Object.fromEntries(
    [
      "login",
      "userId",
      "cookieCount",
      "cookieNames",
      "authExpiresAt",
      "hasPersistent",
      "capturedAt",
      "validatedAt",
      "validationStatus",
      "validationError",
      "source",
      "updatedAt",
    ].map((k) => [k, row[k]]),
  );
}
function testView(row) {
  return Object.fromEntries(
    [
      "_id",
      "login",
      "userId",
      "state",
      "active",
      "plan",
      "custody",
      "result",
      "reason",
      "actor",
      "expiresAt",
      "attemptAt",
      "finishedAt",
      "holdReleasedAt",
      "executionHost",
      "captureJobId",
      "createdAt",
      "updatedAt",
    ]
      .map((k) => [k, row[k]])
      .concat([["reuseAllowed", false]]),
  );
}
// Unknown errors may contain credential-bearing driver/request objects.
function errorCode(error) {
  return /^(?:[a-z][a-z0-9_]{0,220})$/.test(error?.code || "")
    ? error.code
    : "lab_operation_failed";
}

function createLab({
  db,
  Sessions,
  Tests,
  fleet,
  clientFactory = createClient,
  validate = vault.validateToken,
  now = () => new Date(),
  claimGate,
  testContext = async () => ({}),
}) {
  const soldClaimGate =
    claimGate ||
    require("./twitchSoldClaimGate").createClaimGate({
      db,
      now: () => now().getTime(),
    });
  const pools = () => db.collection("availableaccounts");
  const note = (job) => "twitch-reuse-lab:" + job._id;
  async function poolFor(login) {
    const p = await pools().findOne({ usernameLower: login });
    check(p, "pool_account_missing", 404);
    return p;
  }
  async function sessionFor(login) {
    const s = await Sessions.findOne({ login }).select("+jarCipher").lean();
    check(s, "session_missing", 404);
    return s;
  }
  async function credentials(login) {
    const [pool, session] = await Promise.all([
      poolFor(login),
      sessionFor(login),
    ]);
    check(String(pool.twitchId) === session.userId, "pool_identity_changed");
    const jar = vault.openJar(session);
    const client = clientFactory({
      token: pool.clientSecret,
      sessionToken: jar.token,
    });
    return { pool, session, jar, client };
  }
  async function listSessions({ q = "", page = 1 } = {}) {
    check(
      typeof q === "string" && /^[a-z0-9_]{0,25}$/i.test(q),
      "invalid_search",
      400,
    );
    page = Math.max(1, Math.min(Number(page) || 1, 10000));
    const filter = q ? { login: new RegExp("^" + q, "i") } : {};
    const [rows, total] = await Promise.all([
      Sessions.find(filter)
        .sort({ updatedAt: -1 })
        .skip((page - 1) * 30)
        .limit(30)
        .lean(),
      Sessions.countDocuments(filter),
    ]);
    return {
      sessions: rows.map(sessionView),
      total,
      page,
      productionLinked: false,
      reuseAllowed: false,
    };
  }
  async function importJars(body) {
    const entries = vault.unpackImport(body),
      results = [];
    for (const entry of entries) {
      try {
        check(
          !(await Tests.exists({ login: entry.login, active: true })),
          "active_test_blocks_import",
        );
        const pool = await poolFor(entry.login);
        check(
          /^\d+$/.test(pool.twitchId || ""),
          "pool_numeric_identity_required",
        );
        const jar = vault.normalizeJar(entry.login, entry.cookies);
        await validate(jar.token, {
          login: entry.login,
          userId: String(pool.twitchId),
        });
        const parsedAt = new Date(entry.capturedAt || now());
        const row = await Sessions.findOneAndUpdate(
          { login: entry.login },
          {
            $set: {
              login: entry.login,
              userId: String(pool.twitchId),
              version: crypto.randomUUID(),
              jarCipher: vault.sealJar(jar),
              cookieCount: jar.cookieCount,
              cookieNames: jar.cookieNames,
              authExpiresAt: jar.authExpiresAt,
              hasPersistent: jar.hasPersistent,
              capturedAt:
                Number.isFinite(parsedAt.getTime()) && parsedAt <= now()
                  ? parsedAt
                  : now(),
              validatedAt: now(),
              validationStatus: "valid",
              validationError: "",
              source: "operator_import",
            },
          },
          { upsert: true, returnDocument: "after", runValidators: true },
        ).lean();
        results.push({
          login: entry.login,
          success: true,
          session: sessionView(row),
        });
      } catch (e) {
        results.push({
          login: entry.login,
          success: false,
          error: errorCode(e),
        });
      }
    }
    return { results };
  }
  async function validateSession(login) {
    login = loginName(login);
    const session = await sessionFor(login);
    try {
      const pool = await poolFor(login);
      const jar = vault.openJar(session);
      check(String(pool.twitchId) === session.userId, "pool_identity_changed");
      await validate(jar.token, { login, userId: String(pool.twitchId) });
      await Sessions.updateOne(
        { _id: session._id, version: session.version },
        {
          $set: {
            validatedAt: now(),
            validationStatus: "valid",
            validationError: "",
          },
        },
      );
      return { login, valid: true };
    } catch (e) {
      await Sessions.updateOne(
        { _id: session._id, version: session.version },
        {
          $set: {
            validatedAt: now(),
            validationStatus: [
              "session_expired",
              "auth_cookie_expired",
            ].includes(e.code)
              ? "expired"
              : "check_failed",
            validationError: errorCode(e),
          },
        },
      );
      throw e;
    }
  }
  async function inspect(login, gameId) {
    login = loginName(login);
    const { pool, client } = await credentials(login);
    const expected = { login, userId: String(pool.twitchId) };
    const connections = await client.list(expected);
    const link = gameId ? await client.inventory(expected, gameId) : undefined;
    return {
      ...connections,
      games: await client.games(expected),
      link,
      reuseAllowed: false,
    };
  }
  async function prepare(body, actor) {
    const login = loginName(body.login);
    const { pool, session, client } = await credentials(login);
    const evidence = await custody(db, pool, { fleet, now: now().getTime() });
    check(
      evidence.scope !== "owner_retained_overwatch_drop_access" ||
        body.gameId === "515025",
      "sold_scope_overwatch_only",
    );
    if (evidence.scope === "owner_retained_overwatch_drop_access")
      evidence.claims = await soldClaimGate(pool);
    const plan = await client.prepare({
      login,
      userId: String(pool.twitchId),
      gameId: body.gameId,
      publisherClientId: body.publisherClientId,
    });
    const row = await Tests.create({
      ...(await testContext(pool)),
      login,
      userId: String(pool.twitchId),
      poolId: pool._id,
      sessionVersion: session.version,
      farmHash: fingerprint(pool.clientSecret),
      plan,
      custody: evidence,
      state: "planned",
      active: true,
      actor: String(actor || "operator").slice(0, 100),
      expiresAt: new Date(now().getTime() + 15 * 60000),
    });
    return testView(row.toObject());
  }
  async function getJob(id) {
    check(
      typeof id === "string" && /^[a-f0-9]{24}$/i.test(id),
      "invalid_test_id",
      400,
    );
    const job = await Tests.findById(id).select("+farmHash +holdCipher").lean();
    check(job, "test_missing", 404);
    return job;
  }
  async function release(job) {
    if (!job.holdCipher || job.holdReleasedAt) return;
    let before;
    try {
      before = JSON.parse(box.decrypt(job.holdCipher));
    } catch {
      throw new vault.LabError("hold_backup_unreadable");
    }
    // Only these three fields ever change. Preserve missing legacy fields too.
    const set = {},
      unset = {};
    for (const key of ["status", "claimedAt", "claimedNote"]) {
      if (Object.hasOwn(before, key))
        set[key] =
          key === "claimedAt" && before[key]
            ? new Date(before[key])
            : before[key];
      else unset[key] = "";
    }
    const currentIdentity = await pools().findOne({ _id: job.poolId });
    check(
      currentIdentity &&
        currentIdentity.usernameLower === job.login &&
        String(currentIdentity.twitchId) === job.userId &&
        fingerprint(currentIdentity.clientSecret) === job.farmHash,
      "hold_identity_changed_requires_review",
    );
    const result = await pools().updateOne(
      {
        _id: job.poolId,
        clientSecret: currentIdentity.clientSecret,
        usernameLower: job.login,
        status: "claimed",
        claimedNote: note(job),
      },
      {
        ...(Object.keys(set).length ? { $set: set } : {}),
        ...(Object.keys(unset).length ? { $unset: unset } : {}),
      },
    );
    if (result.matchedCount !== 1) {
      const current = await pools().findOne({ _id: job.poolId });
      // Crash recovery: restoration succeeded, but the job write did not.
      const matches =
        current &&
        ["status", "claimedAt", "claimedNote"].every(
          (k) => JSON.stringify(current[k]) === JSON.stringify(before[k]),
        );
      check(matches, "hold_changed_requires_review");
    }
    await Tests.updateOne(
      { _id: job._id },
      { $set: { holdReleasedAt: now() } },
    );
  }
  async function finishVerified(job, result) {
    await Tests.updateOne(
      { _id: job._id },
      {
        $set: {
          result,
          reason: "disconnected_relink_delivery_pending",
          state: "verified",
        },
      },
    );
    await release(job);
    await Tests.updateOne(
      { _id: job._id },
      { $set: { active: false, finishedAt: now() } },
    );
  }
  async function execute(id) {
    const original = await getJob(id);
    check(
      original.state === "planned" && original.active && !original.attemptAt,
      "test_already_started",
    );
    check(original.expiresAt > now(), "plan_expired");
    const started = await Tests.findOneAndUpdate(
      { _id: id, state: "planned", active: true, attemptAt: null },
      { $set: { state: "executing", reason: "checking_custody" } },
      { returnDocument: "after" },
    ).lean();
    check(started, "test_already_started");
    let job = original;
    try {
      const { pool, session, client } = await credentials(job.login);
      check(
        String(pool._id) === String(job.poolId) &&
          fingerprint(pool.clientSecret) === job.farmHash,
        "farm_identity_changed",
      );
      check(
        session.version === job.sessionVersion,
        "session_changed_prepare_again",
      );
      await custody(db, pool, { fleet, now: now().getTime() });
      const before = Object.fromEntries(
        ["status", "claimedAt", "claimedNote"]
          .filter((k) => Object.hasOwn(pool, k))
          .map((k) => [k, pool[k]]),
      );
      const holdCipher = box.encrypt(JSON.stringify(before));
      // Backup precedes hold acquisition, so recovery works at every crash boundary.
      const savedHold = await Tests.updateOne(
        { _id: id, state: "executing", active: true },
        { $set: { holdCipher } },
      );
      check(savedHold.matchedCount === 1, "test_no_longer_executing");
      const held = await pools().updateOne(
        {
          _id: pool._id,
          status: "available",
          clientSecret: pool.clientSecret,
          listed: { $ne: true },
          manualSold: { $ne: true },
          soldGames: pool.soldGames ?? { $exists: false },
          claimedNote: pool.claimedNote ?? { $exists: false },
          claimedAt: pool.claimedAt ?? null,
        },
        {
          $set: { status: "claimed", claimedAt: now(), claimedNote: note(job) },
        },
      );
      if (held.matchedCount !== 1) {
        await Tests.updateOne({ _id: id }, { $unset: { holdCipher: "" } });
        throw new vault.LabError("hold_not_acquired");
      }
      job = await getJob(id);
      const heldPool = await poolFor(job.login);
      const evidence = await custody(db, heldPool, {
        holdNote: note(job),
        fleet,
        now: now().getTime(),
      });
      const result = await client.disconnect(job.plan.target, {
        execute: true,
        onPrepared: async (plan) => {
          const current = await poolFor(job.login);
          check(
            String(current._id) === String(job.poolId) &&
              fingerprint(current.clientSecret) === job.farmHash,
            "farm_identity_changed",
          );
          const finalCustody = await custody(db, current, {
            holdNote: note(job),
            fleet: async () => evidence.fleet,
            now: now().getTime(),
          });
          if (finalCustody.scope === "owner_retained_overwatch_drop_access")
            finalCustody.claims = await soldClaimGate(current);
          const marker = await Tests.updateOne(
            { _id: id, state: "executing", active: true, attemptAt: null },
            {
              $set: {
                plan,
                custody: finalCustody,
                attemptAt: now(),
                reason: "disconnect_attempted",
              },
            },
          );
          check(marker.modifiedCount === 1, "attempt_already_recorded");
          job = await getJob(id);
        },
      });
      if (result.verified) await finishVerified(job, result);
      else
        await Tests.updateOne(
          { _id: id },
          { $set: { result, state: "awaiting_verify", reason: result.reason } },
        );
    } catch (error) {
      job = await getJob(id);
      await Tests.updateOne(
        { _id: id },
        {
          $set: {
            state: job.attemptAt ? "awaiting_verify" : "failed",
            reason: errorCode(error),
          },
        },
      );
      if (!job.attemptAt) {
        try {
          await release(job);
          await Tests.updateOne(
            { _id: id },
            { $set: { active: false, finishedAt: now() } },
          );
        } catch {
          await Tests.updateOne(
            { _id: id },
            {
              $set: { state: "review", reason: "hold_changed_requires_review" },
            },
          );
        }
      }
    }
    return testView(await getJob(id));
  }
  async function recheck(id) {
    const job = await getJob(id);
    check(job.attemptAt && job.plan, "no_attempt_to_verify");
    check(
      job.state !== "executing" ||
        now().getTime() - new Date(job.updatedAt).getTime() > 3 * 60000,
      "execution_in_progress",
    );
    const pool = await poolFor(job.login);
    check(
      String(pool._id) === String(job.poolId) &&
        fingerprint(pool.clientSecret) === job.farmHash,
      "farm_identity_changed",
    );
    try {
      const result = await clientFactory({ token: pool.clientSecret }).verify(
        job.plan,
      );
      if (result.verified && job.active) await finishVerified(job, result);
      else
        await Tests.updateOne(
          { _id: id },
          {
            $set: {
              result,
              reason: result.verified
                ? "disconnected_relink_delivery_pending"
                : result.reason,
              ...(!job.active
                ? { state: result.verified ? "verified" : "recheck_changed" }
                : {}),
            },
          },
        );
    } catch (e) {
      await Tests.updateOne({ _id: id }, { $set: { reason: errorCode(e) } });
    }
    return testView(await getJob(id));
  }
  async function close(id) {
    const job = await getJob(id);
    check(job.active, "test_already_closed");
    check(
      job.state !== "executing" ||
        now().getTime() - new Date(job.updatedAt).getTime() > 3 * 60000,
      "execution_in_progress",
    );
    const claimed = await Tests.updateOne(
      { _id: id, active: true, state: job.state, updatedAt: job.updatedAt },
      { $set: { state: "closing" } },
    );
    check(claimed.modifiedCount === 1, "test_changed_recheck");
    try {
      await release(job);
    } catch (e) {
      await Tests.updateOne(
        { _id: id },
        { $set: { state: "review", reason: errorCode(e) } },
      );
      throw e;
    }
    await Tests.updateOne(
      { _id: id, active: true },
      {
        $set: {
          state: job.attemptAt ? "closed_unresolved" : "cancelled",
          active: false,
          finishedAt: now(),
          reason: job.attemptAt
            ? "operator_closed_reuse_blocked"
            : "operator_cancelled",
        },
      },
    );
    return testView(await getJob(id));
  }
  async function removeSession(login) {
    login = loginName(login);
    check(
      !(await Tests.exists({ login, active: true })),
      "active_test_blocks_delete",
    );
    await Sessions.deleteOne({ login });
    return { removed: true, login };
  }
  async function listTests() {
    return {
      tests: (await Tests.find().sort({ createdAt: -1 }).limit(50).lean()).map(
        testView,
      ),
      productionLinked: false,
      reuseAllowed: false,
    };
  }
  return {
    ready: () => Promise.all([Sessions.init(), Tests.init()]),
    listSessions,
    importJars,
    validateSession,
    inspect,
    prepare,
    execute,
    recheck,
    close,
    removeSession,
    listTests,
  };
}
let instance;
function getLab() {
  if (!instance)
    instance = createLab({
      db: require("mongoose").connection.db,
      Sessions: require("../models/TwitchSession"),
      Tests: require("../models/TwitchReuseTest"),
    });
  return instance;
}
module.exports = { createLab, getLab, sessionView, testView, errorCode };
