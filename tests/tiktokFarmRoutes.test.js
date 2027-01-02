const assert = require("node:assert/strict");
const test = require("node:test");
const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Run = require("../models/TikTokFarmRun");
const Schedule = require("../models/TikTokFarmSchedule");
const { createRouter } = require("../routes/tiktokFarmRoutes");
const { parseCredential, validBirthdate } = require("../routes/tiktokFarmOnboarding");

test("birthdates must be exact calendar dates and remain optional", () => {
  const login = { username: "fixture", password: "fixture-password" };
  for (const value of [null, "", "2001-02-29", "2004-2-03", "1899-12-31", "2999-01-01", "2004-13-01"])
    assert.equal(validBirthdate(value), false);
  assert.equal(validBirthdate("2004-02-29"), true);
  assert.deepEqual(parseCredential(login), login);
  assert.equal(parseCredential({...login,birthdate:"2001-02-29"}),null);
  assert.deepEqual(parseCredential({...login,birthdate:"2004-02-29",mailboxPassword:"discard"}),{...login,birthdate:"2004-02-29"});
});

test("phone pauses retain a bounded lease and only pre-claim expiry permits retry", async (t) => {
  process.env.CRED_SECRET = "test-only credential encryption secret";
  const mongo = await MongoMemoryServer.create();
  t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
  await mongoose.connect(mongo.getUri());
  await Run.init();
  let clock = Date.now();
  const key = "fixture worker key for lease recovery tests";
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers["x-test-admin"]) req.session = { admin: { role: "superadmin", tfa: true } };
    next();
  });
  app.use(createRouter({ now: () => clock, workerKey: () => key }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  async function call(route, body, admin = false) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/tiktok-farm/${route}`, {
      method: body ? "POST" : "GET",
      headers: { "content-type": "application/json", ...(admin ? { "x-test-admin": "1" } : { authorization: "Bearer " + key }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status, ...await response.json() };
  }
  const account = "tiktok-05", event = { accounts: [account], campaign: "123", room: "456", task: "789" };
  assert.equal((await call("worker/poll", { account })).status, 200);
  assert.equal((await call("start", event, true)).results[0].queued, true);
  const job = (await call("worker/poll", { account })).job;
  const update = { id: job.id, lease: job.lease, phase: "watching", seconds: 45 };
  clock += 62_000; // The live phone missed the original 60-second window.
  assert.equal((await call("worker/update", update)).status, 200);
  clock += 181_000;
  await call("state", undefined, true);
  const expired = await Run.findById(job.id).lean();
  assert.equal(expired.state, "failed");
  assert.equal(expired.phase, "lease-expired");
  assert.equal(expired.claimAuthorized, false);
  assert.equal((await call("worker/update", { ...update, phase: "claiming" })).status, 409);
  assert.equal((await call("worker/update", { ...update, status: "completed", code: "fixture-stale-code" })).status, 409);
  await call("worker/poll", { account });
  assert.equal((await call("start", event, true)).results[0].queued, true);
  const retry = (await call("worker/poll", { account })).job;
  assert.notEqual(retry.lease, job.lease);
  assert.equal((await call("worker/update", { ...update, phase: "claiming" })).status, 409);
  assert.equal((await call("worker/update", { id: retry.id, lease: retry.lease, phase: "claiming", seconds: 300 })).status, 200);
  clock += 181_000;
  await call("state", undefined, true);
  assert.equal((await Run.findById(retry.id).lean()).state, "review");
  // Missing authorization evidence is ambiguous even if a legacy phase says watching.
  await Run.collection.insertOne({ account: "legacy", campaign: "123", room: "456", task: "789",
    active: true, state: "running", phase: "watching", leaseUntil: new Date(clock - 1) });
  await call("state", undefined, true);
  assert.equal((await Run.findOne({ account: "legacy" }).lean()).state, "review");
  await Run.create({ account: "stopped", campaign: "123", room: "456", task: "789", batch: "fixture",
    active: true, state: "running", phase: "watching", stopRequested: true, leaseUntil: new Date(clock - 1) });
  await call("state", undefined, true);
  assert.equal((await Run.findOne({ account: "stopped" }).lean()).state, "review");
});

test("isolates TikTok runs, encrypted codes, and event discovery across accounts", async (t) => {
  process.env.CRED_SECRET = "test-only credential encryption secret";
  const key = "a distinct test-only machine worker key";
  const setupKey = "a separate test-only setup worker key";
  let clock = Date.now();
  const mongo = await MongoMemoryServer.create();
  t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
  await mongoose.connect(mongo.getUri());
  await Run.init();

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.headers["x-test-superadmin"] === "1") req.session = { admin: { role: "superadmin", tfa: true } };
    next();
  });
  const routerOptions = { workerKey: () => key, setupKey: () => setupKey, now: () => clock };
  app.use("/restarted", createRouter(routerOptions));
  app.use(createRouter(routerOptions));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const auth = { admin: { "x-test-superadmin": "1" }, worker: { authorization: "Bearer " + key },
    setup: { authorization: "Bearer " + setupKey } };

  async function request(route, body, role, instance = "") {
    const response = await fetch(base + instance + "/api/tiktok-farm/" + route, {
      method: body === undefined ? "GET" : "POST",
      headers: { accept: "application/json", "content-type": "application/json", ...auth[role] },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, ...await response.json() };
  }

  assert.equal((await request("state")).status, 401);
  assert.equal((await request("worker/poll", { account: "tiktok-01" })).status, 401);
  assert.equal((await request("start", {}, "admin")).status, 400);
  const accounts = ["tiktok-01", "tiktok-02"];
  const loginPath = "accounts/tiktok-04/credentials";
  const login = { username: "sample-login@example.test", password: "test only password" };
  assert.equal((await request(loginPath, { credential: login }, "worker")).status, 401);
  assert.equal((await request(loginPath, { credential: login }, "admin")).status, 200);
  const record = await Schedule.findOne({ account: "tiktok-04" }).select("+credentials").lean();
  assert.match(record.credentials, /^enc:v1:/);
  const accountState = await request("state", undefined, "admin");
  assert(accountState.accounts.find((row) => row.account === "tiktok-04").credentialsSavedAt);
  assert(!JSON.stringify(accountState).includes(login.username));
  assert(!JSON.stringify(accountState).includes(login.password));
  assert.deepEqual(await request(loginPath, undefined, "admin"), { status: 200, ...login });
  const newSlot = "tiktok-05";
  const setupPath = "accounts/" + newSlot + "/setup";
  assert.equal((await request("accounts/tiktok-01/setup", { credential: login }, "admin")).status, 400);
  assert.equal((await request(setupPath, { credential: login }, "admin")).status, 202);
  assert.equal((await request(setupPath, { credential: login }, "admin")).status, 409);
  assert.equal((await request("worker/setup/poll", {}, "worker")).status, 401);
  assert.equal((await request("worker/setup/poll", {capacityAvailable:false,activeAccounts:["tiktok-06"]}, "setup")).job, null);
  assert.equal((await Schedule.findOne({account:newSlot}).lean()).setupState, "queued");
  assert.equal((await request("worker/setup/poll", {capacityAvailable:false,activeAccounts:["../invalid"]}, "setup")).status, 400);
  const localJob = (await request("worker/setup/poll", {capacityAvailable:false,activeAccounts:[newSlot]}, "setup")).job;
  assert.equal(localJob.account, newSlot);
  assert.deepEqual(localJob.credential, login);
  assert.equal((await request(setupPath + "/resume", {credential:{birthdate:"2004-02-29"}}, "admin")).status,409);
  const progress = (job, state, reason) => request("worker/setup/update", {
    account: job.account, lease: job.lease, serial: "emulator-5570", state, reason,
    ...(state === "ready" && { handle: "@fixture.user" }),
  }, "setup");
  assert.equal((await progress(localJob, "attention", "agreement-required")).status, 200);
  assert.equal((await progress(localJob, "ready")).status, 409);
  const setupState = await request("state", undefined, "admin");
  const onboarding = setupState.accounts.find(({ account }) => account === newSlot).setup;
  assert.equal(onboarding.state, "attention");
  assert.deepEqual(onboarding.log.map(({ state }) => state), ["queued", "booting", "attention"]);
  assert(!JSON.stringify(setupState).includes(localJob.lease));
  assert(!JSON.stringify(setupState).includes(login.password));
  assert.equal((await request(setupPath + "/resume", {credential:{birthdate:"2001-02-29"}}, "admin")).status,400);
  assert.equal((await request(setupPath + "/resume", {credential:{birthdate:"2004-02-29"}}, "worker")).status,401);
  assert.equal((await request(setupPath + "/resume", {credential:{birthdate:"2004-02-29"}}, "admin")).status, 202);
  const withDate = await Schedule.findOne({account:newSlot}).select('+credentials').lean();
  assert.match(withDate.credentials,/^enc:v1:/); assert(!withDate.credentials.includes('2004-02-29'));
  assert(!JSON.stringify(await request('state',undefined,'admin')).includes('2004-02-29'));
  const resumedSetup = (await request("worker/setup/poll", {}, "setup")).job;
  assert.deepEqual(resumedSetup.credential,{...login,birthdate:'2004-02-29'});
  assert.equal(resumedSetup.credentialVersion,localJob.credentialVersion);
  assert.notEqual(resumedSetup.lease, localJob.lease);
  assert.equal((await progress(resumedSetup, "registering")).status, 200);
  assert.equal((await progress(resumedSetup, "ready")).status, 409);
  const packet = { account: newSlot, seedRoom: "123", seedAnchor: "456",
    seed: { host: "webcast16-normal-no1a.tiktokv.eu", headers: [[":authority", "webcast16-normal-no1a.tiktokv.eu"],
      [":method", "POST"], [":path", "/webcast/room/enter/?aid=1233"], ["cookie", "fixture-cookie"], ["x-tt-token", "fixture-token"]],
      body: Buffer.from("room_id=123&anchor_id=456").toString("base64") },
    wire: [{ host: "webcast-frontier.tiktokv.eu", path: "/webcast/im/ws_proxy/?aid=1233", headers: [["cookie", "fixture-cookie"]],
      frames: [Buffer.from("fixture-im_enter_room").toString("base64")] }] };
  const sessionBody = { account: newSlot, lease: resumedSetup.lease, credentialVersion: resumedSetup.credentialVersion,
    handle: "@fixture.user", packet };
  assert.equal((await request("worker/setup/session", sessionBody, "worker")).status, 401);
  assert.equal((await request("worker/setup/session", {...sessionBody, credentialVersion: "wrong"}, "setup")).status, 409);
  assert.equal((await request("worker/setup/session", {...sessionBody, packet: {...packet, account: "tiktok-06"}}, "setup")).status, 400);
  assert.equal((await request("worker/setup/session", sessionBody, "setup")).status, 200);
  assert.equal((await request(setupPath+'/resume',{credential:{birthdate:'2004-02-29'}},'admin')).status,409);
  assert.equal((await request("worker/setup/session", sessionBody, "setup")).status, 200);
  const savedSession = await Schedule.findOne({account: newSlot}).select("+sessionPacket").lean();
  assert.match(savedSession.sessionPacket, /^enc:v1:/); assert.equal(savedSession.enabled, false);
  const cleanupRequest = {capacityAvailable:false,activeAccounts:[],cleanupCandidates:[{account:newSlot,credentialVersion:resumedSetup.credentialVersion}]};
  assert.deepEqual((await request("worker/setup/poll",cleanupRequest,"setup")).cleanup,[]);
  assert.equal((await request("worker/enrollment/poll", {}, "setup")).status, 401);
  let delivery = (await request("worker/enrollment/poll", {}, "worker")).job;
  assert.deepEqual(delivery.packet, packet);
  assert.equal((await request("worker/enrollment/poll", {}, "worker")).job, null);
  const delivered = (j, ok) => request("worker/enrollment/update", {account:j.account,lease:j.lease,digest:j.digest,ok}, "worker");
  assert.equal((await delivered({...delivery, digest: "0".repeat(64)}, true)).status, 409);
  assert.equal((await delivered(delivery, false)).status, 200);
  assert.equal((await Schedule.findOne({account: newSlot}).lean()).enabled, false);
  assert.equal((await request(setupPath + "/resume", {}, "admin")).state, "transferring");
  delivery = (await request("worker/enrollment/poll", {}, "worker")).job;
  clock += 6*60_000+1;
  assert.equal((await delivered(delivery, true)).status, 409);
  const retryDelivery = (await request("worker/enrollment/poll", {}, "worker")).job;
  assert.notEqual(retryDelivery.lease, delivery.lease);
  assert.equal(retryDelivery.digest, delivery.digest);
  assert.equal((await delivered(retryDelivery, true)).status, 200);
  assert.equal((await delivered(retryDelivery, true)).status, 200);
  assert.equal((await Schedule.findOne({account:newSlot}).select("+sessionPacket").lean()).sessionPacket, undefined);
  assert.deepEqual((await request("worker/setup/poll",cleanupRequest,"setup")).cleanup,[newSlot]);
  assert.deepEqual((await request("worker/setup/poll",{...cleanupRequest,cleanupCandidates:[{account:newSlot,credentialVersion:new Date(0).toISOString()}]},"setup")).cleanup,[]);
  const privateState = JSON.stringify(await request("state", undefined, "admin"));
  assert(!privateState.includes("fixture-cookie")); assert(!privateState.includes(retryDelivery.digest));
  assert(!privateState.includes(retryDelivery.lease));
  assert.equal((await request("accounts/tiktok-06/setup", {credential:login}, "admin")).status, 202);
  assert.equal((await request("accounts/tiktok-06/setup/resume",{credential:{birthdate:'2004-02-29'}},"admin")).status,202);
  const duplicate = (await request("worker/setup/poll", {}, "setup")).job;
  assert.equal((await request("worker/setup/session", {...sessionBody,account:duplicate.account,lease:duplicate.lease,
    credentialVersion:duplicate.credentialVersion,packet:{...packet,account:duplicate.account}}, "setup")).status, 409);
  const duplicateState = await Schedule.findOne({account:duplicate.account}).lean();
  assert.equal(duplicateState.setupState,"attention"); assert.equal(duplicateState.setupReason,"duplicate-account");
  assert.equal((await request("worker/setup/poll",{},"setup")).job,null);
  await Schedule.deleteOne({account:duplicate.account});
  const readyAccount = (await request("state", undefined, "admin")).accounts.find(({ account }) => account === newSlot);
  assert(readyAccount.automation.enabled);
  assert.equal(readyAccount.setup.state, "ready");
  assert.equal(readyAccount.setup.handle, "@fixture.user");
  const batch = { accounts, campaign: "123", room: "456", task: "789" };
  assert.equal((await request("start", batch, "admin")).status, 409);
  const poll = (account) => request("worker/poll", { account }, "worker");
  await Promise.all(accounts.map(poll));
  const starts = await Promise.all([request("start", batch, "admin"), request("start", batch, "admin")]);
  assert.equal(starts.flatMap((item) => item.results).filter((item) => item.queued).length, 2);
  const wrongId = await request("worker/poll", { account: accounts[0], jobId: "1".repeat(24) }, "worker");
  assert.equal(wrongId.job, null);
  const [first, second] = (await Promise.all(accounts.map(poll))).map(({ job }) => job);
  assert.notEqual(first.id, second.id);
  assert.notEqual(first.lease, second.lease);

  const update = (job, data) => request("worker/update", { id: job.id, lease: job.lease, seconds: 60, ...data }, "worker");
  assert.equal((await update({ ...first, lease: second.lease }, { phase: "claiming" })).status, 409);
  assert.equal((await update(first, { status: "completed", code: "TEST-CODE-123" })).status, 409);
  assert.equal((await update(first, { phase: "claiming" })).status, 200);
  assert.equal((await request("runs/" + first.id + "/stop", {}, "admin")).status, 409);
  assert.equal((await request("runs/" + second.id + "/stop", {}, "admin")).status, 200);
  assert.equal((await update(second, { phase: "watching" })).stop, true);
  assert.equal((await update(second, { phase: "claiming" })).status, 409);
  assert.equal((await update(second, { status: "cancelled" })).status, 200);
  assert.equal((await update(first, { status: "completed", code: "TEST-CODE-123" })).status, 200);
  assert.equal((await update(first, { status: "completed", code: "TEST-CODE-123" })).status, 200);

  const state = await request("state", undefined, "admin");
  assert.equal(state.codes.length, 1);
  assert.equal(JSON.stringify(state).includes("TEST-CODE-123"), false);
  assert.equal(JSON.stringify(state).includes(first.lease), false);
  assert.match((await Run.findById(first.id).select("+code").lean()).code, /^enc:v1:/);
  assert.equal((await request("codes/" + first.id)).status, 401);
  assert.equal((await request("codes/" + first.id, undefined, "admin")).code, "TEST-CODE-123");
  const retry = await request("start", batch, "admin");
  assert.deepEqual(retry.results.map(({ queued }) => queued), [false, true]);
  const renewed = (await poll("tiktok-02")).job;
  assert.equal((await update(renewed, { phase: "claiming" })).status, 200);
  clock += 181_000;
  assert.equal((await request("state", undefined, "admin")).runs.find((r) => r._id === renewed.id).state, "review");
  assert.equal((await update(renewed, { status: "completed", code: "TEST-CODE-456" })).status, 200);

  const scannerPoll = (account) => request("worker/poll", { account, scanCapable: true }, "worker");
  await Promise.all(accounts.map(scannerPoll));
  const scan = await request("scan", { accounts, auto: true }, "admin");
  assert.deepEqual(scan.results.map(({ scanning }) => scanning), [true, true]);
  const [firstScan, secondScan] = (await Promise.all(accounts.map(scannerPoll))).map((value) => value.scan);
  assert.notEqual(firstScan.id, secondScan.id);
  assert.equal(firstScan.room, batch.room);
  assert.equal((await scannerPoll(accounts[0])).scan, undefined);
  const event = (campaign, room, task, remaining) => ({ campaign, room, task, remaining,
    name: "Campaign " + campaign, anchor: "500", duration: 60 });
  const alreadyStored = event(batch.campaign, batch.room, batch.task, 0);
  const slower = event("124", "600", "200", 45);
  const faster = event("125", "700", "300", 20);
  const secondOnly = event("126", "800", "400", 10);
  const report = (account, id, events, extra) => request("worker/catalog", { account, id, events, ...extra }, "worker");
  assert.equal((await report(accounts[1], firstScan.id, [secondOnly])).status, 409);
  assert.equal((await report(accounts[0], firstScan.id, [{ ...faster, remaining: 61 }])).status, 400);
  const upcoming = [{ campaign: "130", name: "Upcoming only", game: "Rocket League", startsAt: clock + 600_000 }];
  const campaigns = [{ campaign: "129", name: "Ends soon", game: "Fixture game",
    endsAt: clock + 3600_000, status: "no-live-room", otherTasks: true, watchSeconds: [3600] },
  { campaign: "132", name: "Linked account only", game: "Fixture game",
    endsAt: clock + 3600_000, status: "link-required", otherTasks: true, watchSeconds: [180, 3600] }];
  const longWatch = { ...event("131", "810", "410", 3600), duration: 3600 };
  assert.equal((await report(accounts[0], firstScan.id, [], { upcoming: [{ ...upcoming[0], startsAt: -1 }] })).status, 400);
  assert.equal((await report(accounts[0], firstScan.id, [], {
    campaigns: [{ ...campaigns[0], status: "unknown" }],
  })).status, 400);
  assert.equal((await report(accounts[0], firstScan.id, [slower, faster, alreadyStored, longWatch], {
    upcoming, campaigns, partial: true, apiRoute: "phone",
  })).status, 200);
  assert.equal((await report(accounts[1], secondScan.id, [secondOnly, alreadyStored])).status, 200);
  assert.equal((await report(accounts[0], firstScan.id, [slower])).status, 409);
  const autoState = await request("state", undefined, "admin");
  const firstState = autoState.accounts.find(({ account }) => account === accounts[0]);
  assert.equal(firstState.catalog.result.event, faster.name);
  assert.equal(firstState.apiRoute, "phone");
  assert.deepEqual(firstState.upcoming, upcoming);
  assert.deepEqual(firstState.catalog.campaigns, campaigns);
  assert.equal(firstState.catalog.partial, true);
  assert(firstState.catalog.events.some(({ duration }) => duration === 3600));
  const jobs = (await Promise.all(accounts.map(scannerPoll))).map(({ job }) => job);
  assert.deepEqual(jobs.map(({ campaign, room, anchor }) => ({ campaign, room, anchor })),
    [faster, secondOnly].map(({ campaign, room, anchor }) => ({ campaign, room, anchor })));
  const busy = await request("scan", { accounts, auto: true }, "admin");
  assert.deepEqual(busy.results.map(({ reason }) => reason), ["Worker busy", "Worker busy"]);

  const scheduled = "tiktok-03";
  const toggle = (enabled, instance, role = "admin") =>
    request("automation", { accounts: [scheduled], enabled }, role, instance);
  const background = (route, body, role = "worker") => request(route, body, role, "/restarted");
  const tick = () => background("worker/poll", { account: scheduled, scanCapable: true });
  assert.equal((await toggle(true, "", "worker")).status, 401);
  assert.equal((await toggle(true, "")).results[0].reason, "Scanner unavailable");
  await scannerPoll(scheduled);
  assert.equal((await toggle(true, "")).results[0].enabled, true);
  const offline = (await background("state", undefined, "admin")).accounts.find(({ account }) => account === scheduled);
  assert.equal(offline.automation.enabled, true);
  assert.equal(offline.online, false);
  const backgroundScans = (await Promise.all([tick(), tick()])).map((result) => result.scan).filter(Boolean);
  assert.equal(backgroundScans.length, 1);
  assert.equal(backgroundScans[0].room, batch.room);
  const catalogReport = (scan, events) => background("worker/catalog", { account: scheduled, id: scan.id, events });
  const expiresSoon = { ...faster, endsAt: clock + 120_000 };
  const cannotFinish = { ...secondOnly, endsAt: clock + 5_000 };
  assert.equal((await catalogReport(backgroundScans[0], [slower, expiresSoon, cannotFinish])).status, 200);
  const backgroundJob = (await tick()).job;
  assert.equal(backgroundJob.task, faster.task);
  assert.equal(backgroundJob.automatic, true);
  assert.equal((await update(backgroundJob, { status: "failed", phase: "capture-timeout", seconds: 0 })).status, 200);
  const timedOut = await Run.findById(backgroundJob.id).lean();
  assert.equal(timedOut.phase, "capture-timeout");
  assert.equal(timedOut.active, false);
  assert.equal((await tick()).scan, undefined);
  clock += 10 * 60_000;
  const nextScan = (await tick()).scan;
  assert.equal((await catalogReport(nextScan, [faster, slower])).status, 200);
  const queued = await Run.findOne({ account: scheduled, state: "queued" }).lean();
  assert.equal(queued.task, slower.task);
  assert.equal((await background("runs/" + queued._id + "/stop", {}, "admin")).status, 200);
  clock += 10 * 60_000;
  const interrupted = (await tick()).scan;
  assert.equal((await toggle(false, "/restarted")).results[0].enabled, false);
  assert.equal((await catalogReport(interrupted, [faster, slower])).status, 409);
  clock += 10 * 60_000;
  assert.equal((await tick()).scan, undefined);

  assert.equal((await toggle(true, "/restarted")).results[0].enabled, true);
  const failScan = (scan) => background("worker/catalog", {
    account: scheduled, id: scan.id, events: [], error: "scan-failed",
  });
  assert.equal((await failScan((await tick()).scan)).status, 200);
  const retryAt = await Schedule.findOne({ account: scheduled }).select("nextScanAt").lean();
  assert.equal(+retryAt.nextScanAt, clock + 2 * 60_000);
  clock += 2 * 60_000;
  assert.equal((await failScan((await tick()).scan)).status, 200);
  const backoff = await Schedule.findOne({ account: scheduled }).select("nextScanAt").lean();
  assert.equal(+backoff.nextScanAt, clock + 10 * 60_000);
});

test("dashboard keeps paused accounts, saved feeds, complete inventory and deduplicated host health", async (t) => {
  process.env.CRED_SECRET = "test-only dashboard encryption secret";
  const { encrypt } = require("../utils/secretBox");
  const mongo = await MongoMemoryServer.create();
  t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
  await mongoose.connect(mongo.getUri());
  await Promise.all([Run.init(), Schedule.init()]);
  let clock = Date.now();
  const key = "dashboard fixture worker authentication key";
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.headers["x-admin"] === "1") req.session = { admin: { role: "superadmin", tfa: true } }; next(); });
  app.use(createRouter({ workerKey: () => key, now: () => clock }));
  app.use("/reboot", createRouter({ workerKey: () => key, now: () => clock }));
  const server = app.listen(0, "127.0.0.1"); await new Promise((r) => server.once("listening", r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = "http://127.0.0.1:" + server.address().port;
  async function call(path, body, prefix = "", admin = true) {
    const response = await fetch(base + prefix + "/api/tiktok-farm/" + path, { method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", ...(admin ? { "x-admin": "1" } : { authorization: "Bearer " + key }) },
      ...(body && { body: JSON.stringify(body) }) });
    return { status: response.status, ...await response.json() };
  }
  const runtime = { kind: "android-api", instance: "a".repeat(32), slots: 2, uptimeSeconds: 300,
    rssKiB: 40000, peakRssKiB: 42000, supervised: true, cookie: "must-not-be-stored" };
  for (const account of ["tiktok-01", "tiktok-02"]) {
    assert.equal((await call("worker/poll", { account, runtime, scanCapable: true, apiRoute: "phone" }, "", false)).status, 200);
  }
  assert.equal((await call("worker/poll", { account: "tiktok-01", runtime: { ...runtime, rssKiB: -1 } }, "", false)).status, 400);
  await Schedule.updateOne({ account: "tiktok-01" }, { $set: { enabled: false } });
  await call("scan", { accounts: ["tiktok-01"], auto: false });
  const scan = (await call("worker/poll", { account: "tiktok-01", scanCapable: true }, "", false)).scan;
  const campaign = { campaign: "123", name: "New game fixture", game: "New game", status: "no-live-room", otherTasks: false, watchSeconds: [60] };
  await call("worker/catalog", { account: "tiktok-01", id: scan.id, events: [], campaigns: [campaign], upcoming: [], apiRoute: "phone" }, "", false);
  const records = Array.from({ length: 205 }, (_, n) => ({ account: "tiktok-01", campaign: String(1000 + n), task: "1", room: "2", batch: "fixture", active: false,
    state: "completed", phase: "stored", eventName: n === 0 ? "Literal [reward]" : "Fixture reward", code: encrypt("fixture-" + n) }));
  await Run.insertMany(records);
  await Run.create({ account: "tiktok-02", campaign: "900", room: "901", task: "902", batch: "fixture", active: true, state: "queued", createdAt: new Date(clock - 86400_000 * 7) });
  const state = await call("state");
  assert.equal(state.accounts.length, 2);
  assert.equal(state.hosts.length, 1); assert.equal(state.hosts[0].rssKiB, 40000);
  assert.equal(state.hosts[0].accounts.length, 2); assert.equal(state.codeCount, 205);
  assert.equal(state.accounts[0].statistics.codes, 205);
  assert(state.runs.some((run) => run.account === "tiktok-02" && run.active));
  assert(!JSON.stringify(state).includes("must-not-be-stored"));
  assert(!JSON.stringify(state).includes("enc:v1:"));
  const stored = await Schedule.findOne({ account: "tiktok-01" }).lean();
  assert.equal(stored.runtime.cookie, undefined);
  const restarted = await call("state", undefined, "/reboot");
  const paused = restarted.accounts.find((a) => a.account === "tiktok-01");
  assert.equal(paused.online, false); assert.equal(paused.automation, undefined);
  assert.equal(paused.catalog.stale, true); assert.equal(paused.catalog.campaigns[0].name, campaign.name);
  assert(paused.lastSeen); assert.equal(paused.statistics.codes, 205);
  const first = await call("inventory?page=1"), last = await call("inventory?page=5");
  assert.equal(first.codes.length, 50); assert.equal(last.codes.length, 5); assert.equal(last.total, 205);
  assert.equal(new Set([...first.codes, ...last.codes].map((c) => c._id)).size, 55);
  assert(!JSON.stringify(first).includes("enc:v1:"));
  assert.equal((await call("inventory?q=%5Breward%5D")).total, 1);
  assert.equal((await call("inventory?account=tiktok-02")).total, 0);
  assert.equal((await call("inventory?page=-1")).status, 400);
  assert.equal((await call("inventory", undefined, "", false)).status, 401);
});

test("retiring a live slot preserves its codes and reserves its identity without accepting new work", async (t) => {
  process.env.CRED_SECRET = "test-only retired account encryption secret";
  const { encrypt } = require("../utils/secretBox");
  const mongo = await MongoMemoryServer.create();
  t.after(async () => { await mongoose.disconnect(); await mongo.stop(); });
  await mongoose.connect(mongo.getUri());
  await Promise.all([Run.init(), Schedule.init()]);
  const clock = Date.now(), key = "retired account fixture worker authentication key";
  const setupKey = "retired account fixture setup authentication key";
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.headers["x-admin"]) req.session = { admin: {role:"superadmin",tfa:true} }; next(); });
  app.use(createRouter({ workerKey: () => key, setupKey: () => setupKey, now: () => clock }));
  const server = app.listen(0,"127.0.0.1"); await new Promise(r => server.once("listening",r));
  t.after(() => new Promise(r => server.close(r)));
  async function call(path, body, role="admin") {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/tiktok-farm/${path}`, {
      method: body === undefined ? "GET" : "POST", headers: {"content-type":"application/json",
        ...(role === "admin" ? {"x-admin":"1"} : {authorization:"Bearer "+(role === "setup" ? setupKey : key)})},
      ...(body !== undefined && {body:JSON.stringify(body)}),
    });
    return {status:response.status,...await response.json()};
  }
  const account="tiktok-05", runtime={kind:"android-api",instance:"b".repeat(32),slots:1,
    uptimeSeconds:20,rssKiB:40000,peakRssKiB:42000,supervised:true};
  await call("worker/poll",{account,scanCapable:true,apiRoute:"mac",runtime},"worker");
  const heartbeat=(await Schedule.findOne({account}).lean()).lastHeartbeatAt;
  const stored=await Run.create({account,campaign:"123",room:"456",task:"789",batch:"history",
    active:false,state:"completed",phase:"stored",code:encrypt("retained-code")});
  const queued=await Run.create({account,campaign:"124",room:"456",task:"790",batch:"history",active:true,state:"queued"});
  const lease="a".repeat(36),digest="b".repeat(64);
  await Schedule.updateOne({account},{$set:{retiredAt:new Date(clock),enabled:false,setupTarget:"phone",
    setupState:"phone-check",sessionPacket:encrypt("retired-handoff-must-not-be-delivered"),sessionDigest:digest,
    deliveryLease:lease,deliveryLeaseUntil:new Date(clock+60_000)}});
  const before=await Run.findById(stored.id).select("+code +codeHash").lean();
  const poll=await call("worker/poll",{account,scanCapable:true,stockCapable:true,runtime},"worker");
  assert.deepEqual(poll,{status:200,job:null,retired:true});
  assert.equal(+(await Schedule.findOne({account}).lean()).lastHeartbeatAt,+heartbeat);
  assert.equal((await Run.findById(queued.id).lean()).state,"queued");
  const state=await call("state");
  assert.deepEqual(state.retiredAccounts,[account]); assert.deepEqual(state.accounts,[]); assert.deepEqual(state.hosts,[]);
  assert.equal(state.codeCount,1); assert.equal(state.totals.codes,1);
  assert(state.codes.some(row=>row.account===account)); assert(state.runs.some(row=>String(row._id)===stored.id));
  assert.equal((await call("inventory?account="+account)).total,1);
  assert.equal((await call("automation",{accounts:[account],enabled:true})).results[0].reason,"Account retired");
  assert.equal((await call("start",{accounts:[account],campaign:"125",room:"456",task:"791"})).results[0].reason,"Account retired");
  assert.equal((await call("scan",{accounts:[account]})).results[0].reason,"Account retired");
  const credential={username:"new.identity",password:"fixture-password"};
  assert.equal((await call("accounts/"+account+"/credentials",{credential})).status,409);
  assert.equal((await call("accounts/"+account+"/setup",{credential})).status,409);
  assert.equal((await call("accounts/"+account+"/setup/resume",{})).status,409);
  assert.equal((await call("worker/enrollment/poll",{},"worker")).job,null);
  assert.equal((await call("worker/enrollment/update",{account,lease,digest,ok:true},"worker")).status,409);
  await Schedule.updateOne({account},{$set:{setupState:"queued"}});
  assert.equal((await call("worker/setup/poll",{},"setup")).job,null);
  assert.equal((await Schedule.findOne({account}).lean()).enabled,false);
  assert.deepEqual(await Run.findById(stored.id).select("+code +codeHash").lean(),before);
  // A claim already authorized before retirement can still deliver its durable outbox.
  await Run.updateOne({_id:queued.id},{$set:{state:"running",phase:"claiming",claimAuthorized:true,
    lease,leaseUntil:new Date(clock+60_000)}});
  assert.equal((await call("worker/update",{id:queued.id,lease,status:"completed",seconds:60,
    code:"retired-late-outbox-code"},"worker")).status,200);
  assert.equal((await call("inventory?account="+account)).total,2);
});

