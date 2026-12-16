"use strict";
const express = require("express");
const { requireSuperadmin } = require("../middleware/auth");
const { getLab, errorCode } = require("../utils/twitchReuseLab");

function makeRouter(
  labProvider = getLab,
  soldProvider = require("../utils/twitchSoldDisconnect").getSoldDisconnect,
) {
  const router = express.Router();
  router.use("/api/twitch-sessions", requireSuperadmin, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!["GET", "HEAD"].includes(req.method)) {
      const site = req.get("Sec-Fetch-Site");
      const origin = req.get("Origin");
      if (
        (site && !["same-origin", "none"].includes(site)) ||
        (origin && origin !== req.protocol + "://" + req.get("host"))
      ) {
        return res
          .status(403)
          .json({ success: false, error: "same_origin_required" });
      }
      if (!req.is("application/json"))
        return res.status(415).json({ success: false, error: "json_required" });
    }
    next();
  });
  const run = (action) => async (req, res) => {
    try {
      const lab = labProvider();
      await lab.ready();
      res.json({ success: true, ...(await action(lab, req)) });
    } catch (e) {
      const code = e?.code === 11000 ? "active_test_exists" : errorCode(e);
      res
        .status(
          e?.code === 11000
            ? 409
            : Number.isInteger(e?.status) && e.status >= 400 && e.status < 600
              ? e.status
              : 500,
        )
        .json({ success: false, error: code });
    }
  };
  router.get(
    "/api/twitch-sessions",
    run((lab, req) => lab.listSessions(req.query)),
  );
  router.post(
    "/api/twitch-sessions/import",
    run((lab, req) => lab.importJars(req.body)),
  );
  router.get(
    "/api/twitch-sessions/tests",
    run((lab) => lab.listTests()),
  );
  router.get(
    "/api/twitch-sessions/sold-overwatch",
    run(() => soldProvider().status()),
  );
  router.post(
    "/api/twitch-sessions/sold-overwatch/start",
    run((_lab, req) =>
      soldProvider().start(req.session.admin.id || req.session.admin.username),
    ),
  );
  router.post(
    "/api/twitch-sessions/sold-overwatch/pause",
    run((_lab, req) => soldProvider().pause(req.body.paused)),
  );
  router.post(
    "/api/twitch-sessions/sold-overwatch/lanes",
    run((_lab, req) => soldProvider().setLanes(req.body.deviceIds)),
  );
  router.post(
    "/api/twitch-sessions/tests",
    run((lab, req) =>
      lab.prepare(req.body, req.session.admin.id || req.session.admin.username),
    ),
  );
  for (const action of ["execute", "recheck", "close"]) {
    router.post(
      "/api/twitch-sessions/tests/:id/" + action,
      run((lab, req) => lab[action](req.params.id)),
    );
  }
  router.post(
    "/api/twitch-sessions/:login/validate",
    run((lab, req) => lab.validateSession(req.params.login)),
  );
  router.post(
    "/api/twitch-sessions/:login/inspect",
    run((lab, req) => lab.inspect(req.params.login, req.body.gameId)),
  );
  router.delete(
    "/api/twitch-sessions/:login",
    run((lab, req) => lab.removeSession(req.params.login)),
  );
  return router;
}
module.exports = makeRouter();
module.exports.makeRouter = makeRouter;
