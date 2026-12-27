"use strict";
// Runs inside the existing local-only Outlook authority. Synchronous pick and
// stamp are one event-loop operation, shared with the existing usage ledger.
function install(app, { readAccounts, readUsage, markUsage }) {
  const valid = (b) =>
    b && typeof b.jobId === "string" && /^[a-zA-Z0-9-]{16,64}$/.test(b.jobId);
  app.post("/api/nexon/pick", (req, res) => {
    if (!valid(req.body))
      return res.status(400).json({ ok: false, error: "invalid_job" });
    const { jobId } = req.body,
      rows = readAccounts(),
      usage = readUsage();
    const existing = rows.find(
      (a) => usage[a.email.toLowerCase()]?.nexon?.studioJobId === jobId,
    );
    if (existing)
      return res.json({
        ok: true,
        email: existing.email,
        usage: usage[existing.email.toLowerCase()].nexon,
      });
    const free = rows.find(
      (a) => Object.keys(usage[a.email.toLowerCase()] || {}).length === 0,
    );
    if (!free)
      return res.status(409).json({ ok: false, error: "no_unused_inbox" });
    const stamp = markUsage(
      free.email,
      "nexon",
      "reserved",
      "Nexon Studio signup",
      { exclusive: true, studioJobId: jobId },
    );
    res.json({ ok: true, email: free.email, usage: stamp });
  });
  app.post("/api/nexon/owner", (req, res) => {
    const b = req.body;
    if (!valid(b) || typeof b.email !== "string")
      return res.status(400).json({ ok: false, error: "invalid_job" });
    const row = readUsage()[b.email.toLowerCase()],
      stamp = row?.nexon;
    if (
      !stamp ||
      stamp.studioJobId !== b.jobId ||
      !stamp.exclusive ||
      Object.keys(row).length !== 1
    )
      return res
        .status(409)
        .json({ ok: false, error: "mail_ownership_changed" });
    res.json({ ok: true, status: stamp.status });
  });
  app.post("/api/nexon/finish", (req, res) => {
    const b = req.body;
    if (
      !valid(b) ||
      typeof b.email !== "string" ||
      !["ok", "fail"].includes(b.status)
    )
      return res.status(400).json({ ok: false, error: "invalid_job" });
    const row = readUsage()[b.email.toLowerCase()],
      stamp = row?.nexon;
    if (
      !stamp ||
      stamp.studioJobId !== b.jobId ||
      !stamp.exclusive ||
      Object.keys(row).length !== 1
    )
      return res
        .status(409)
        .json({ ok: false, error: "mail_ownership_changed" });
    // Never downgrade a successfully verified account from a late failure.
    if (stamp.status === "ok" && b.status !== "ok")
      return res.status(409).json({ ok: false, error: "already_verified" });
    markUsage(b.email, "nexon", b.status, "Nexon Studio " + b.status, {
      exclusive: true,
      studioJobId: b.jobId,
    });
    res.json({ ok: true, status: b.status });
  });
}
module.exports = install;
