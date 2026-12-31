"use strict";

// The sentence that tells a buyer what state the drops are in. We sell two
// kinds of account and the steps differ:
//   unclaimed - farmed and left alone: connect first, then claim on Twitch.
//   claimed   - already claimed into the Twitch inventory (Drop Archive): there
//               is nothing left to claim, only the game account to link.
// Until 2026-12-30 both said "sitting unclaimed", so buyers of claimed stock
// looked for a claim button that is not there. No web address in here: G2G
// strips links from its texts.
const UNCLAIMED_LINE =
  "You receive a Twitch account with ALL of the above drops sitting " +
  "unclaimed in its inventory. Log in, press Connect, and claim " +
  "everything to YOUR OWN game account.";

const isRust = (game) => /^rust$/i.test(String(game || "").trim());

function claimedLine(game, { pack = false } = {}) {
  const rust = isRust(game);
  const head =
    (pack
      ? "Every account is a separate Twitch account"
      : "You receive a Twitch account") +
    " with ALL of the above drops already claimed and not yet linked to any " +
    (rust ? "Steam" : "game") + " account. ";
  if (rust) {
    return head + "Link " + (pack ? "each one" : "it") +
      " to YOUR OWN Steam account on the official Rust Twitch Drops website " +
      'and press "Check for Missing Drops". You need to own Rust on Steam.';
  }
  return head +
    (pack
      ? "Link each one to its own game account"
      : "Link it to YOUR OWN game account") +
    ' to receive them. No "Claim Now" step is needed.';
}

module.exports = { UNCLAIMED_LINE, claimedLine };