test("setup polling excludes busy leases and only resumes existing devices when physical capacity is full", async (t) => {
  process.env.CRED_SECRET = "test-only parallel setup encryption secret";
  const {encrypt}=require("../utils/secretBox");
  const mongo=await MongoMemoryServer.create();
  t.after(async()=>{await mongoose.disconnect();await mongo.stop();});
  await mongoose.connect(mongo.getUri()); await Schedule.init();
  let clock=Date.now(); const setupKey="parallel setup fixture authentication key";
  const app=express();app.use(express.json());
  app.use((req,_res,next)=>{if(req.headers['x-admin'])req.session={admin:{role:'superadmin',tfa:true}};next();});
  app.use(createRouter({setupKey:()=>setupKey,now:()=>clock}));
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  t.after(()=>new Promise(r=>server.close(r)));
  async function request(path,body,admin=false){
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/tiktok-farm/${path}`,{
      method:'POST',headers:{'content-type':'application/json',...(admin?{'x-admin':'1'}:{authorization:'Bearer '+setupKey})},
      body:JSON.stringify(body)});
    return {status:response.status,...await response.json()};
  }
  const slots=['tiktok-15','tiktok-16','tiktok-17'];
  await Schedule.insertMany(slots.map((account,n)=>({account,enabled:false,setupTarget:'phone',setupState:'queued',
    credentials:encrypt(JSON.stringify({username:'fixture.'+n,password:'fixture-password'})),credentialsSavedAt:new Date(clock+n)})));
  const poll=body=>request('worker/setup/poll',body);
  const first=(await poll({})).job;assert.equal(first.account,'tiktok-15');
  clock+=6*60_000+1;
  const second=(await poll({capacityAvailable:false,activeAccounts:slots.slice(0,2),busyAccounts:['tiktok-15']})).job;
  assert.equal(second.account,'tiktok-16');
  assert.equal((await Schedule.findOne({account:'tiktok-15'}).select('+setupLease').lean()).setupLease,first.lease);
  assert.equal((await poll({capacityAvailable:false,activeAccounts:slots.slice(0,2),busyAccounts:slots.slice(0,2)})).job,null);
  for(const busyAccounts of [null,'tiktok-15',['../invalid'],['tiktok-15','tiktok-15'],Array(9).fill('tiktok-15')])
    assert.equal((await poll({busyAccounts})).status,400);
  await Schedule.updateOne({account:'tiktok-15'},{$set:{setupState:'attention'},$unset:{setupLease:1,setupLeaseUntil:1}});
  assert.equal((await request('accounts/tiktok-15/setup/resume',{},true)).status,202);
  const resumed=(await poll({capacityAvailable:false,activeAccounts:slots.slice(0,2),busyAccounts:['tiktok-16']})).job;
  assert.equal(resumed.account,'tiktok-15');assert.notEqual(resumed.lease,first.lease);
  assert.equal((await Schedule.findOne({account:'tiktok-17'}).lean()).setupState,'queued');
});
