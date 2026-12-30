"use strict";

const { claimedLine } = require("./stockText");

// Applies to Eldorado Items only. A game name (including Overwatch) alone
// cannot distinguish a Twitch account from a set of redeem codes.
const LIMIT = 2000;
const HEADER = "BEFORE BUYING & REFUND POLICY";
const TERMS = {
  item: [
    "Check the order details and any account eligibility requirements before buying.",
    "For orders delivered as described, we don't offer refunds for pre-existing account restrictions or using the wrong account. Eldorado protections still apply.",
    "We recommend one uncut video from opening your order through delivery. For help, message us in Eldorado order chat with screenshots or video of the issue. Keep personal details private.",
  ],
  drops: [
    "Check that your game account can link a new Twitch account. Check for any one-time rewards you've already received.",
    "For orders delivered as described, we don't offer refunds for prior redemption, existing linking restrictions or cooldowns, or linking the wrong account. Eldorado protections still apply.",
    "We recommend one uncut video from opening your order through linking and redemption. For help, message us in Eldorado order chat with screenshots or video of the issue. Keep passwords private.",
  ],
  code: [
    "Check your game account's eligibility and previous rewards before buying.",
    "For codes delivered as described, we don't offer refunds for rewards already received, existing account restrictions or redemption on the wrong account. Eldorado protections still apply.",
    "We recommend one uncut video from opening your order through redemption. For help, message us in Eldorado order chat with screenshots or video of the error. Keep codes and passwords private.",
  ],
  overwatch: [
    "Check the event date and your Battle.net rewards. Each event reward works once per account, including boxes. Earlier drops, codes or promotions may make you ineligible.",
    "If the codes match the listing, we don't offer refunds or exchanges after reveal for buying the wrong offer, prior rewards or redeeming on the wrong Battle.net account. Marketplace protections still apply.",
    "We recommend one uncut video from opening your order through redemption. Send the reward name and exact error in Eldorado order chat with screenshots or video. Keep codes and passwords private.",
  ],
};
const SHORT = {
  item: "Check account eligibility. No refunds for existing account restrictions or using the wrong account if delivered as described.",
  drops: "Check Twitch linking and past rewards. No refunds for prior redemption, link restrictions, cooldowns or linking the wrong account if delivered as described.",
  code: "Check account eligibility. No refunds for prior rewards, account restrictions or redeeming on the wrong account if delivered as described.",
  overwatch: "Check the event and Battle.net eligibility. No refunds for prior rewards, a wrong purchase or redeeming on the wrong account if delivered as described.",
};

