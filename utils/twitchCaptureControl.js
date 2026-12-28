// JavaScript, Twitch capture service, Node.js 20, engine not applicable.
"use strict";
const crypto = require("crypto"),
  net = require("net");
const box = require("./secretBox");
const {
  check,
  loginName,
  fingerprint,
  LabError,
} = require("./twitchSessionVault");
const { custody } = require("./twitchReuseCustody");
const { errorCode } = require("./twitchReuseLab");
const VPN_COUNTRIES = ["CA", "FR", "DE", "JP", "NL", "SG", "GB", "US"];
const noRotation = { $nin: ["pending", "issued"] };
function jobView(row) {
  return Object.fromEntries(
    [
      "_id",
      "login",
      "userId",
      "state",
      "active",
      "reason",
      "cookieCount",
      "custody",
      "startedAt",
      "finishedAt",
      "holdReleasedAt",
      "createdAt",
      "updatedAt",
      "localDisconnect",
      "localOutcome",
      "localTestId",
    ].map((k) => [k, row[k]]),
  );
}
function createCaptureControl({
  db,
  Devices,
  Jobs,
  lab,
  fleet,
  now = () => new Date(),
  deviceId = "primary",
}) {
  check(
    ["primary", "secondary"].includes(deviceId),
    "invalid_capture_device",
    400,
  );
  const scope = {
    deviceId: deviceId === "primary" ? { $in: [null, "primary"] } : deviceId,
  };
  const pools = () => db.collection("availableaccounts");
  const note = (j) => "twitch-capture:" + j._id;
  // These fields are checked, never restored, for cookie-only captures.
  const capturePoolHash = (p) =>
    fingerprint(
      JSON.stringify(
        Object.fromEntries(
          [
            "usernameLower",
            "twitchId",
            "status",
            "claimedAt",
            "claimedNote",
            "password",
            "clientSecret",
            "soldGames",
            "usageHistory",
            "manualSold",
            "listed",
          ].map((k) => [k, p[k]]),
        ),
      ),
    );

  async function ready() {
    await Promise.all([Devices.init(), Jobs.init(), lab.ready()]);
    await Devices.updateOne(
      { _id: deviceId },
      { $setOnInsert: { paused: true, status: "not_paired" } },
      { upsert: true },
    );
  }
  async function status() {
    const d = await Devices.findById(deviceId).lean();
    return {
      device: {
        id: deviceId,
        paired: !!(await Devices.exists({
          _id: deviceId,
          tokenHash: { $exists: true },
        })),
        paused: d.paused,
        currentJobId: d.currentJobId,
        lastSeenAt: d.lastSeenAt,
        online: d.lastSeenAt && now() - d.lastSeenAt < 45000,
        status: d.status,
        exitChanged: d.exitChanged,
        lastCaptureAt: d.lastCaptureAt,
        version: d.version,
        vpnMode: d.vpnMode || "manual",
        vpnCountries: d.vpnCountries?.length ? d.vpnCountries : ["JP", "US"],
        vpnReady: d.vpnReady === true,
        vpnCountry: d.vpnCountry,
        rotation: {
          id: d.rotationId,
          countryCode: d.rotationCountry,
          state: d.rotationState,
          requestedAt: d.rotationRequestedAt,
          startedAt: d.rotationStartedAt,
          finishedAt: d.rotationFinishedAt,
          reason: d.rotationReason,
        },
      },
      jobs: (
        await Jobs.find(scope).sort({ createdAt: -1 }).limit(50).lean()
      ).map(jobView),
    };
  }
  async function pair() {
    check(
      !(await Jobs.exists({
        ...scope,
        active: true,
        state: { $ne: "queued" },
      })),
      "capture_running",
    );
    const key = crypto.randomBytes(32).toString("hex");
    await Devices.updateOne(
      { _id: deviceId },
      { $set: { tokenHash: fingerprint(key), paused: true, status: "paired" } },
    );
    return { pairingKey: key };
  }
  async function auth(value) {
    check(
      typeof value === "string" && /^Bearer [a-f0-9]{64}$/.test(value),
      "agent_unauthorized",
      401,
    );
    const d = await Devices.findOne({
      _id: { $in: ["primary", "secondary"] },
      tokenHash: fingerprint(value.slice(7)),
    })
      .select("+tokenHash +lastExitHash")
      .lean();
    check(
      d?.tokenHash &&
        crypto.timingSafeEqual(
          Buffer.from(d.tokenHash, "hex"),
          Buffer.from(fingerprint(value.slice(7)), "hex"),
        ),
      "agent_unauthorized",
      401,
    );
    return d;
  }
  async function setPaused(paused) {
    check(typeof paused === "boolean", "invalid_pause", 400);
    await Devices.updateOne(
      { _id: deviceId },
      { $set: { paused, status: paused ? "paused" : "ready" } },
    );
    return status();
  }
  async function agentStop(reason, detail) {
    check(
      [
        "cookie_cleanup_failed",
        "capture_cleanup_failed",
        "capture_interrupted",
        "capture_result_uncertain",
        "local_state_unavailable",
        "local_recovery_failed",
        "disconnect_requires_review",
      ].includes(reason),
      "invalid_stop_reason",
      400,
    );
    await Devices.updateOne(
      { _id: deviceId },
      { $set: { paused: true, status: reason, lastSeenAt: now() } },
    );
    const device = await Devices.findById(deviceId).lean();
    if (device?.currentJobId) {
      const job = await Jobs.findById(device.currentJobId).lean();
      if (job?.localDisconnect && job.batchId) {
        const batch = await db
          .collection("twitchdisconnectbatches")
          .findOneAndUpdate(
            {
              _id: job.batchId,
              active: true,
              ...(deviceId === "primary"
                ? {
                    $or: [
                      { deviceIds: deviceId },
                      { deviceIds: { $exists: false } },
                    ],
                  }
                : { deviceIds: deviceId }),
            },
            {
              $set: {
                paused: true,
                reason,
                errorDeviceId: deviceId,
                ...(/^(?:local|graphql|transport|integrity|publisher|sold|custody|session|token|identity|invalid|missing)_[a-z0-9_]{1,100}$/.test(
                  detail || "",
                )
                  ? { localError: detail }
                  : {}),
                updatedAt: now(),
              },
            },
            { returnDocument: "after" },
          );
        // The worker does not tick paused batches. Pause peer devices here so
        // their queued jobs cannot receive credentials after this stop returns.
        if (batch)
          await Devices.updateMany(
            {
              _id: {
                $in: (batch.deviceIds || ["primary"]).filter(
                  (id) =>
                    id !== deviceId && ["primary", "secondary"].includes(id),
                ),
              },
            },
            { $set: { paused: true, status: "batch_paused" } },
          );
      }
    }
    return { paused: true };
  }
  async function checkpoint(id) {
    const j = await getJob(id);
    return {
      job: {
        id: String(j._id),
        login: j.login,
        state: j.state,
        active: j.active,
        cookieCount: j.cookieCount,
        holdReleased: !!j.holdReleasedAt,
        localDisconnect: j.localDisconnect === true,
        localOutcome: j.localOutcome,
        localTestId: j.localTestId,
      },
    };
  }
  async function setVpn(body) {
    check(
      ["manual", "automatic"].includes(body?.mode),
      "invalid_vpn_mode",
      400,
    );
    check(
      Array.isArray(body.countries) &&
        body.countries.length >= 2 &&
        body.countries.length <= 8 &&
        new Set(body.countries).size === body.countries.length &&
        body.countries.every((c) => VPN_COUNTRIES.includes(c)),
      "invalid_vpn_countries",
      400,
    );
    const saved = await Devices.updateOne(
      {
        _id: deviceId,
        paused: true,
        currentJobId: null,
        rotationState: noRotation,
      },
      {
        $set: { vpnMode: body.mode, vpnCountries: body.countries },
        $unset: { vpnVerifiedExitHash: "", vpnVerifiedCountry: "" },
      },
    );
    check(saved.matchedCount === 1, "pause_before_vpn_change");
    return status();
  }
  async function requestRotation(d, automatic = false) {
    check(
      d.vpnReady === true && VPN_COUNTRIES.includes(d.vpnCountry),
      "nord_bridge_not_ready",
    );
    const countries = d.vpnCountries?.length ? d.vpnCountries : ["JP", "US"];
    const index = countries.indexOf(d.vpnCountry);
    const countryCode = countries[(index + 1) % countries.length];
    const id = crypto.randomBytes(16).toString("hex");
    const saved = await Devices.updateOne(
      {
        _id: deviceId,
        currentJobId: null,
        rotationState: noRotation,
        vpnCountry: d.vpnCountry,
        vpnReady: true,
        ...(automatic
          ? { paused: false, vpnMode: "automatic", vpnCountries: countries }
          : {}),
      },
      {
        $set: {
          rotationId: id,
          rotationCountry: countryCode,
          rotationState: "pending",
          rotationRequestedAt: now(),
          status: "rotating_vpn",
        },
        $unset: {
          rotationReason: "",
          rotationStartedAt: "",
          rotationFinishedAt: "",
          vpnVerifiedExitHash: "",
          vpnVerifiedCountry: "",
        },
      },
    );
    check(saved.modifiedCount === 1, "vpn_rotation_or_capture_running");
    return id;
  }
  async function rotateNow() {
    check(
      !(await Jobs.exists({
        ...scope,
        active: true,
        state: { $ne: "queued" },
      })),
      "capture_running",
    );
    const d = await Devices.findById(deviceId).lean();
    check(d.lastSeenAt && now() - d.lastSeenAt < 45000, "companion_offline");
    await requestRotation(d);
    return status();
  }
  async function rotationResult(body) {
    check(
      body && /^[a-f0-9]{32}$/.test(body.id || ""),
      "invalid_rotation_id",
      400,
    );
    const d = await Devices.findById(deviceId)
      .select("+rotationExitHash")
      .lean();
    check(d.rotationId === body.id, "vpn_rotation_changed");
    if (["complete", "failed"].includes(d.rotationState))
      return { recorded: true, verified: d.rotationState === "complete" };
    check(
      d.rotationState === "issued" && !d.currentJobId,
      "vpn_rotation_not_issued",
    );
    const good =
      body.ok === true &&
      net.isIP(body.exitIp) &&
      body.countryCode === d.rotationCountry &&
      fingerprint(body.exitIp) !== d.rotationExitHash;
    const set = {
      rotationState: good ? "complete" : "failed",
      rotationFinishedAt: now(),
      status: good ? "vpn_ready" : "vpn_failed",
    };
    if (good)
      Object.assign(set, {
        vpnVerifiedExitHash: fingerprint(body.exitIp),
        vpnVerifiedCountry: d.rotationCountry,
        vpnCountry: d.rotationCountry,
        vpnReady: true,
      });
    else
      Object.assign(set, {
        paused: true,
        rotationReason: [
          "rotation_unconfirmed",
          "rotation_exit_unverified",
          "rotation_not_ready",
          "rotation_needs_review",
          "nord_bridge_unavailable",
          "nord_bridge_timeout",
          "nord_connection_failed",
          "vpn_bridge_failed",
          "vpn_exit_probe_failed",
          "vpn_server_proof_failed",
        ].includes(body.reason)
          ? body.reason
          : "vpn_rotation_unverified",
        vpnReady: false,
      });
    const saved = await Devices.updateOne(
      {
        _id: deviceId,
        rotationId: body.id,
        rotationState: "issued",
        currentJobId: null,
      },
      { $set: set },
    );
    check(saved.modifiedCount === 1, "vpn_rotation_changed");
    return { recorded: true, verified: good };
  }
  async function enqueue(logins, options = {}) {
    check(
      !(options.captureOnly === true && options.localDisconnect === true),
      "capture_only_cannot_unlink",
      400,
    );
    check(
      Array.isArray(logins) && logins.length > 0 && logins.length <= 10,
      "queue_limit_10",
      400,
    );
    const results = [];
    for (const name of [...new Set(logins.map(loginName))]) {
      try {
        const p = await pools().findOne({ usernameLower: name });
        check(p, "pool_account_missing");
        check(!!p.password, "capture_password_unavailable");
        check(
          !(await db
            .collection("twitchreusetests")
            .findOne({ login: name, active: true })),
          "active_unlink_test",
        );
        await custody(db, p, {
          fleet: async () => ({ deferredUntilCapture: true }),
          now: now().getTime(),
          captureOnly: options.captureOnly === true,
        });
        const j = await Jobs.create({
          deviceId,
          login: name,
          userId: String(p.twitchId),
          poolId: p._id,
          farmHash: fingerprint(p.clientSecret),
          ...(options.captureOnly === true ? { captureOnly: true } : {}),
          ...(options.localDisconnect
            ? { localDisconnect: true, batchId: options.batchId }
            : {}),
        });
        results.push({ login: name, success: true, id: j._id });
      } catch (e) {
        results.push({
          login: name,
          success: false,
          error: e.code === 11000 ? "already_queued" : errorCode(e),
        });
      }
    }
    return { results };
  }
  async function getJob(id) {
    check(
      typeof id === "string" && /^[a-f0-9]{24}$/i.test(id),
      "invalid_capture_id",
      400,
    );
    const j = await Jobs.findById(id)
      .select("+farmHash +holdCipher +nonceHash +exitHash +captureBaselineHash")
      .lean();
    check(j, "capture_missing", 404);
    check(
      (j.deviceId || "primary") === deviceId,
      "capture_device_mismatch",
      403,
    );
    return j;
  }
  async function release(j) {
    if (j.captureOnly) {
      check(!j.holdCipher, "capture_only_unexpected_hold");
      return;
    }
    if (!j.holdCipher || j.holdReleasedAt) return;
    let before;
    try {
      before = JSON.parse(box.decrypt(j.holdCipher));
    } catch {
      throw new LabError("capture_hold_backup_unreadable");
    }
    const set = {},
      unset = {};
    for (const k of ["status", "claimedAt", "claimedNote"]) {
      if (Object.hasOwn(before, k))
        set[k] =
          k === "claimedAt" && before[k] ? new Date(before[k]) : before[k];
      else unset[k] = "";
    }
    const p = await pools().findOne({ _id: j.poolId });
    check(
      p &&
        p.usernameLower === j.login &&
        fingerprint(p.clientSecret) === j.farmHash,
      "capture_identity_changed",
    );
    const r = await pools().updateOne(
      {
        _id: j.poolId,
        clientSecret: p.clientSecret,
        status: "claimed",
        claimedNote: note(j),
      },
      {
        ...(Object.keys(set).length ? { $set: set } : {}),
        ...(Object.keys(unset).length ? { $unset: unset } : {}),
      },
    );
    check(
      r.matchedCount === 1 ||
        ["status", "claimedAt", "claimedNote"].every(
          (k) => JSON.stringify(p[k]) === JSON.stringify(before[k]),
        ),
      "capture_hold_changed",
    );
    await Jobs.updateOne({ _id: j._id }, { $set: { holdReleasedAt: now() } });
  }
  async function close(
    id,
    reason = "operator_closed",
    fromAgent = false,
    continueQueue = false,
  ) {
    const skip = fromAgent && continueQueue;
    let j = await getJob(id);
    check(j.active, "capture_already_closed");
    if (j.localDisconnect)
      check(
        !(await db
          .collection("twitchreusetests")
          .findOne({ captureJobId: j._id, active: true })),
        "local_unlink_requires_review",
      );
    check(
      fromAgent ||
        !["preparing", "logging_in"].includes(j.state) ||
        now() - new Date(j.updatedAt) > 180000,
      "capture_in_progress",
    );
    const marked = await Jobs.updateOne(
      { _id: j._id, active: true, state: j.state, updatedAt: j.updatedAt },
      { $set: { state: "closing" } },
    );
    check(marked.modifiedCount === 1, "capture_changed");
    try {
      await release(j);
    } catch (e) {
      await Jobs.updateOne(
        { _id: j._id },
        { $set: { state: "review", reason: errorCode(e) } },
      );
      await Devices.updateOne(
        { _id: deviceId, currentJobId: j._id },
        { $set: { paused: true, status: "capture_hold_changed" } },
      );
      throw e;
    }
    // Save the consumed exit while the job still owns its device slot. A racing
    // poll must not hand out the next account against the old checkpoint.
    await Devices.updateOne(
      { _id: deviceId, currentJobId: j._id },
      {
        $set: {
          ...(!skip ? { paused: true, status: "paused" } : {}),
          ...(["logging_in", "captured"].includes(j.state) && j.exitHash
            ? { lastExitHash: j.exitHash }
            : {}),
        },
      },
    );
    await Jobs.updateOne(
      { _id: j._id },
      {
        $set: {
          state:
            j.state === "captured"
              ? "captured"
              : skip
                ? "skipped"
                : "cancelled",
          active: false,
          reason,
          finishedAt: now(),
        },
      },
    );
    await Devices.updateOne(
      { _id: deviceId, currentJobId: j._id },
      {
        $unset: { currentJobId: "" },
      },
    );
    if (skip)
      await Devices.updateOne(
        { _id: deviceId, currentJobId: null, paused: false },
        { $set: { status: "ready" } },
      ); // Never undo an operator pause or overwrite a subsequent handoff.
    return status();
  }
  async function poll(body) {
    check(body && net.isIP(body.exitIp), "exit_ip_required", 400);
    let d = await Devices.findById(deviceId)
      .select("+lastExitHash +vpnVerifiedExitHash")
      .lean();
    const exitHash = fingerprint(body.exitIp);
    const changed = !d.lastExitHash || exitHash !== d.lastExitHash;
    const vpnReady =
      body.nord?.connected === true &&
      body.nord?.connecting !== true &&
      body.nord?.busy !== true &&
      VPN_COUNTRIES.includes(body.nord?.countryCode);
    const vpnCountry = VPN_COUNTRIES.includes(body.nord?.countryCode)
      ? body.nord.countryCode
      : "";
    await Devices.updateOne(
      { _id: deviceId },
      {
        $set: {
          lastSeenAt: now(),
          version: String(body.version || "").slice(0, 30),
          exitChanged: changed,
          vpnReady,
          vpnCountry,
        },
      },
    );
    Object.assign(d, { vpnReady, vpnCountry });
    // Busy companion heartbeats can update presence, but never claim work.
    if (body.heartbeat === true) return { command: "heartbeat" };
    // A pending rotation is explicit work, even while the login queue is paused.
    if (["pending", "issued"].includes(d.rotationState)) {
      if (d.currentJobId) return { command: "wait_active" };
      if (now() - (d.rotationStartedAt || d.rotationRequestedAt) > 120000) {
        await Devices.updateOne(
          {
            _id: deviceId,
            rotationId: d.rotationId,
            rotationState: d.rotationState,
          },
          {
            $set: {
              paused: true,
              rotationState: "failed",
              rotationReason: "vpn_rotation_timeout",
              rotationFinishedAt: now(),
              status: "vpn_failed",
            },
          },
        );
        return { command: "paused", error: "vpn_rotation_timeout" };
      }
      if (d.rotationState === "issued") {
        return { command: "wait_vpn" };
      }
      if (!vpnReady) return { command: "bridge_required" };
      const issued = await Devices.updateOne(
        {
          _id: deviceId,
          rotationId: d.rotationId,
          rotationState: "pending",
          currentJobId: null,
        },
        {
          $set: {
            rotationState: "issued",
            rotationStartedAt: now(),
            rotationExitHash: exitHash,
          },
        },
      );
      return issued.modifiedCount
        ? {
            command: "rotate_vpn",
            rotation: { id: d.rotationId, countryCode: d.rotationCountry },
          }
        : { command: "wait_vpn" };
    }
    if (d.paused) return { command: "paused" };
    let j = d.currentJobId
      ? await Jobs.findById(d.currentJobId)
          .select("+farmHash +holdCipher")
          .lean()
      : null;
    if (j)
      check(
        (j.deviceId || "primary") === deviceId,
        "capture_device_mismatch",
        403,
      );
    if (j && !j.active) {
      await Devices.updateOne(
        { _id: deviceId, currentJobId: j._id },
        { $unset: { currentJobId: "" } },
      );
      // A completion can have changed the exit checkpoint after this poll's
      // device read. Start any next handoff from a fresh poll, never this snapshot.
      return { command: "wait_active" };
    }
    if (j && j.state !== "queued")
      return { command: "wait_active", job: jobView(j) };
    if (!j)
      j = await Jobs.findOne({ ...scope, active: true, state: "queued" })
        .sort({ createdAt: 1 })
        .select("+farmHash")
        .lean();
    if (!j) {
      await Devices.updateOne({ _id: deviceId }, { $set: { status: "idle" } });
      return { command: "idle" };
    }
    if (d.vpnMode === "automatic") {
      if (!vpnReady) {
        await Devices.updateOne(
          { _id: deviceId },
          { $set: { status: "nord_bridge_required" } },
        );
        return { command: "bridge_required" };
      }
      if (
        !changed ||
        d.vpnVerifiedExitHash !== exitHash ||
        d.vpnVerifiedCountry !== vpnCountry
      ) {
        try {
          await requestRotation(d, true);
        } catch (e) {
          if (e.message !== "vpn_rotation_or_capture_running") throw e;
        }
        return { command: "wait_vpn" };
      }
    }
    if (!changed) {
      await Devices.updateOne(
        { _id: deviceId },
        { $set: { status: "waiting_vpn" } },
      );
      return { command: "change_vpn" };
    }
    if (!d.currentJobId) {
      const reserved = await Devices.updateOne(
        {
          _id: deviceId,
          paused: false,
          currentJobId: null,
          rotationState: noRotation,
          vpnMode: d.vpnMode || { $in: [null, "manual"] },
          ...(d.vpnMode === "automatic"
            ? {
                vpnReady: true,
                vpnCountry,
                vpnVerifiedExitHash: exitHash,
                vpnVerifiedCountry: vpnCountry,
              }
            : {}),
        },
        { $set: { currentJobId: j._id } },
      );
      if (!reserved.modifiedCount) return { command: "wait_active" };
    }
    const claimed = await Jobs.updateOne(
      { _id: j._id, active: true, state: "queued" },
      { $set: { state: "preparing", startedAt: now(), exitHash } },
    );
    if (!claimed.modifiedCount) return { command: "wait_active" };
    try {
      const p = await pools().findOne({ _id: j.poolId });
      if (j.localDisconnect) {
        const version = String(body.version || "")
          .split(".")
          .map(Number);
        check(
          version[0] > 0 || (version[0] === 0 && version[1] >= 3),
          "local_companion_update_required",
        );
      }
      check(
        p &&
          p.usernameLower === j.login &&
          String(p.twitchId) === j.userId &&
          fingerprint(p.clientSecret) === j.farmHash,
        "capture_identity_changed",
      );
      check(
        !(await db
          .collection("twitchreusetests")
          .findOne({ login: j.login, active: true })),
        "active_unlink_test",
      );
      const evidence = await custody(db, p, {
        fleet,
        now: now().getTime(),
        captureOnly: j.captureOnly === true,
      });
      check(
        !(await Devices.exists({ _id: deviceId, paused: true })),
        "capture_paused",
      );
      if (j.captureOnly) {
        const hash = capturePoolHash(p);
        const backed = await Jobs.updateOne(
          { _id: j._id, state: "preparing", active: true },
          { $set: { captureBaselineHash: hash, custody: evidence } },
        );
        check(backed.matchedCount === 1, "capture_changed");
        const fresh = await pools().findOne({ _id: p._id });
        check(fresh && capturePoolHash(fresh) === hash, "capture_pool_changed");
      } else {
        const before = Object.fromEntries(
          ["status", "claimedAt", "claimedNote"]
            .filter((k) => Object.hasOwn(p, k))
            .map((k) => [k, p[k]]),
        );
        const holdCipher = box.encrypt(JSON.stringify(before));
        const backed = await Jobs.updateOne(
          { _id: j._id, state: "preparing", active: true },
          { $set: { holdCipher, custody: evidence } },
        );
        check(backed.matchedCount === 1, "capture_changed");
        const held = await pools().updateOne(
          {
            _id: p._id,
            status: p.status,
            clientSecret: p.clientSecret,
            claimedNote: p.claimedNote ?? { $exists: false },
            claimedAt: p.claimedAt ?? null,
            listed: { $ne: true },
            manualSold: { $ne: true },
            soldGames: p.soldGames ?? { $exists: false },
          },
          {
            $set: { status: "claimed", claimedAt: now(), claimedNote: note(j) },
          },
        );
        if (!held.matchedCount) {
          await Jobs.updateOne({ _id: j._id }, { $unset: { holdCipher: "" } });
          throw new LabError("capture_hold_not_acquired");
        }
        const heldPool = await pools().findOne({ _id: p._id });
        check(
          heldPool && fingerprint(heldPool.clientSecret) === j.farmHash,
          "capture_identity_changed",
        );
        await custody(db, heldPool, {
          holdNote: note(j),
          fleet: async () => evidence.fleet,
          now: now().getTime(),
        });
      }
      const password = box.decrypt(p.password);
      check(password, "capture_password_unavailable");
      const nonce = crypto.randomBytes(24).toString("hex");
      const saved = await Jobs.updateOne(
        { _id: j._id, active: true, state: "preparing" },
        { $set: { state: "logging_in", nonceHash: fingerprint(nonce) } },
      );
      check(saved.modifiedCount === 1, "capture_changed");
      await Devices.updateOne(
        { _id: deviceId },
        { $set: { status: "logging_in" } },
      );
      return {
        command: "login",
        job: {
          id: String(j._id),
          login: j.login,
          userId: j.userId,
          password,
          nonce,
          localDisconnect: j.localDisconnect === true,
          vpnRequired: d.vpnMode === "automatic",
          vpnCountry: d.vpnMode === "automatic" ? vpnCountry : undefined,
        },
      };
    } catch (e) {
      j = await getJob(String(j._id));
      try {
        await release(j);
        await Jobs.updateOne(
          { _id: j._id },
          {
            $set: {
              state: "failed",
              active: false,
              reason: errorCode(e),
              finishedAt: now(),
            },
          },
        );
        await Devices.updateOne(
          { _id: deviceId, currentJobId: j._id },
          {
            $unset: { currentJobId: "" },
            $set: { paused: true, status: "paused" },
          },
        );
      } catch {
        await Jobs.updateOne(
          { _id: j._id },
          { $set: { state: "review", reason: "capture_hold_changed" } },
        );
      }
      return { command: "paused", error: errorCode(e) };
    }
  }
  async function complete(id, body) {
    const j = await getJob(id);
    check(
      net.isIP(body.exitIp) && fingerprint(body.exitIp) === j.exitHash,
      "capture_exit_changed",
    );
    check(
      j.active &&
        j.state === "logging_in" &&
        typeof body.nonce === "string" &&
        fingerprint(body.nonce) === j.nonceHash,
      "capture_nonce_mismatch",
    );
    const p = await pools().findOne({ _id: j.poolId });
    check(
      p &&
        fingerprint(p.clientSecret) === j.farmHash &&
        (j.captureOnly
          ? capturePoolHash(p) === j.captureBaselineHash
          : p.status === "claimed" && p.claimedNote === note(j)),
      j.captureOnly ? "capture_pool_changed" : "capture_hold_changed",
    );
    if (j.captureOnly) {
      check(!j.localDisconnect && !j.holdCipher, "capture_only_cannot_unlink");
      await custody(db, p, { captureOnly: true, fleet, now: now().getTime() });
    }
    const imported = await lab.importJars({
      login: j.login,
      cookies: body.cookies,
      capturedAt: now().toISOString(),
    });
    check(
      imported.results[0]?.success,
      imported.results[0]?.error || "capture_import_failed",
    );
    await Jobs.updateOne(
      { _id: j._id, state: "logging_in" },
      {
        $set: {
          state: "captured",
          cookieCount: imported.results[0].session.cookieCount,
        },
      },
    );
    await release(j);
    const checkpoint = await Devices.updateOne(
      { _id: deviceId, currentJobId: j._id },
      {
        $set: {
          lastExitHash: j.exitHash,
          lastCaptureAt: now(),
          status: j.localDisconnect ? "local_disconnect" : "waiting_vpn",
        },
      },
    );
    check(checkpoint.matchedCount === 1, "capture_checkpoint_changed");
    if (!j.localDisconnect) {
      await Jobs.updateOne(
        { _id: j._id },
        { $set: { active: false, finishedAt: now() } },
      );
      await Devices.updateOne(
        { _id: deviceId, currentJobId: j._id },
        { $unset: { currentJobId: "" } },
      );
    }
    return {
      saved: true,
      login: j.login,
      cookieCount: imported.results[0].session.cookieCount,
      localDisconnect: j.localDisconnect === true,
    };
  }
  async function failed(id, body) {
    const j = await getJob(id);
    check(
      typeof body.nonce === "string" && fingerprint(body.nonce) === j.nonceHash,
      "capture_nonce_mismatch",
    );
    const reason = [
      "login_timeout",
      "login_challenge",
      "login_failed",
      "username_rejected",
      "login_tab_unavailable",
      "browser_unsupported",
      "operator_stopped",
    ].includes(body.reason)
      ? body.reason
      : "capture_failed";
    const skip =
      body.cleanupVerified === true &&
      [
        "login_timeout",
        "login_challenge",
        "login_failed",
        "username_rejected",
        "login_tab_unavailable",
        "browser_unsupported",
      ].includes(reason);
    const result = await close(id, reason, true, skip);
    return {
      ...result,
      skipped: skip,
      continuing: skip && !result.device.paused,
    };
  }
  return {
    ready,
    status,
    pair,
    auth,
    setPaused,
    agentStop,
    checkpoint,
    setVpn,
    rotateNow,
    rotationResult,
    enqueue,
    close,
    poll,
    complete,
    failed,
  };
}
const instances = new Map();
function getCaptureControl(deviceId = "primary") {
  if (!instances.has(deviceId))
    instances.set(
      deviceId,
      createCaptureControl({
        deviceId,
        db: require("mongoose").connection.db,
        Devices: require("../models/TwitchCaptureDevice"),
        Jobs: require("../models/TwitchCaptureJob"),
        lab: require("./twitchReuseLab").getLab(),
      }),
    );
  return instances.get(deviceId);
}
module.exports = { createCaptureControl, getCaptureControl };
