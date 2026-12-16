"use strict";
// This runner owns only a fixed operator-selected test batch. It never imports
// the production recycler or changes soldGames, sale records or allocation rules.
const crypto = require("crypto");
const { setInterval, clearInterval } = require("node:timers");
const { check } = require("./twitchSessionVault");
const { errorCode } = require("./twitchReuseLab");
const { custody } = require("./twitchReuseCustody");
const { createClaimGate, saleAge } = require("./twitchSoldClaimGate");
const TERMINAL = [
  "verified",
  "previously_verified",
  "already_disconnected",
  "skipped",
  "review",
];

function createSoldDisconnect({
  db,
  lab,
  capture,
  captureFor = () => capture,
  now = () => new Date(),
  claimGate,
  checkCustody = custody,
  executionHost = "mac",
}) {
  const batches = db.collection("twitchdisconnectbatches");
  const items = db.collection("twitchdisconnectitems");
  const gate = claimGate || createClaimGate({ db, now: () => now().getTime() });
  let busy = false;
  const laneIds = (batch) => batch.deviceIds || ["primary"];
  const controls = (batch) => laneIds(batch).map((id) => captureFor(id));
  async function pauseControls(batch, paused) {
    for (const c of controls(batch)) await c.setPaused(paused);
  }
  async function setLanes(deviceIds) {
    check(
      Array.isArray(deviceIds) &&
        deviceIds.length >= 1 &&
        deviceIds.length <= 2 &&
        deviceIds[0] === "primary" &&
        new Set(deviceIds).size === deviceIds.length &&
        deviceIds.every((id) => ["primary", "secondary"].includes(id)),
      "invalid_capture_lanes",
      400,
    );
    const batch = await batches.findOne({
      active: true,
      state: "running",
      paused: true,
    });
    check(batch && !batch.reason, "pause_batch_before_lane_change");
    check(batch.executionHost === "mac", "parallel_capture_requires_mac");
    check(
      !(await db.collection("twitchcapturejobs").findOne({ active: true })),
      "capture_queue_not_idle",
    );
    check(
      !(await db.collection("twitchreusetests").findOne({ active: true })),
      "reuse_lab_not_idle",
    );
    for (const id of deviceIds) {
      const c = captureFor(id);
      await c.ready();
      const d = (await c.status()).device;
      check(
        d.online &&
          d.paired &&
          d.paused &&
          !d.currentJobId &&
          d.vpnReady &&
          d.vpnMode === "automatic" &&
          !["pending", "issued"].includes(d.rotation?.state),
        "capture_lane_not_ready",
      );
    }
    const saved = await batches.updateOne(
      {
        _id: batch._id,
        active: true,
        state: "running",
        paused: true,
        reason: { $in: [null, ""] },
      },
      { $set: { deviceIds, updatedAt: now() } },
    );
    check(saved.matchedCount === 1, "sold_batch_changed");
    return status();
  }
  async function ready() {
    await Promise.all([
      batches.createIndex(
        { active: 1 },
        { unique: true, partialFilterExpression: { active: true } },
      ),
      items.createIndex({ batchId: 1, login: 1 }, { unique: true }),
      items.createIndex({ batchId: 1, state: 1, nextAt: 1 }),
    ]);
  }
  async function status() {
    const batch = await batches.findOne(
      {},
      { sort: { createdAt: -1 }, projection: { leaseOwner: 0, leaseUntil: 0 } },
    );
    if (!batch)
      return { batch: null, productionLinked: false, reuseAllowed: false };
    const counts = {};
    for (const r of await items
      .aggregate([
        { $match: { batchId: batch._id } },
        { $group: { _id: "$state", count: { $sum: 1 } } },
      ])
      .toArray())
      counts[r._id] = r.count;
    return {
      batch,
      counts,
      recent: await items
        .find(
          { batchId: batch._id },
          {
            projection: {
              login: 1,
              state: 1,
              reason: 1,
              updatedAt: 1,
              testId: 1,
              captureId: 1,
              rewardCount: 1,
            },
          },
        )
        .sort({ updatedAt: -1 })
        .limit(30)
        .toArray(),
      productionLinked: false,
      reuseAllowed: false,
      executionHost,
    };
  }
  async function start(actor) {
    await ready();
    check(!(await batches.findOne({ active: true })), "sold_test_batch_active");
    const device = (await capture.status()).device;
    check(device.online && device.paired, "capture_companion_offline");
    check(
      !(await db.collection("twitchcapturejobs").findOne({ active: true })),
      "capture_queue_not_idle",
    );
    check(
      !(await db.collection("twitchreusetests").findOne({ active: true })),
      "reuse_lab_not_idle",
    );
    const sales = await db
      .collection("unclaimedaccounts")
      .find(
        { status: "sold", game: /^overwatch(?: 2)?$/i },
        { projection: { login: 1, loginLower: 1, soldAt: 1, game: 1 } },
      )
      .sort({ _id: 1 })
      .toArray();
    const soldPool = await db
      .collection("availableaccounts")
      .distinct("usernameLower", { soldGames: /^overwatch(?: 2)?$/i });
    const reservations = require("./marketClaimTags").MARKET_CLAIM_TAGS;
    const soldDrops = await db.collection("droplogs").distinct("login", {
      game: /^overwatch(?: 2)?$/i,
      soldAt: { $ne: null },
      soldToUsername: { $nin: [...reservations] },
    });
    const logins = [
      ...new Set(
        [
          ...sales.map((s) => s.loginLower || s.login),
          ...soldPool,
          ...soldDrops,
        ].map((s) => String(s || "").toLowerCase()),
      ),
    ];
    check(
      logins.length > 0 && logins.every((l) => /^[a-z0-9_]{1,25}$/.test(l)),
      "sold_logins_invalid",
    );
    const batch = {
      _id: crypto.randomUUID(),
      active: true,
      paused: true,
      state: "preparing",
      actor: String(actor || "operator").slice(0, 100),
      total: logins.length,
      executionHost,
      createdAt: now(),
      updatedAt: now(),
      productionLinked: false,
      reuseAllowed: false,
    };
    await batches.insertOne(batch);
    // Preparing is durable and paused: a partial insert cannot start any work.
    try {
      await items.insertMany(
        logins.map((login, position) => {
          let reason;
          try {
            saleAge(
              sales.filter(
                (s) =>
                  (s.loginLower || String(s.login || "").toLowerCase()) ===
                  login,
              ),
              now().getTime(),
            );
          } catch (e) {
            reason = errorCode(e);
          }
          return {
            batchId: batch._id,
            login,
            position,
            state: reason ? "skipped" : "pending",
            ...(reason ? { reason } : {}),
            createdAt: now(),
            updatedAt: now(),
          };
        }),
      );
      await capture.setPaused(false);
      await batches.updateOne(
        { _id: batch._id },
        { $set: { paused: false, state: "running", updatedAt: now() } },
      );
    } catch (e) {
      await batches.updateOne(
        { _id: batch._id },
        {
          $set: {
            active: false,
            state: "setup_failed",
            reason: errorCode(e),
            updatedAt: now(),
          },
        },
      );
      throw e;
    }
    return status();
  }
  async function pause(paused) {
    check(typeof paused === "boolean", "invalid_pause");
    const batch = await batches.findOne({ active: true });
    check(batch, "sold_test_batch_missing");
    check(batch.state !== "preparing", "sold_test_batch_preparing");
    if (paused) {
      await batches.updateOne(
        { _id: batch._id },
        { $set: { paused: true, updatedAt: now() } },
      );
      await pauseControls(batch, true);
    } else {
      for (const c of controls(batch)) {
        const d = (await c.status()).device;
        check(d.online && d.paired, "capture_companion_offline");
      }
      await pauseControls(batch, false);
      await batches.updateOne(
        { _id: batch._id },
        { $set: { paused: false, reason: "", updatedAt: now() } },
      );
    }
    return status();
  }
  async function update(item, values) {
    await items.updateOne(
      { _id: item._id },
      { $set: { ...values, updatedAt: now() } },
    );
  }
  async function ensureRunning(batch, lease, lane = capture) {
    check(
      await batches.findOne({
        _id: batch._id,
        active: true,
        paused: false,
        leaseOwner: lease,
        leaseUntil: { $gt: now() },
      }),
      "sold_batch_paused_or_lease_lost",
    );
    check(!(await lane.status()).device.paused, "capture_queue_paused");
  }
  async function processItem(batch, item, lease, lane = capture) {
    const tests = db.collection("twitchreusetests");
    const actor = "sold-batch:" + batch._id;
    if (batch.executionHost === "mac" && item.captureId) {
      const captured = await db
        .collection("twitchcapturejobs")
        .findOne({ _id: new (require("mongodb").ObjectId)(item.captureId) });
      if (captured?.localDisconnect) {
        if (captured.active) return;
        if (captured.localOutcome === "verified")
          check(
            await tests.findOne({
              _id: captured.localTestId,
              captureJobId: captured._id,
              executionHost: "mac",
              active: false,
              state: "verified",
              holdReleasedAt: { $ne: null },
            }),
            "local_verified_test_requires_review",
          );
        await update(item, {
          state: captured.localOutcome === "verified" ? "verified" : "skipped",
          reason:
            captured.localOutcome === "verified"
              ? "exact_rewards_disconnected_on_mac"
              : captured.reason || "local_capture_not_completed",
          ...(captured.localTestId
            ? { testId: String(captured.localTestId) }
            : {}),
        });
        return;
      }
    }
    // Legacy captures need a fresh local browser session. A retained captureId
    // must not let that migration enqueue work when both device lanes are full.
    // Completed local captures above can still retire their item without a slot.
    if (batch.executionHost === "mac" && !lane) return;
    // Find the durable test before doing anything else, including after a crash
    // between lab.prepare() and saving its ID on this item.
    const prior = await tests.findOne(
      { login: item.login, attemptAt: { $ne: null } },
      { sort: { createdAt: -1 } },
    );
    if (prior && prior.actor !== actor) {
      check(!prior.active, "prior_unlink_requires_review");
      const r = await lab.recheck(String(prior._id));
      await update(item, {
        state: r.state === "verified" ? "previously_verified" : "review",
        reason: "prior_attempt_read_only",
        testId: String(prior._id),
      });
      return;
    }
    let testJob = item.testId
      ? await tests.findOne({
          _id: new (require("mongodb").ObjectId)(item.testId),
        })
      : await tests.findOne({ login: item.login, actor });
    if (testJob) {
      const id = String(testJob._id);
      if (testJob.state === "planned" && !testJob.attemptAt) {
        await ensureRunning(batch, lease, lane);
        testJob = await lab.execute(id);
      } else if (testJob.attemptAt && testJob.active) {
        testJob = await lab.recheck(id);
      } else if (testJob.active) {
        // An execution lost before its marker is not replayed. Close only the
        // pre-attempt job after the lab's stale-execution threshold.
        if (now() - new Date(testJob.updatedAt) < 180000) return;
        if (!testJob.attemptAt) await lab.close(id);
        await update(item, {
          state: "review",
          reason: "interrupted_unlink_requires_review",
          testId: id,
        });
        return;
      }
      if (testJob.state === "verified") {
        await update(item, {
          state: "verified",
          reason: "exact_rewards_disconnected",
          testId: id,
          rewardCount: testJob.plan?.before?.link?.inventoryDropIds?.length,
        });
      } else if (testJob.attemptAt && testJob.active) {
        const checks = (item.verifyChecks || 0) + 1;
        await update(item, {
          state: checks >= 12 ? "review" : "verifying",
          reason: testJob.reason,
          testId: id,
          verifyChecks: checks,
          nextAt: new Date(now().getTime() + 15000),
        });
        if (checks >= 12)
          throw Object.assign(
            new Error("unlink_verification_requires_review"),
            { code: "unlink_verification_requires_review" },
          );
      } else
        await update(item, {
          state: "skipped",
          reason: testJob.reason || "unlink_not_executed",
          testId: id,
        });
      return;
    }
    const pool = await db
      .collection("availableaccounts")
      .findOne({ usernameLower: item.login });
    check(pool, "pool_account_missing");
    await checkCustody(db, pool, { now: now().getTime() });
    const claims = await gate(pool);
    await update(item, {
      state: item.state === "capturing" ? "capturing" : "checking",
      claims,
      rewardCount: claims.rewards.length,
    });
    if (batch.executionHost === "mac") {
      await ensureRunning(batch, lease, lane);
      if (item.captureId)
        check(
          !(await tests.findOne({
            login: item.login,
            actor,
            attemptAt: { $ne: null },
          })),
          "prior_unlink_requires_review",
        );
      const existing = await db
        .collection("twitchcapturejobs")
        .findOne({ login: item.login }, { sort: { createdAt: -1 } });
      if (
        existing?.localDisconnect &&
        existing.batchId === batch._id &&
        !item.forceFreshLocal
      ) {
        await update(item, {
          state: "capturing",
          captureId: String(existing._id),
        });
        return;
      }
      check(
        !existing || existing.state === "captured",
        "prior_capture_failure_no_retry",
      );
      const queued = (
        await lane.enqueue([item.login], {
          localDisconnect: true,
          batchId: batch._id,
        })
      ).results[0];
      check(queued.success, queued.error || "capture_enqueue_failed");
      await update(item, {
        state: "capturing",
        captureId: String(queued.id),
        forceFreshLocal: false,
        ...(item.captureId ? { priorCaptureId: item.captureId } : {}),
      });
      return;
    }
    if (item.captureId) {
      const job = await db
        .collection("twitchcapturejobs")
        .findOne({ _id: new (require("mongodb").ObjectId)(item.captureId) });
      check(job, "batch_capture_missing");
      if (job.active) return;
      if (job.state !== "captured") {
        await update(item, {
          state: "skipped",
          reason: job.reason || "capture_not_completed",
        });
        return;
      }
    }
    const session = await db
      .collection("twitchsessions")
      .findOne({ login: item.login }, { projection: { _id: 1 } });
    let valid = false;
    if (session) {
      try {
        valid = (await lab.validateSession(item.login)).valid;
      } catch (e) {
        if (
          !["session_expired", "auth_cookie_expired", "token_invalid"].includes(
            e.code,
          )
        )
          throw e;
      }
    }
    if (!valid) {
      check(!item.captureId, "captured_session_invalid");
      const existing = await db
        .collection("twitchcapturejobs")
        .findOne({ login: item.login }, { sort: { createdAt: -1 } });
      if (existing && existing.createdAt >= batch.createdAt) {
        // Recover enqueue's durable result rather than enqueueing twice.
        await update(item, {
          state: "capturing",
          captureId: String(existing._id),
        });
        return;
      }
      check(
        !existing || existing.state === "captured",
        "prior_capture_failure_no_retry",
      );
      await ensureRunning(batch, lease, lane);
      const result = (await lane.enqueue([item.login])).results[0];
      check(result.success, result.error || "capture_enqueue_failed");
      await update(item, { state: "capturing", captureId: String(result.id) });
      return;
    }
    const inspection = await lab.inspect(item.login);
    const apps = inspection.apps.filter(
      (a) => a.clientName === "Blizzard Battle.Net",
    );
    const game = inspection.games.find((g) => g.gameId === "515025");
    if (apps.length === 0 && game?.connected === false) {
      await update(item, {
        state: "already_disconnected",
        reason: "no_publisher_grant_no_mutation",
      });
      return;
    }
    check(
      apps.length === 1 && game?.connected === true,
      "publisher_connection_ambiguous",
    );
    await ensureRunning(batch, lease, lane);
    testJob = await lab.prepare(
      {
        login: item.login,
        gameId: "515025",
        publisherClientId: apps[0].clientID,
      },
      actor,
    );
    await update(item, { state: "unlinking", testId: String(testJob._id) });
    // Execution occurs on the next tick; the saved test is always reviewable.
  }
  async function tick() {
    if (busy) return;
    busy = true;
    const lease = crypto.randomUUID();
    let batch, renew;
    try {
      batch = await batches.findOneAndUpdate(
        {
          active: true,
          paused: false,
          state: "running",
          $or: [
            { leaseUntil: { $exists: false } },
            { leaseUntil: { $lte: now() } },
          ],
        },
        {
          $set: {
            leaseOwner: lease,
            leaseUntil: new Date(now().getTime() + 120000),
          },
        },
        { returnDocument: "after" },
      );
      if (!batch) return;
      renew = setInterval(
        () =>
          batches
            .updateOne(
              { _id: batch._id, leaseOwner: lease },
              { $set: { leaseUntil: new Date(now().getTime() + 120000) } },
            )
            .catch(() => {}),
        20000,
      );
      renew.unref();
      const lanes = [];
      for (const id of laneIds(batch)) {
        const control = captureFor(id);
        lanes.push({ id, control, device: (await control.status()).device });
      }
      const stopped = lanes.find((l) => l.device.paused);
      if (stopped) {
        const device = stopped.device;
        const source =
          device.rotation?.state === "failed"
            ? device.rotation.reason
            : device.status;
        const reason = /^[a-z][a-z0-9_]{1,100}$/.test(source || "")
          ? "capture_" + source
          : "capture_queue_paused";
        await batches.updateOne(
          { _id: batch._id, leaseOwner: lease },
          {
            $set: {
              paused: true,
              reason,
              errorDeviceId: stopped.id,
              updatedAt: now(),
            },
          },
        );
        await pauseControls(batch, true);
        return;
      }
      const activeCaptures =
        batch.executionHost === "mac"
          ? await db
              .collection("twitchcapturejobs")
              .find({ active: true }, { projection: { _id: 1, deviceId: 1 } })
              .toArray()
          : [];
      const free = lanes.find(
        (l) =>
          l.device.online &&
          !l.device.currentJobId &&
          !activeCaptures.some((j) => (j.deviceId || "primary") === l.id),
      );
      const activeIds = activeCaptures.map((j) => String(j._id));
      const item = await items.findOne(
        {
          batchId: batch._id,
          state: { $nin: TERMINAL },
          ...(batch.executionHost === "mac"
            ? {
                captureId: free
                  ? { $nin: activeIds }
                  : { $exists: true, $nin: activeIds },
              }
            : {}),
          $or: [{ nextAt: { $exists: false } }, { nextAt: { $lte: now() } }],
        },
        { sort: { position: 1 } },
      );
      if (!item) {
        if (
          await items.countDocuments({
            batchId: batch._id,
            state: { $nin: TERMINAL },
          })
        )
          return;
        await batches.updateOne(
          { _id: batch._id, leaseOwner: lease },
          {
            $set: {
              active: false,
              state: "complete",
              finishedAt: now(),
              updatedAt: now(),
            },
          },
        );
        return;
      }
      // A capture can own the temporary pool hold while we wait. Inspect that
      // job first instead of mistaking the runner's own hold for a custody issue.
      if (item.state === "capturing" && item.captureId) {
        const j = await db
          .collection("twitchcapturejobs")
          .findOne({ _id: new (require("mongodb").ObjectId)(item.captureId) });
        if (j?.active) return;
        if (j && j.state !== "captured") {
          await update(item, {
            state: "skipped",
            reason: j.reason || "capture_not_completed",
          });
          return;
        }
      }
      try {
        await processItem(
          batch,
          item,
          lease,
          batch.executionHost === "mac" ? free?.control || null : capture,
        );
      } catch (e) {
        const code = errorCode(e);
        const frame = String(e?.stack || "").match(
          /\/(utils|routes)\/([a-zA-Z0-9_-]+\.js):(\d+):\d+/,
        );
        const diagnostic = {
          errorClass: /^[A-Za-z]{1,40}$/.test(e?.name || "") ? e.name : "Error",
          errorLocation: frame
            ? frame[1] + "/" + frame[2] + ":" + frame[3]
            : "unknown",
        };
        const stop =
          /(?:requires_review|lease_lost|queue_paused|lab_operation_failed|transport|rate_limited|http_failed|graphql_failed|no_user|inventory_unavailable|session_validation_unavailable)/.test(
            code,
          );
        if (!stop) {
          const orphan = await db.collection("twitchreusetests").findOne({
            login: item.login,
            actor: "sold-batch:" + batch._id,
            active: true,
            state: "planned",
            attemptAt: null,
          });
          if (orphan) await lab.close(String(orphan._id));
          await update(item, { state: "skipped", reason: code });
        } else {
          await batches.updateOne(
            // A companion stop can race an in-flight eligibility read. Keep
            // its original diagnosis instead of replacing it with lease loss.
            { _id: batch._id, paused: false },
            {
              $set: {
                paused: true,
                reason: code,
                ...diagnostic,
                updatedAt: now(),
              },
            },
          );
          await pauseControls(batch, true);
        }
      }
    } finally {
      if (renew) clearInterval(renew);
      busy = false;
      if (batch)
        await batches.updateOne(
          { _id: batch._id, leaseOwner: lease },
          { $unset: { leaseOwner: "", leaseUntil: "" } },
        );
    }
  }
  return { ready, status, start, pause, tick, setLanes };
}
let instance, timer;
function getSoldDisconnect() {
  if (!instance)
    instance = createSoldDisconnect({
      db: require("mongoose").connection.db,
      lab: require("./twitchReuseLab").getLab(),
      capture: require("./twitchCaptureControl").getCaptureControl(),
      captureFor: require("./twitchCaptureControl").getCaptureControl,
    });
  return instance;
}
async function startWorker() {
  if (timer) return;
  const service = getSoldDisconnect();
  await service.ready();
  timer = setInterval(
    () =>
      service
        .tick()
        .catch(() => console.error("[twitch-sold-test] worker check failed")),
    1000,
  );
  timer.unref();
}
module.exports = {
  createSoldDisconnect,
  getSoldDisconnect,
  startWorker,
  TERMINAL,
};