function offerKind(title = "", description = "", kind) {
  const text = title + "\n" + description;
  if (/automatic farming/i.test(title)) return null;
  if (kind === "item" || (!kind && /(?:dupe|duplicate) (?:loot )?boxes/i.test(title))) return "item";
  const code = kind === "code" || (!kind &&
    (/\b(?:unused redeem codes?|\d+ redeem codes?|code bundle \(\d+ redeem|automatic code delivery)\b/i.test(description) ||
     (!/\btwitch (?:login|account|inventory)\b/i.test(description) &&
       /\b(?:redeem codes?|\d+ codes? bundle|\d+ codes?\s*\|)\b/i.test(title))));
  if (code) return /\boverwatch\b/i.test(text) ? "overwatch" : "code";
  if (kind === "drops" || /\btwitch (?:drops?|account|login|inventory)\b/i.test(text)) return "drops";
  // Manually written custom items may omit the delivery method entirely.
  return "item";
}

// Replace only known house copy. Preserve game-specific warnings, reward
// names, quantities, delivery instructions and the trailing claim deadline.
function tidy(text, type) {
  const lines = text.split("\n").filter(line =>
    !/^💎 Please check the item list carefully before buying\.$/.test(line) &&
    !/^💬 Any issue or question — message me here(?: on Eldorado)? before opening a dispute\. I reply fast and always make it right\.$/.test(line) &&
    !/^- Any problem\? Message us in the order chat before leaving feedback and we will sort it out quickly\.$/.test(line));
  if (type === "overwatch" && lines.some(l => l.startsWith("Store policy: no exchanges or refunds for choosing the wrong "))) {
    return lines.filter(l =>
      l !== "CHECK BEFORE BUYING" &&
      !l.startsWith("Check the event date and rewards. Each event reward works once per Battle.net account.") &&
      !l.startsWith("Store policy: no exchanges or refunds for choosing the wrong ") &&
      !l.startsWith("If a code fails, send the reward name and exact error in order chat.")
    ).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function compact(text) {
  return text
    .replace(/^🚀 Seller's comment: instant auto-delivery, farmed by me, clean accounts\. Check my profile for more Twitch drop bundles\.$/m, "Instant auto-delivery.")
    .replace("You receive the Twitch login and password. Every drop above sits in the account's inventory, not connected to any game account yet: log in, press Connect, and claim everything to YOUR OWN game accounts.", "Twitch login and password included. Drops are unlinked. Log in, connect and claim on your own game accounts.")
    .replace("⚜️ Please redeem the drops within the first hour after delivery. The account is guaranteed at the moment of delivery.", "Redeem within 1 hour. Account guaranteed at delivery.")
    .replace("Sold once: the whole account is yours and is never sold to another buyer.", "Sold once, exclusively to you.")
    .replace(/\n{3,}/g, "\n\n");
}

function fullTerms(type) {
  return [HEADER, ...TERMS[type]].join("\n") + "\n\n";
}

function briefTerms(type) {
  return HEADER + "\n" + SHORT[type] + "\n" +
    "An uncut video from order to redemption helps. For issues, send screenshots or video in Eldorado order chat. Keep " +
    (type === "code" || type === "overwatch" ? "codes" : "passwords") + " private.\n\n";
}

function withPurchaseTerms({ title = "", description = "", kind } = {}) {
  const body = String(description || "").replace(/\r\n/g, "\n");
  // Only strip our own blocks. A custom heading in an owner's description
  // must never cause us to discard the paragraph below it.
  const previous = body.startsWith(HEADER + "\n")
    ? Object.keys(TERMS).find(key => body.startsWith(fullTerms(key)) || body.startsWith(briefTerms(key)))
    : null;
  if (previous && body.length <= LIMIT && !kind) return body;
  const contentBody = previous ? body.slice(body.indexOf("\n\n") + 2) : body;
  const type = offerKind(title, contentBody, kind || (previous === "overwatch" ? "code" : previous));
  if (!type) return body.slice(0, LIMIT);
  if (previous === type && body.length <= LIMIT) return body;
  const content = tidy(contentBody, type);
  const full = fullTerms(type);
  if (full.length + content.length <= LIMIT) return full + content;
  const small = compact(content);
  if (full.length + small.length <= LIMIT) return full + small;
  const brief = briefTerms(type);
  if (brief.length + small.length <= LIMIT) return brief + small;
  // A generated code bundle or a long single-game set can hit the cap
  // even with brief terms. Only collapse redundant lines from our templates.
  const lean = small
    .replace(/^(EVENTS?: [^\n]+?) - (?:the code is from this event|every code in this bundle is from this event|each code is from one of these events)\.$/gm, "$1")
    .replace(/^((?:REDEEM BY|VALID UNTIL) [^\n]+?) - the codes? stops? working after that date\.$/gm, "$1")
    .replace(" Two codes for the same reward will not both work on one account.", "")
    .replace(/^- Redeem on your OWN ([^\n]+) account - no account sharing, no login details needed$/gm, "- Redeem on your own $1 account.")
    .replace(/^- This is a bundle: 1 unit = all (\d+) codes$/gm, "- 1 unit = all $1 codes")
    .replace("- Instant automatic delivery in the order chat, 24/7", "- Instant delivery in order chat")
    .replace(/^- Already have (?:a bundle from [^\n]+|one of these rewards)\? [^\n]*a reward the account already has will not be added again\.$/gim, "")
    .replace(/^- Want (?:this reward|these rewards) on more than one account\? Buy one (?:code|bundle) per account\.$/gm, "")
    .replace("You receive a Twitch account with ALL of the above drops sitting unclaimed in its inventory. Log in, press Connect, and claim everything to YOUR OWN game account.", "One Twitch account with all listed drops unclaimed. Log in, connect your game account and claim them.")
    .replace(claimedLine(), "One Twitch account with all listed drops already claimed and unlinked. Link your own game account to receive them.")
    .replace("💡 Buying more than one? Each purchase delivers a different account — every bundle can be claimed once per game account.", "One bundle per game account. Each purchase delivers a different account.")
    .replace(/\n{3,}/g, "\n\n");
  if (brief.length + lean.length <= LIMIT) return brief + lean;
  // Reject before publishing rather than silently remove the final items
  // or a claim-by date. Never present a local validation as an uncertain POST.
  const err = new Error("Eldorado: shorten the description by " + (brief.length + lean.length - LIMIT) + " characters to fit the refund policy");
  err.code = "ELDORADO_DESCRIPTION_LENGTH";
  err.status = 400;
  throw err;
}

// Sold-out offers reject zero-quantity edits. Some paused offers also
// retain an unreachable discount tier. Retry only when the item can be
// edited as-is, never by changing stock, discounts or sale status.
function needsPurchaseTerms(offer) {
  return String(offer?.gameId) === "235" && offer.category === "CustomItem" &&
    ["Active", "Paused"].includes(offer.offerState) &&
    offer.quantity > 0 && offer.quantity >= (offer.minQuantity || 1) &&
    !(offer.volumeDiscounts || []).some(t => t.quantity > offer.quantity) &&
    !/automatic farming/i.test(offer.offerTitle) &&
    typeof offer.description === "string" && !offer.description.startsWith(HEADER);
}

module.exports = { withPurchaseTerms, offerKind, needsPurchaseTerms };
