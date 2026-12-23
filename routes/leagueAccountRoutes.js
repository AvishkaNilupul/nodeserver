const express = require("express");
const mongoose = require("mongoose");
const path = require("path");
const { requireSuperadmin } = require("../middleware/auth");
const { decrypt } = require("../utils/secretBox");
const Account = require("../models/LeagueAccount");
const SalesState = require("../models/LeagueSalesState");
const { SERVERS, serverOf } = require("../tools/league-signup/regions.cjs");
const { blockers, publishingBlockers } = require("../utils/leagueProduct");

function publicRow(account) {
  const {
    _id,
    localId,
    accountName,
    requestedCountry,
    proxyCountry,
    requestedServer,
    country,
    gameServer,
    regionCheckedAt,
    regionEvidence,
    gameInitialized,
    gameInitializedAt,
    gameEvidence,
    riotId,
    puuid,
    emailVerified,
    loginVerifiedAt,
    level,
    rank,
    previousRank,
    rankedReady,
    tutorialCompleted,
    tutorialStarted,
    skinCount,
    championCount,
    blueEssence,
    riotPoints,
    inventoryCheckedAt,
    inventoryEvidence,
    stage,
    signedUpAt,
    importedAt,
    notes,
    listingId,
    listingUrl,
    priceUsd,
    soldAt,
    updatedAt,
  } = account;
  return {
    _id: String(_id),
    localId,
    accountName,
    requestedCountry,
    proxyCountry,
    requestedServer,
    country,
    gameServer,
    regionCheckedAt,
    regionEvidence,
    gameInitialized,
    gameInitializedAt,
    gameEvidence,
    riotId,
    puuid,
    emailVerified,
    loginVerifiedAt,
    level,
    rank,
    previousRank,
    rankedReady,
    tutorialCompleted,
    tutorialStarted,
    skinCount,
    championCount,
    blueEssence,
    riotPoints,
    inventoryCheckedAt,
    inventoryEvidence,
    stage,
    signedUpAt,
    importedAt,
    notes,
    listingId,
    listingUrl,
    priceUsd,
    soldAt,
    updatedAt,
    blockers: blockers(account),
    publishingBlockers: publishingBlockers(account),
  };
}

function buildUpdate(body, current) {
  const update = {};
  for (const [key, limit] of [
    ["notes", 2000],
    ["riotId", 100],
    ["puuid", 100],
    ["rank", 40],
    ["previousRank", 40],
  ]) {
    if (!(key in body)) continue;
    if (typeof body[key] !== "string" || body[key].length > limit)
      throw Error("Invalid " + key);
    update[key] = body[key].trim();
  }
  for (const [key, max] of [
    ["level", 100000],
    ["skinCount", 1500],
    ["championCount", 174],
    ["blueEssence", 250000],
    ["riotPoints", 50000],
  ]) {
    if (!(key in body)) continue;
    const value = body[key];
    if (
      value !== null &&
      (!Number.isInteger(value) || value < 0 || value > max)
    )
      throw Error("Invalid " + key);
    update[key] = value;
  }
  for (const key of ["rankedReady", "tutorialCompleted", "tutorialStarted"]) {
    if (!(key in body)) continue;
    if (body[key] !== null && typeof body[key] !== "boolean")
      throw Error("Invalid " + key);
    update[key] = body[key];
  }
  const inventoryFields = [
    "level",
    "rank",
    "previousRank",
    "skinCount",
    "championCount",
    "blueEssence",
    "riotPoints",
    "rankedReady",
    "tutorialCompleted",
    "tutorialStarted",
  ];
  if (
    inventoryFields.some((key) => key in update && update[key] !== current[key])
  ) {
    update.inventoryCheckedAt = null;
    update.inventoryEvidence = "";
  }
  if ("inventoryCheck" in body) {
    if (
      typeof body.inventoryCheck !== "string" ||
      !body.inventoryCheck.trim() ||
      body.inventoryCheck.length > 500
    )
      throw Error("Inventory verification needs evidence from the game client");
    update.inventoryCheckedAt = new Date();
    update.inventoryEvidence = body.inventoryCheck.trim();
  }
  const hasChecks = [
    "regionCheck",
    "gameInitialized",
    "emailVerified",
    "loginVerified",
    "inventoryCheck",
  ].some((key) => key in body);
  if (hasChecks && current.stage === "signup_pending")
    throw Error("Complete signup before recording account checks");
  if ("regionCheck" in body) {
    const region = body.regionCheck;
    if (
      !region ||
      !/^[A-Z]{2}$/.test(region.country || "") ||
      typeof region.evidence !== "string" ||
      !region.evidence.trim() ||
      region.evidence.length > 500
    ) {
      throw Error(
        "A region check needs the observed country, League server and evidence",
      );
    }
    serverOf(region.gameServer);
    Object.assign(update, {
      country: region.country,
      gameServer: region.gameServer,
      regionEvidence: region.evidence.trim(),
      regionCheckedAt: new Date(),
    });
  }
  if ("gameInitialized" in body) {
    if (typeof body.gameInitialized !== "boolean")
      throw Error("Invalid League setup verification");
    if (
      body.gameInitialized &&
      (typeof body.gameEvidence !== "string" ||
        !body.gameEvidence.trim() ||
        body.gameEvidence.length > 500)
    ) {
      throw Error(
        "League setup verification needs evidence from the game client",
      );
    }
    update.gameInitialized = body.gameInitialized;
    update.gameInitializedAt = body.gameInitialized ? new Date() : null;
    update.gameEvidence = body.gameInitialized ? body.gameEvidence.trim() : "";
  }
  for (const key of ["emailVerified", "loginVerified"]) {
    if (!(key in body)) continue;
    if (typeof body[key] !== "boolean") throw Error("Invalid " + key);
    if (key === "emailVerified") update.emailVerified = body.emailVerified;
    else update.loginVerifiedAt = body.loginVerified ? new Date() : null;
  }
  return update;
}

