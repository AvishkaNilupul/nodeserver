const { test } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { once } = require("node:events");
process.env.CRED_SECRET = "nexon-isolated-test-key";
test("signup activity events accept structured lifecycle records", () => {
  const Job = require("../models/NexonSignupJob");
  const j = new Job({
    password: "fixture",
    fullName: "Test Person",
    country: "US",
    dateOfBirth: "1996-04-17",
    acceptTerms: true,
  });
  j.events.push({
    at: new Date(),
    type: "mail_reserved",
    detail: "Exclusive cloud inbox",
  });
  j.events.push({
    at: new Date(),
    type: "paused",
    detail: "mailbox_unreadable",
  });
  j.events = j.events.slice(-100);
  assert.equal(j.validateSync(), undefined);
  assert.equal(j.events[0].type, "mail_reserved");
  assert.equal(j.events[1].detail, "mailbox_unreadable");
});
const service = require("../utils/nexonStudio");
const pool = require("../tools/outlook-cloud/nexonPool");
const { createRouter } = require("../routes/nexonRoutes");
async function harness(app, fn) {
  const s = app.listen(0, "127.0.0.1");
  await once(s, "listening");
  try {
    await fn("http://127.0.0.1:" + s.address().port);
  } finally {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
}
const post = (base, url, body) =>
  fetch(base + url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
test("cloud reservation is exclusive, atomic across simultaneous picks and idempotent by owner", async () => {
  const usage = {
      "used@outlook.com": { epic: { status: "ok", exclusive: true } },
    },
    accounts = ["used", "first", "second"].map((n) => ({
      email: n + "@outlook.com",
    }));
  const app = express();
  app.use(express.json());
  pool(app, {
    readAccounts: () => accounts,
    readUsage: () => structuredClone(usage),
    markUsage: (email, p, status, detail, extra) => {
      usage[email] ||= {};
      return (usage[email][p] = { status, detail, ...extra });
    },
  });
  await harness(app, async (base) => {
    const ids = ["000000000000000000000001", "000000000000000000000002"];
    const rs = await Promise.all(
      ids.map((jobId) =>
        post(base, "/api/nexon/pick", { jobId }).then((r) => r.json()),
      ),
    );
    assert.equal(new Set(rs.map((r) => r.email)).size, 2);
    assert.ok(rs.every((r) => r.usage.exclusive));
    assert.equal(usage["used@outlook.com"].epic.status, "ok");
    assert.equal(
      (await (await post(base, "/api/nexon/pick", { jobId: ids[0] })).json())
        .email,
      rs[0].email,
    );
    assert.equal(
      (
        await post(base, "/api/nexon/finish", {
          jobId: ids[1],
          email: rs[0].email,
          status: "ok",
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await post(base, "/api/nexon/finish", {
          jobId: ids[0],
          email: rs[0].email,
          status: "ok",
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await post(base, "/api/nexon/finish", {
          jobId: ids[0],
          email: rs[0].email,
          status: "fail",
        })
      ).status,
      409,
    );
    usage[rs[0].email].soop = { status: "reserved" };
    assert.equal(
      (
        await post(base, "/api/nexon/owner", {
          jobId: ids[0],
          email: rs[0].email,
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await post(base, "/api/nexon/pick", {
          jobId: "000000000000000000000003",
        })
      ).status,
      409,
    );
  });
});
test("fresh code accepts only the expected sender, subject, timestamp and code format", () => {
  const now = new Date(),
    message = {
      from: { emailAddress: { address: "noreply@nexon.com" } },
      subject: "Your Account Verification Code",
      receivedDateTime: now.toISOString(),
      body: "Here is your verification code : ABC123",
    };
  assert.equal(service.verificationCode([message], now).code, "ABC123");
  for (const changed of [
    {
      from: { emailAddress: { address: "noreply@nexon.com.attacker.invalid" } },
    },
    { subject: "Password reset" },
    { receivedDateTime: new Date(+now - 3600000).toISOString() },
    { body: "Here is your verification code : ABC12345" },
  ])
    assert.equal(
      service.verificationCode([{ ...message, ...changed }], now),
      null,
    );
  assert.equal(service.verificationCode([message], "invalid"), null);
});
test("profile approval and actual calendar dates are required; public output never includes nested secrets", () => {
  assert.throws(() => service.profile({}), /approval/);
  assert.throws(
    () => service.profile({ acceptTerms: true, dateOfBirth: "1996-02-31" }),
    /invalid_profile/,
  );
  assert.throws(
    () => service.profile({ acceptTerms: true, dateOfBirth: "2020-01-01" }),
    /invalid_profile/,
  );
  assert.equal(service.profile({ acceptTerms: true }).country, "US");
  const input = {
    _id: "a",
    email: "x@outlook.com",
    password: "secret",
    dateOfBirth: "1996-01-01",
    nested: { password: "secret" },
  };
  assert.ok(!JSON.stringify(service.publicAccount(input)).includes("secret"));
  assert.ok(!JSON.stringify(service.publicJob(input)).includes("secret"));
});
test("page, API and credential reveal require superadmin; mutations require same origin", async () => {
  let role = null,
    calls = 0;
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.session = role ? { admin: { role, tfa: true } } : {};
    next();
  });
  app.use(
    createRouter({
      state: async () => ({ accounts: [], jobs: [] }),
      credentials: async () => {
        calls++;
        return { password: "sensitive" };
      },
    }),
  );
  await harness(app, async (base) => {
    assert.equal((await fetch(base + "/api/nexon/state")).status, 401);
    assert.equal(
      (
        await fetch(base + "/nexon.html", {
          headers: { Accept: "application/json" },
        })
      ).status,
      401,
    );
    role = "admin";
    assert.equal((await fetch(base + "/api/nexon/state")).status, 403);
    role = "superadmin";
    assert.equal((await fetch(base + "/api/nexon/state")).status, 200);
    const url =
      base + "/api/nexon/accounts/000000000000000000000001/credentials";
    for (const origin of ["https://evil.invalid", null]) {
      const headers = { "Content-Type": "application/json" };
      if (origin) headers.Origin = origin;
      assert.equal(
        (await fetch(url, { method: "POST", headers, body: "{}" })).status,
        403,
      );
    }
    assert.equal(calls, 0);
    const r = await fetch(url, {
      method: "POST",
      headers: {
        Origin: "https://redeemhub.lets.game",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(calls, 1);
  });
});
test("a unique partial index prevents two active jobs and a fresh login cannot bypass verification", async () => {
  const Job = require("../models/NexonSignupJob");
  assert.ok(
    Job.schema
      .indexes()
      .some(
        ([keys, opts]) =>
          keys.active === 1 &&
          opts.unique &&
          opts.partialFilterExpression.active === true,
      ),
  );
  const originalFind = Job.findById,
    originalFetch = global.fetch;
  Job.findById = () => ({
    select: async () => ({
      active: true,
      email: "test@outlook.com",
      emailRequestedAt: new Date(),
      nexonTag: "",
      emailVerifiedAt: null,
      _id: "000000000000000000000001",
    }),
  });
  global.fetch = async () => ({ ok: true, json: async () => ({ ok: true }) });
  try {
    await assert.rejects(
      service.event("000000000000000000000001", {
        type: "fresh_login_verified",
        email: "test@outlook.com",
        nexonTag: "test#1234",
      }),
      /email_not_verified/,
    );
    await assert.rejects(
      service.event("000000000000000000000001", {
        type: "email_verified",
        email: "wrong@outlook.com",
        nexonTag: "test#1234",
      }),
      /identity_mismatch/,
    );
  } finally {
    Job.findById = originalFind;
    global.fetch = originalFetch;
  }
});
