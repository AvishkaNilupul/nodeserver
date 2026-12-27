const express = require("express");
const path = require("node:path");
const { requireSuperadmin, enforce2fa } = require("../middleware/auth");
function createRouter(service = require("../utils/nexonStudio")) {
  const router = express.Router();
  router.get("/nexon.html", requireSuperadmin, enforce2fa, (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.sendFile(path.join(__dirname, "../views/nexon.html"));
  });
  router.use("/api/nexon", requireSuperadmin, enforce2fa, (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.method !== "GET") {
      const origin = req.get("origin");
      const expected =
        process.env.NEXON_PUBLIC_ORIGIN || "https://redeemhub.lets.game";
      if (origin !== expected || !req.is("application/json"))
        return res.status(403).json({ ok: false, error: "invalid_origin" });
    }
    next();
  });
  const handle = (fn) => async (req, res) => {
    try {
      res.json({ ok: true, ...(await fn(req)) });
    } catch (e) {
      const error = /^[a-z_]+$/.test(e.message)
        ? e.message
        : "nexon_operation_failed";
      res
        .status(
          error.includes("not_found")
            ? 404
            : error === "another_signup_is_active"
              ? 409
              : 400,
        )
        .json({ ok: false, error });
    }
  };
  router.get(
    "/api/nexon/state",
    handle(() => service.state()),
  );
  router.post(
    "/api/nexon/sales",
    handle(async (req) => {
      const sales = require("../utils/nexonSales");
      const result = await sales.action(req.body);
      if (result.accepted) sales.wake();
      return result;
    }),
  );
  router.post(
    "/api/nexon/signup",
    handle(async (req) => ({ job: await service.create(req.body) })),
  );
  router.post(
    "/api/nexon/signup/:id/bootstrap",
    handle((req) => service.bootstrap(req.params.id)),
  );
  router.post(
    "/api/nexon/signup/:id/event",
    handle(async (req) => ({
      job: await service.event(req.params.id, req.body),
    })),
  );
  router.post(
    "/api/nexon/signup/:id/code",
    handle(async (req) => ({
      verification: await service.code(req.params.id),
    })),
  );
  router.post(
    "/api/nexon/signup/:id/cancel",
    handle(async (req) => ({ job: await service.cancel(req.params.id) })),
  );
  router.post(
    "/api/nexon/accounts/:id/credentials",
    handle((req) => service.credentials(req.params.id)),
  );
  return router;
}
module.exports = createRouter();
module.exports.createRouter = createRouter;