function createRouter({
  AccountModel = Account,
  StateModel = SalesState,
  eld = require("../utils/eldoradoAccountOffers"),
  sales = require("../utils/leagueSales"),
  JobModel = require("../models/LeagueSignupJob"),
} = {}) {
  const router = express.Router();
  router.get("/league-accounts.html", requireSuperadmin, (_req, res) => {
    res.sendFile(path.join(__dirname, "../public/league-accounts.html"));
  });
  router.use("/api/league", requireSuperadmin, (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  router.use("/api/league", (req, res, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      try {
        if (
          req.get("origin") &&
          new URL(req.get("origin")).host !== req.get("host")
        )
          return res.sendStatus(403);
      } catch {
        return res.sendStatus(403);
      }
      if (req.get("sec-fetch-site") === "cross-site")
        return res.sendStatus(403);
    }
    next();
  });
  router.get("/api/league/accounts", async (_req, res) => {
    try {
      const [docs, permission] = await Promise.all([
        AccountModel.find({}).sort({ createdAt: -1 }).limit(1000).lean(),
        StateModel.findById("eldorado").lean(),
      ]);
      const accounts = docs.map(publicRow);
      const summary = {
        total: accounts.length,
        completed: 0,
        pending: 0,
        ready: 0,
        listed: 0,
        sold: 0,
        regions: 0,
      };
      for (const account of accounts) {
        if (account.stage === "signup_pending") summary.pending++;
        else summary.completed++;
        if (!account.blockers.length) summary.ready++;
        if (account.stage === "listed") summary.listed++;
        if (account.stage === "sold") summary.sold++;
      }
      summary.regions = new Set(
        accounts
          .filter((account) => account.regionCheckedAt)
          .map((account) => account.gameServer)
          .filter(Boolean),
      ).size;
      res.json({
        success: true,
        accounts,
        summary,
        servers: SERVERS,
        permission: permission || { canSell: null, checkedAt: null },
      });
    } catch {
      res
        .status(500)
        .json({ success: false, message: "Could not load League accounts" });
    }
  });
  router.get("/api/league/accounts/:id/credentials", async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.sendStatus(400);
    try {
      const account = await AccountModel.findById(req.params.id)
        .select("+password +email +birthDate")
        .lean();
      if (!account) return res.sendStatus(404);
      const password = decrypt(account.password);
      const email = decrypt(account.email);
      const birthDate = decrypt(account.birthDate);
      if (!password || !email) throw Error("Missing saved credentials");
      res.json({
        success: true,
        accountName: account.accountName,
        password,
        email,
        birthDate,
      });
    } catch {
      res
        .status(500)
        .json({ success: false, message: "Could not read saved credentials" });
    }
  });
  router.patch("/api/league/accounts/:id", async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.sendStatus(400);
    try {
      const current = await AccountModel.findById(req.params.id).lean();
      if (!current) return res.sendStatus(404);
      if (["listing", "listed", "sold"].includes(current.stage)) {
        return res
          .status(409)
          .json({
            success: false,
            message: "Remove the account from sale before changing its details",
          });
      }
      let update;
      try {
        update = buildUpdate(req.body || {}, current);
      } catch (error) {
        return res.status(400).json({ success: false, message: error.message });
      }
      if (!Object.keys(update).length)
        return res
          .status(400)
          .json({ success: false, message: "Nothing to save" });
      const saved = await AccountModel.findOneAndUpdate(
        {
          _id: current._id,
          stage: current.stage,
          updatedAt: current.updatedAt,
        },
        { $set: update },
        { returnDocument: "after", runValidators: true },
      ).lean();
      if (!saved)
        return res
          .status(409)
          .json({
            success: false,
            message: "Account changed; reload and try again",
          });
      res.json({ success: true, account: publicRow(saved) });
    } catch {
      res
        .status(500)
        .json({ success: false, message: "Could not save account details" });
    }
  });
  let checking = false;
  router.post("/api/league/eldorado/check", async (_req, res) => {
    if (checking)
      return res
        .status(409)
        .json({
          success: false,
          message: "An Eldorado access check is already running",
        });
    checking = true;
    try {
      const result = await eld.epicPermission("17");
      const permission = {
        canSell: result.canSell,
        restricted: result.epicIsHighRisk,
        allowHighRiskOffers: result.allowHighRiskOffers,
        checkedAt: new Date(),
        error: result.error
          ? "Eldorado access could not be fully checked. Try again later."
          : "",
      };
      await StateModel.updateOne(
        { _id: "eldorado" },
        { $set: permission },
        { upsert: true },
      );
      res.json({ success: true, permission });
    } catch {
      res
        .status(502)
        .json({ success: false, message: "Eldorado access check failed" });
    } finally {
      checking = false;
    }
  });
  const salesAction = (action) => async (req, res) => {
    try {
      res.json({ success: true, ...(await action(req)) });
    } catch (error) {
      res
        .status(error.safe ? error.status || 400 : 502)
        .json({
          success: false,
          message: error.safe
            ? error.message
            : "League marketplace service is unavailable",
        });
    }
  };
  router.get(
    "/api/league/sales",
    salesAction(() => sales.overview()),
  );
  router.post(
    "/api/league/sales/preview",
    salesAction((req) => sales.preview(req.body || {})),
  );
  router.post(
    "/api/league/sales/publish",
    salesAction(async (req) => ({
      operation: await sales.publish(req.body || {}, req.session.admin.id),
    })),
  );
  router.post(
    "/api/league/sales/sync",
    salesAction(() => sales.sync()),
  );
  const jobs = require("../tools/league-signup/cloud-jobs.cjs");
  router.get("/api/league/jobs", async (_req, res) => {
    try {
      res.json({
        success: true,
        jobs: (
          await JobModel.find({}).sort({ createdAt: -1 }).limit(100).lean()
        ).map((row) => jobs.publicJob(row)),
      });
    } catch {
      res
        .status(500)
        .json({ success: false, message: "Could not load creator jobs" });
    }
  });
  router.post("/api/league/jobs", async (req, res) => {
    try {
      const prior = await JobModel.findOne({
        requestKey: req.body?.requestKey,
      }).lean();
      if (
        !prior &&
        (await JobModel.countDocuments({
          state: { $in: ["queued", "running", "waiting-for-user"] },
        })) >= 20
      )
        return res
          .status(409)
          .json({
            success: false,
            message: "The creator queue has twenty active jobs",
          });
      res.json(await jobs.enqueue({ Job: JobModel, input: req.body || {} }));
    } catch {
      res
        .status(400)
        .json({
          success: false,
          message:
            "Could not queue this target. Use a matching server/country and a stable request key.",
        });
    }
  });
  return router;
}

module.exports = createRouter();
module.exports.createRouter = createRouter;
module.exports._internal = { publicRow, buildUpdate, blockers };
