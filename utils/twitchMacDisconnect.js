"use strict";
const { check, fingerprint } = require("./twitchSessionVault");
const { createLab } = require("./twitchReuseLab");
const { createClaimGate } = require("./twitchSoldClaimGate");
const { verifyObserved } = require("./twitchConnections");
const PUBLISHER = "m6ei7k7akrt4ytl6kzcbxk3nzlml15";
const GAME = "515025";

function normalizeLocalInventory(data, job) {
  check(
    data?.login === job.login && data.userId === job.userId,
    "local_inventory_identity_mismatch",
  );
  const inv = data.inventory;
  check(
    Array.isArray(inv?.gameEventDrops) &&
      inv.gameEventDrops.length <= 2000 &&
      Array.isArray(inv.dropCampaignsInProgress) &&
      inv.dropCampaignsInProgress.length <= 500,
    "local_inventory_invalid",
  );
  const drops = inv.gameEventDrops.map((d) => {
    const g = d.benefit?.game || d.game;
    return {
      benefitId: d.benefit?.id || d.id,
      dropId: d.id,
      name: d.name || d.benefit?.name,
      game: g?.displayName,
      gameId: g?.id,
      count: d.totalCount || 1,
      awardedAt: d.lastAwardedAt,
      source: "gameEventDrop",
      connected: d.isConnected === true,
    };
  });
  const inProgress = inv.dropCampaignsInProgress.flatMap((c) => {
    check(
      Array.isArray(c.timeBasedDrops) && c.timeBasedDrops.length <= 500,
      "local_inventory_invalid",
    );
    return c.timeBasedDrops.map((d) => ({
      name: d.benefitEdges?.[0]?.benefit?.name || d.name,
      game: (d.benefitEdges?.[0]?.benefit?.game || c.game)?.displayName,
      campaign: c.name,
      claimed: d.self?.isClaimed === true,
    }));
  });
  return { login: job.login, twitchId: job.userId, drops, inProgress };
}
function validatePlan(plan, job, inventory) {
  check(
    plan?.target?.login === job.login &&
      plan.target.userId === job.userId &&
      plan.target.gameId === GAME &&
      plan.target.publisherClientId === PUBLISHER &&
      !plan.target.campaignId,
    "local_target_mismatch",
  );
  check(
    plan.publisherName === "Blizzard Battle.Net" &&
      plan.before?.link?.connected === true,
    "local_publisher_mismatch",
  );
  check(
    plan.before.apps?.some(
      (a) => a.clientID === PUBLISHER && a.clientName === "Blizzard Battle.Net",
    ),
    "local_publisher_missing",
  );
  const after = {
    ...plan.before,
    apps: plan.before.apps.filter((a) => a.clientID !== PUBLISHER),
    link: { ...plan.before.link, connected: false },
  };
  check(verifyObserved(plan, after).verified, "local_plan_invalid");
  const ids = inventory.drops
    .filter((d) => d.gameId === GAME)
    .map((d) => d.dropId)
    .sort();
  check(
    ids.length > 0 &&
      JSON.stringify(ids) === JSON.stringify(plan.before.link.inventoryDropIds),
    "local_reward_snapshot_mismatch",
  );
}
async function validateFarm(pool) {
  let r, data;
  try {
    r = await globalThis.fetch("https://id.twitch.tv/oauth2/validate", {
      headers: { Authorization: "OAuth " + pool.clientSecret },
      redirect: "error",
      signal: globalThis.AbortSignal.timeout(15000),
    });
    data = await r.json();
  } catch {
    check(false, "local_farm_validation_unavailable");
  }
  check(
    r.status === 200 &&
      data.login === pool.usernameLower &&
      data.user_id === String(pool.twitchId),
    "local_farm_validation_failed",
  );
}

