"use strict";
const Account = require("../models/NexonAccount");
const Listing = require("../models/NexonListing");
const Session = require("../models/BuyerMailSession");
const studio = require("./nexonStudio");

// Use Studio's authoritative ledger. The older Epic/Steam proxy defaults to
// Epic for unrecognized kinds, so Nexon must never fall through to it.
async function readOwned(account, top = 30, mail = studio.mail) {
  const { email, signupJobId: jobId } = account;
  if (!jobId || !email) throw Error("mail_ownership_missing");
  const check = async () => {
    const stamp = await mail("/api/nexon/owner", { email, jobId });
    if (!stamp.ok || stamp.status !== "ok")
      throw Error("mail_ownership_changed");
  };
  await check();
  const result = await mail(
    "/api/accounts/" + encodeURIComponent(email) + "/read?top=" + top,
    {},
  );
  if (!result.ok || !Array.isArray(result.messages))
    throw Error("mailbox_unreadable");
  await check();
  return result.messages;
}

function visible(messages, soldAt, now = new Date()) {
  const start = +new Date(soldAt);
  if (!soldAt || !Number.isFinite(start)) return [];
  return messages
    .filter((m) => {
      const at = Date.parse(m?.receivedDateTime);
      return (
        m?.from?.emailAddress?.address?.toLowerCase() === "noreply@nexon.com" &&
        Number.isFinite(at) &&
        at >= start &&
        at <= +now
      );
    })
    .slice(0, 20)
    .map((m) => ({
      from: "noreply@nexon.com",
      subject: String(m.subject || "").slice(0, 250),
      receivedDateTime: m.receivedDateTime,
      body: String(
        (typeof m.body === "string" ? m.body : m.body?.content) ||
          m.bodyPreview ||
          "",
      ).slice(0, 16000),
    }));
}

async function read(session) {
  if (!session.isLive() || session.kind !== "nexon")
    throw Error("invalid_session");
  const account = await Account.findOne({
    _id: session.nexonAccountId,
    email: session.inboxAddress,
  })
    .select("email signupJobId")
    .lean();
  const unit = {
    accountId: session.nexonAccountId,
    sessionId: session._id,
    orderId: session.orderRef,
    orderState: {
      $in: ["Paid", "Delivered", "Received", "Completed", "Disputed"],
    },
    soldAt: session.soldAt,
  };
  if (!account || !(await Listing.exists({ units: { $elemMatch: unit } })))
    throw Error("delivery_mismatch");
  const messages = await readOwned(account);
  if (
    !session.isLive() ||
    !(await Session.exists({
      _id: session._id,
      revokedAt: null,
      stage: "sold",
      orderRef: session.orderRef,
      expiresAt: { $gt: new Date() },
    }))
  )
    throw Error("invalid_session");
  return { messages: visible(messages, session.soldAt) };
}
module.exports = { readOwned, visible, read };
