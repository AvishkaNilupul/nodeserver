// JavaScript, Nexon Studio, Node.js 20, MapleStory Global.
"use strict";
const crypto = require("node:crypto");
const Account = require("../models/NexonAccount");
const Job = require("../models/NexonSignupJob");
const { encrypt, decrypt } = require("./secretBox");
const MAIL_BASE = "http://127.0.0.1:3999";
const COUNTRIES = ["US", "GB", "CA", "AU", "DE", "FR"];
function profile(input = {}) {
  const country = String(input.country || "US");
  const dateOfBirth = String(input.dateOfBirth || "1996-04-17");
  const date = new Date(dateOfBirth + "T00:00:00Z");
  if (
    !COUNTRIES.includes(country) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth) ||
    !Number.isFinite(+date) ||
    date.toISOString().slice(0, 10) !== dateOfBirth ||
    dateOfBirth < "1906-01-01" ||
    date > new Date(Date.now() - 18 * 365.25 * 86400000)
  )
    throw Error("invalid_profile");
  if (input.acceptTerms !== true)
    throw Error("required_terms_approval_missing");
  const fullName = String(input.fullName || "Evan Mercer").trim();
  if (!/^[A-Za-z][A-Za-z .'-]{2,79}$/.test(fullName))
    throw Error("invalid_name");
  return { country, dateOfBirth, fullName, acceptTerms: true };
}
function publicAccount(a) {
  return {
    id: String(a._id),
    email: a.email,
    nexonTag: a.nexonTag,
    country: a.country,
    fullName: a.fullName,
    emailVerifiedAt: a.emailVerifiedAt,
    freshLoginVerifiedAt: a.freshLoginVerifiedAt,
    gameAccess: a.gameAccess,
    saleProfile: a.saleProfile || "maple-na",
    notes: a.notes,
    createdAt: a.createdAt,
  };
}
function publicJob(j) {
  return j
    ? {
        id: String(j._id),
        email: j.email,
        status: j.status,
        active: j.active,
        fullName: j.fullName,
        country: j.country,
        nexonTag: j.nexonTag,
        emailVerifiedAt: j.emailVerifiedAt,
        freshLoginVerifiedAt: j.freshLoginVerifiedAt,
        error: j.error,
        events: j.events,
        createdAt: j.createdAt,
      }
    : null;
}
function verificationCode(messages, since) {
  const cutoff = Date.parse(since);
  if (!Number.isFinite(cutoff)) return null;
  for (const m of [...(messages || [])].sort(
    (a, b) => Date.parse(b.receivedDateTime) - Date.parse(a.receivedDateTime),
  )) {
    const when = Date.parse(m.receivedDateTime);
    if (
      m.from?.emailAddress?.address?.toLowerCase() !== "noreply@nexon.com" ||
      m.subject !== "Your Account Verification Code" ||
      !Number.isFinite(when) ||
      when < cutoff - 10000 ||
      when > Date.now() + 60000 ||
      when < Date.now() - 29 * 60000
    )
      continue;
    const text = String(
      typeof m.body === "string"
        ? m.body
        : m.body?.content || m.bodyPreview || "",
    ).replace(/<[^>]+>/g, " ");
    const code = text.match(/verification code\s*:\s*([A-Z0-9]{6})\b/i)?.[1];
    if (code)
      return { code: code.toUpperCase(), receivedAt: m.receivedDateTime };
  }
  return null;
}
// The pool also uses HTTP 200 with ok:false for failed Outlook reads.
// Never propagate its free-text errors into Studio or the listing ledger.
function mailFailure(reason) {
  return Object.assign(Error("mail_service_unavailable"), {
    mailReason: reason,
  });
}
function responseFailure(path, status, data) {
  if (status === 409 || data?.error === "mail_ownership_changed")
    return "mail_ownership_changed";
  if (status === 401 || status === 403 || status === 404)
    return "mail_access_denied";
  if (status === 429) return "mail_busy";
  if (status === 408 || status === 504) return "mail_timeout";
  if (status >= 500) return "mail_service_down";
  if (
    status !== 200 ||
    data?.ok !== false ||
    !path.startsWith("/api/accounts/")
  )
    return "mail_invalid_response";
  const detail = String(data.error || "");
  if (
    /permission unavailable|invalid.grant|unauthori[sz]ed|access denied|unknown account|AADSTS/i.test(
      detail,
    )
  )
    return "mail_access_denied";
  if (/Outlook reader busy|throttl|too many requests/i.test(detail))
    return "mail_busy";
  if (/timeout|timed out/i.test(detail)) return "mail_timeout";
  if (/Outlook IMAP read failed/i.test(detail)) return "imap_read_failed";
  if (/ECONNRESET|EAI_AGAIN|socket hang up|fetch failed/i.test(detail))
    return "mail_network";
  return "mail_read_failed";
}
async function mail(path, body, signal) {
  const timeout = AbortSignal.timeout(35000);
  let r, data;
  try {
    r = await fetch(MAIL_BASE + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    data = await r.json();
  } catch {
    if (timeout.aborted || signal?.aborted) throw mailFailure("mail_timeout");
    if (r) throw mailFailure(responseFailure(path, r.status, null));
    throw mailFailure("mail_network");
  }
  if (!r.ok || data?.ok !== true)
    throw mailFailure(responseFailure(path, r.status, data));
  return data;
}
async function owned(j) {
  return mail("/api/nexon/owner", { email: j.email, jobId: String(j._id) });
}
async function getJob(id) {
  if (!/^[a-f\d]{24}$/.test(String(id))) throw Error("job_not_found");
  const j = await Job.findById(id).select("+password +dateOfBirth");
  if (!j) throw Error("job_not_found");
  return j;
}
function addEvent(j, type, detail = "") {
  j.events.push({ at: new Date(), type, detail });
  j.events = j.events.slice(-100);
}
async function state() {
  const [accounts, jobs, sales] = await Promise.all([
    Account.find().sort({ createdAt: -1 }).limit(1000).lean(),
    Job.find().sort({ createdAt: -1 }).limit(15).lean(),
    require("./nexonSales").overview(),
  ]);
  return {
    accounts: accounts.map(publicAccount),
    jobs: jobs.map(publicJob),
    active: publicJob(jobs.find((j) => j.active)),
    captchaMode: "manual",
    sales,
  };
}
async function create(input) {
  const p = profile(input);
  await Job.init();
  let j;
  try {
    j = await Job.create({
      ...p,
      password: encrypt("Nx!" + crypto.randomBytes(18).toString("base64url")),
      active: true,
    });
  } catch (e) {
    if (e.code === 11000) throw Error("another_signup_is_active");
    throw e;
  }
  try {
    const r = await mail("/api/nexon/pick", { jobId: String(j._id) });
    j.email = r.email;
    addEvent(j, "mail_reserved", "Exclusive cloud inbox");
    await j.save();
    await owned(j);
    const read = await mail(
      "/api/accounts/" + encodeURIComponent(j.email) + "/read?top=50",
      {},
    );
    if (!Array.isArray(read.messages)) throw Error("mailbox_unreadable");
    if (
      read.messages.some((m) =>
        /@(?:[a-z0-9-]+\.)*nexon\.(com|net)$/i.test(
          m.from?.emailAddress?.address || "",
        ),
      )
    )
      throw Error("mailbox_has_nexon_history");
    j.status = "ready";
    addEvent(j, "ready");
    await j.save();
    return publicJob(j);
  } catch (e) {
    j.status = "paused";
    j.error = /^[a-z_]+$/.test(e.message) ? e.message : "preparation_failed";
    addEvent(j, "paused", j.error);
    await j.save();
    throw Error(j.error);
  }
}
async function bootstrap(id) {
  const j = await getJob(id);
  if (!j.active || !j.email || j.status === "preparing")
    throw Error("job_not_ready");
  await owned(j);
  // An unreadable preflight may be retried on this same reservation.
  if (j.error) {
    if (
      j.error !== "mail_service_unavailable" &&
      j.error !== "mailbox_unreadable"
    )
      throw Error(j.error);
    await mail(
      "/api/accounts/" + encodeURIComponent(j.email) + "/read?top=1",
      {},
    );
    j.error = "";
  }
  const password = decrypt(j.password);
  if (!password) throw Error("credential_unavailable");
  j.status = j.emailVerifiedAt ? "login_testing" : "running";
  addEvent(j, "browser_started");
  await j.save();
  return {
    id: String(j._id),
    email: j.email,
    password,
    country: j.country,
    dateOfBirth: j.dateOfBirth,
    fullName: j.fullName,
    acceptTerms: j.acceptTerms,
    nexonTag: j.nexonTag,
    emailVerified: !!j.emailVerifiedAt,
    recover: !!j.emailRequestedAt,
  };
}
async function event(id, input) {
  const j = await getJob(id),
    type = String(input.type || "");
  if (!j.active) {
    if (type === "fresh_login_verified" && j.status === "complete")
      return publicJob(j);
    throw Error("job_inactive");
  }
  const allowed = [
    "challenge",
    "paused",
    "country_submitted",
    "form_filled",
    "email_submitting",
    "email_pending",
    "email_verified",
    "login_testing",
    "fresh_login_verified",
  ];
  if (!allowed.includes(type)) throw Error("invalid_event");
  if (["email_verified", "fresh_login_verified"].includes(type)) {
    if (
      input.email !== j.email ||
      typeof input.nexonTag !== "string" ||
      !/^.{1,60}#\d{4,8}$/.test(input.nexonTag)
    )
      throw Error("identity_mismatch");
    if (j.nexonTag && j.nexonTag !== input.nexonTag)
      throw Error("identity_mismatch");
    if (!j.emailRequestedAt) throw Error("verification_not_requested");
    await owned(j);
    j.nexonTag = input.nexonTag;
    if (type === "email_verified") j.emailVerifiedAt ||= new Date();
    if (type === "fresh_login_verified") {
      if (!j.emailVerifiedAt) throw Error("email_not_verified");
      j.freshLoginVerifiedAt = new Date();
      await mail("/api/nexon/finish", {
        email: j.email,
        jobId: String(j._id),
        status: "ok",
      });
    }
    await Account.findOneAndUpdate(
      { email: j.email },
      {
        $set: {
          nexonTag: j.nexonTag,
          emailVerifiedAt: j.emailVerifiedAt,
          freshLoginVerifiedAt: j.freshLoginVerifiedAt,
        },
        $setOnInsert: {
          password: j.password,
          dateOfBirth: j.dateOfBirth,
          fullName: j.fullName,
          country: j.country,
          signupJobId: String(j._id),
          gameAccess: "untested",
        },
      },
      { upsert: true, returnDocument: "after", runValidators: true },
    );
  }
  if (type === "email_submitting") j.emailRequestedAt ||= new Date();
  j.status =
    type === "fresh_login_verified"
      ? "complete"
      : type === "country_submitted" || type === "form_filled"
        ? "running"
        : type === "email_submitting"
          ? "email_pending"
          : type;
  j.error = "";
  if (type === "fresh_login_verified") j.active = false;
  addEvent(j, type);
  await j.save();
  return publicJob(j);
}
async function code(id) {
  const j = await getJob(id);
  if (!j.active || !j.emailRequestedAt)
    throw Error("verification_not_requested");
  await owned(j);
  const r = await mail(
    "/api/accounts/" + encodeURIComponent(j.email) + "/read?top=30",
    {},
  );
  return verificationCode(r.messages, j.emailRequestedAt);
}
async function cancel(id) {
  const j = await getJob(id);
  if (!j.active) throw Error("job_inactive");
  if (j.status === "preparing") throw Error("preparation_in_progress");
  j.active = false;
  j.status = "cancelled";
  addEvent(j, "cancelled", "Mailbox retained; remote registration may exist");
  await j.save();
  return publicJob(j);
}
async function credentials(id) {
  if (!/^[a-f\d]{24}$/.test(String(id))) throw Error("account_not_found");
  if (
    await require("../models/NexonListing").exists({
      $or: [{ "units.accountId": id }, { queue: id }],
    })
  )
    throw Error("account_reserved_for_delivery");
  const a = await Account.findById(id).select("+password");
  if (!a) throw Error("account_not_found");
  const password = decrypt(a.password);
  if (!password) throw Error("credential_unavailable");
  return {
    email: a.email,
    password: a.password ? password : "",
    nexonTag: a.nexonTag,
  };
}
module.exports = {
  mail,
  profile,
  publicAccount,
  publicJob,
  verificationCode,
  state,
  create,
  bootstrap,
  event,
  code,
  cancel,
  credentials,
};