function createMacDisconnect({
  db,
  Sessions,
  Tests,
  now = () => new Date(),
  farmValidation = validateFarm,
  deviceId = "primary",
}) {
  check(
    ["primary", "secondary"].includes(deviceId),
    "invalid_capture_device",
    400,
  );
  const jobs = db.collection("twitchcapturejobs"),
    devices = db.collection("twitchcapturedevices");
  async function jobFor(id, body, running = false) {
    check(
      typeof id === "string" && /^[a-f0-9]{24}$/i.test(id),
      "invalid_capture_id",
    );
    const job = await jobs.findOne({
      _id: new (require("mongodb").ObjectId)(id),
    });
    check(
      job?.localDisconnect && job.active && job.state === "captured",
      "local_session_not_active",
    );
    check(
      (job.deviceId || "primary") === deviceId,
      "capture_device_mismatch",
      403,
    );
    check(job.holdReleasedAt, "local_capture_hold_not_released");
    check(JSON.stringify(body).length <= 1000000, "local_payload_too_large");
    check(
      typeof body.nonce === "string" &&
        fingerprint(body.nonce) === job.nonceHash,
      "capture_nonce_mismatch",
    );
    check(fingerprint(body.exitIp) === job.exitHash, "local_exit_changed");
    check(
      await devices.findOne({ _id: deviceId, currentJobId: job._id }),
      "local_device_slot_changed",
    );
    if (running) {
      const batch = await db
        .collection("twitchdisconnectbatches")
        .findOne({ _id: job.batchId, active: true, executionHost: "mac" });
      check(batch && (!batch.paused || !batch.reason), "local_batch_paused");
    }
    check(
      await db.collection("twitchdisconnectitems").findOne({
        batchId: job.batchId,
        login: job.login,
        captureId: String(job._id),
      }),
      "local_batch_capture_mismatch",
    );
    const pool = await db
      .collection("availableaccounts")
      .findOne({ _id: job.poolId });
    check(
      pool?.usernameLower === job.login &&
        String(pool.twitchId) === job.userId &&
        fingerprint(pool.clientSecret) === job.farmHash,
      "local_farm_identity_changed",
    );
    return { job, pool };
  }
  function labFor(job, body) {
    const inventory = body.inventory
      ? normalizeLocalInventory(body.inventory, job)
      : null;
    if (body.plan) {
      check(inventory, "local_inventory_required");
      validatePlan(body.plan, job, inventory);
    }
    const gate = createClaimGate({
      db,
      inventory: async () => {
        check(inventory, "local_inventory_required");
        return inventory;
      },
      now: () => now().getTime(),
    });
    return createLab({
      db,
      Sessions,
      Tests,
      now,
      claimGate: gate,
      testContext: async () => ({
        executionHost: "mac",
        captureJobId: job._id,
      }),
      clientFactory: () => ({
        prepare: async () => body.plan,
        disconnect: async (_target, { onPrepared }) => {
          await onPrepared(body.plan);
          return {
            attempted: true,
            accepted: false,
            verified: false,
            reason: "awaiting_mac_disconnect",
            executionHost: "mac",
            reuseAllowed: false,
          };
        },
        verify: async (plan) => {
          check(body.after, "local_observation_required");
          return verifyObserved(plan, body.after);
        },
      }),
    });
  }
  async function prepare(id, body) {
    const { job } = await jobFor(id, body, true);
    check(!job.localTestId, "local_test_already_prepared");
    check(body.plan && body.inventory, "local_plan_required");
    const lab = labFor(job, body);
    await lab.ready();
    const test = await lab.prepare(
      body.plan.target,
      "sold-batch:" + job.batchId,
    );
    await jobs.updateOne(
      { _id: job._id, active: true, localTestId: { $exists: false } },
      { $set: { localTestId: test._id } },
    );
    return { testId: String(test._id), prepared: true };
  }
  async function permit(id, body) {
    const { job } = await jobFor(id, body, true);
    check(String(job.localTestId) === body.testId, "local_test_mismatch");
    const test = await Tests.findById(job.localTestId).lean();
    check(
      test?.captureJobId?.equals(job._id) && test.executionHost === "mac",
      "local_test_mismatch",
    );
    check(
      ["login", "userId", "publisherClientId", "gameId", "campaignId"].every(
        (k) => test.plan.target[k] === body.plan?.target?.[k],
      ),
      "local_target_changed",
    );
    const result = await labFor(job, body).execute(body.testId);
    check(
      result.attemptAt &&
        result.active &&
        result.state === "awaiting_verify" &&
        result.reason === "awaiting_mac_disconnect",
      "local_permit_denied",
    );
    return { permitted: true, testId: body.testId };
  }
  async function result(id, body) {
    const { job, pool } = await jobFor(id, body);
    check(String(job.localTestId) === body.testId, "local_test_mismatch");
    const test = await Tests.findById(job.localTestId).lean();
    check(
      test?.attemptAt && test.captureJobId?.equals(job._id),
      "local_attempt_missing",
    );
    if (verifyObserved(test.plan, body.after).verified)
      await farmValidation(pool);
    const r = await labFor(job, body).recheck(body.testId);
    if (r.state === "verified" && !r.active && r.holdReleasedAt)
      await jobs.updateOne(
        { _id: job._id },
        { $set: { localOutcome: "verified" } },
      );
    return { verified: r.state === "verified" && !r.active, reason: r.reason };
  }
  async function abort(id, body) {
    const { job } = await jobFor(id, body);
    const allowed =
      /^(?:custody_blocked_[a-z_]+|sold_[a-z_]+|sale_under_seven_days|publisher_not_connected|campaign_not_connected|publisher_connection_ambiguous)$/;
    check(allowed.test(body.reason || ""), "local_abort_requires_review");
    const test = await Tests.findOne({ captureJobId: job._id }).lean();
    check(!test?.attemptAt, "local_attempt_requires_review");
    if (test?.active) {
      check(test.state === "planned", "local_attempt_requires_review");
      await labFor(job, {}).close(String(test._id));
    }
    await jobs.updateOne(
      { _id: job._id },
      { $set: { localOutcome: "skipped", reason: body.reason } },
    );
    return { skipped: true };
  }
  async function finish(id, body) {
    const { job } = await jobFor(id, body);
    check(body.cleanupVerified === true, "local_cleanup_unconfirmed");
    check(
      ["verified", "skipped"].includes(job.localOutcome),
      "local_disconnect_unfinished",
    );
    check(
      !(await Tests.exists({ captureJobId: job._id, active: true })),
      "local_hold_requires_review",
    );
    await jobs.updateOne(
      { _id: job._id, active: true },
      { $set: { active: false, finishedAt: now() } },
    );
    await devices.updateOne(
      { _id: deviceId, currentJobId: job._id },
      { $unset: { currentJobId: "" }, $set: { status: "waiting_vpn" } },
    );
    return { finished: true, outcome: job.localOutcome };
  }
  return { prepare, permit, result, abort, finish };
}
const instances = new Map();
function getMacDisconnect(deviceId = "primary") {
  if (!instances.has(deviceId))
    instances.set(
      deviceId,
      createMacDisconnect({
        deviceId,
        db: require("mongoose").connection.db,
        Sessions: require("../models/TwitchSession"),
        Tests: require("../models/TwitchReuseTest"),
      }),
    );
  return instances.get(deviceId);
}
module.exports = {
  createMacDisconnect,
  getMacDisconnect,
  normalizeLocalInventory,
  validatePlan,
  PUBLISHER,
  GAME,
};
