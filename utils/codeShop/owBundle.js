"use strict";

// This marker belongs to the Overwatch guide, not to account listings for the game.
const HEAD = "Before redeeming";
const SAFETY = [
  "CHECK BEFORE BUYING",
  "Check the event date and rewards. Each event reward works once per Battle.net account. Earlier drops, codes or promotions may make you ineligible, including for boxes.",
  "Buy one bundle per eligible account. Extra copies of this bundle require separate accounts.",
  "Store policy: no exchanges or refunds for choosing the wrong bundle or already owning rewards once codes are revealed. Marketplace protections still apply.",
];
const HELP =
  "If a code fails, send the reward name and exact error in order chat. Hide the code and personal details.";
const REDEEM =
  "Check the Battle.net account you play on. Enter each code separately at battle.net/redeem, including dashes, and confirm.";
const INSTRUCTION = [SAFETY[1], SAFETY[2], REDEEM, HELP].join("\n");

function copy({ labels, display, facts, eventShort, useByText, one }) {
  const count = labels.length;
  const noun = one ? "code" : "bundle";
  const dates = [eventShort, useByText && "redeem by " + useByText].filter(Boolean).join(" / ");
  const unit = one ? "1 redeem code" : count + " redeem codes";
  const policy = SAFETY.map((line) => (one ? line.replaceAll("bundle", "code") : line));
  const description = [
    display + " - " + unit,
    ...facts,
    "",
    ...policy,
    "",
    "YOU RECEIVE " + count + (one ? " UNUSED REDEEM CODE" : " UNUSED REDEEM CODES - ONE OF EACH"),
    ...labels.map((label) => "- " + label),
    "",
    "HOW TO REDEEM",
    REDEEM,
    "Check your rewards in Overwatch 2. No login details or account sharing needed.",
    HELP,
  ];
  if (description.join("\n").length > 2000) {
    // Keep all item names, event, restriction and policy. The publish guard
    // rejects a bundle that still exceeds the marketplace limit.
    description.splice(-3, 3, "Use battle.net/redeem. For help send the error in order chat. Hide the code.");
  }
  return {
    description: description.join("\n"),
    deliveryTemplate: [
      display + " - " + unit + (dates ? " / " + dates : ""),
      HEAD +
        ", check your Battle.net account. Each event reward works once per account. Use a different eligible account for each copy of this " +
        noun +
        ".",
      "{password}",
      "",
      REDEEM,
      "Already claimed or ineligible? Check prior rewards. Invalid or used code? Check the full entry. " + HELP,
    ].join("\n"),
    coverTitle: display + " Code Bundle",
    coverServiceText: count + (one ? " Redeem Code" : " Redeem Codes"),
    coverBullets: [eventShort, "One " + noun + " per eligible account", "Instant delivery"].filter(Boolean),
  };
}

function isCodeOffer(offer) {
  return (
    /overwatch/i.test(offer?.title || "") &&
    String(offer.deliveryTemplate || "").includes("{password}") &&
    (String(offer.deliveryTemplate).includes(HEAD + ", check your Battle.net account.") ||
      /your Overwatch 2 code bundle/i.test(offer.deliveryTemplate))
  );
}

module.exports = { copy, INSTRUCTION, isCodeOffer };
