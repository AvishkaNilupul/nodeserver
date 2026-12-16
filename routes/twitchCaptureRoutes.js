"use strict";
const express = require("express");
const { requireSuperadmin } = require("../middleware/auth");
const { getCaptureControl } = require("../utils/twitchCaptureControl");
const { errorCode } = require("../utils/twitchReuseLab");
function makeRouters(
  provider = getCaptureControl,
  macProvider = require("../utils/twitchMacDisconnect").getMacDisconnect,
) {
  function respond(action) {
    return async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const control =
          req.captureControl || provider(req.query.deviceId || "primary");
        await control.ready();
        res.json({ success: true, ...(await action(control, req)) });
      } catch (e) {
        res
          .status(
            Number.isInteger(e.status) && e.status >= 400 && e.status < 600
              ? e.status
              : 500,
          )
          .json({ success: false, error: errorCode(e) });
      }
    };
  }
  const admin = express.Router();
  admin.use("/api/twitch-capture", requireSuperadmin, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.method !== "GET") {
      const origin = req.get("Origin"),
        site = req.get("Sec-Fetch-Site");
      if (
        (origin && origin !== req.protocol + "://" + req.get("host")) ||
        (site && !["same-origin", "none"].includes(site))
      )
        return res
          .status(403)
          .json({ success: false, error: "same_origin_required" });
      if (!req.is("application/json"))
        return res.status(415).json({ success: false, error: "json_required" });
    }
    next();
  });
  admin.get(
    "/api/twitch-capture",
    respond((c) => c.status()),
  );
  admin.post(
    "/api/twitch-capture/pair",
    respond((c) => c.pair()),
  );
  admin.post(
    "/api/twitch-capture/pause",
    respond((c, r) => c.setPaused(r.body.paused)),
  );
  admin.post(
    "/api/twitch-capture/vpn",
    respond((c, r) => c.setVpn(r.body)),
  );
  admin.post(
    "/api/twitch-capture/vpn/rotate",
    respond((c) => c.rotateNow()),
  );
  admin.post(
    "/api/twitch-capture/queue",
    respond((c, r) => c.enqueue(r.body.logins)),
  );
  admin.post(
    "/api/twitch-capture/jobs/:id/close",
    respond((c, r) => c.close(r.params.id)),
  );
  const agent = express.Router();
  agent.use(async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      const c = provider();
      await c.ready();
      const d = await c.auth(req.get("Authorization"));
      req.captureDeviceId = d?._id || "primary";
      req.captureControl = provider(req.captureDeviceId);
      next();
    } catch (e) {
      res.status(e.status || 500).json({ success: false, error: errorCode(e) });
    }
  });
  const peerIp = (r) => String(r.ip || "").replace(/^::ffff:/, "");
  agent.get(
    "/ip",
    respond((_c, r) => ({ ip: peerIp(r) })),
  );
  agent.get(
    "/jobs/:id/checkpoint",
    respond((c, r) => c.checkpoint(r.params.id)),
  );
  agent.post(
    "/stop",
    respond((c, r) => c.agentStop(r.body.reason, r.body.detail)),
  );
  agent.post(
    "/poll",
    respond((c, r) => c.poll({ ...r.body, exitIp: peerIp(r) })),
  );
  agent.post(
    "/vpn/result",
    respond((c, r) => c.rotationResult({ ...r.body, exitIp: peerIp(r) })),
  );
  agent.post(
    "/jobs/:id/capture",
    respond((c, r) =>
      c.complete(r.params.id, { ...r.body, exitIp: peerIp(r) }),
    ),
  );
  agent.post(
    "/jobs/:id/failed",
    respond((c, r) => c.failed(r.params.id, r.body)),
  );
  for (const action of ["prepare", "permit", "result", "abort", "finish"]) {
    agent.post(
      "/jobs/:id/local/" + action,
      respond((_c, r) =>
        macProvider(r.captureDeviceId)[action](r.params.id, {
          ...r.body,
          exitIp: peerIp(r),
        }),
      ),
    );
  }
  return { admin, agent };
}
module.exports = { ...makeRouters(), makeRouters };
