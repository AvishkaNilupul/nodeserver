"use strict";

// G2G chat rejects domains even in instructional prose. Other markets keep
// their existing copy. Never rewrite a credential to make it pass moderation.
const ADDRESS =
  /(?:\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+|\bwww\.[^\s<>"']+|\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}\b(?:[/:][^\s<>"']*)?|\b(?:\d{1,3}\.){3}\d{1,3}\b)/gi;
function hasWebAddress(text) {
  return new RegExp(ADDRESS.source, "i").test(String(text || ""));
}
function assertNoWebAddress(text) {
  if (hasWebAddress(text))
    throw new Error(
      "G2G chat text contains a web address; operator review required",
    );
  return String(text || "");
}
function prose(text) {
  return String(text || "")
    .replace(
      /(?:View your items at|Open) https?:\/\/(?:www\.)?twitch\.tv\/drops\/inventory\b/gi,
      "On Twitch open Drops & Rewards > Inventory",
    )
    .replace(
      /open https?:\/\/(?:www\.)?twitch\.tv\/drops\/campaigns\b/gi,
      "on Twitch open Drops & Rewards > All Campaigns",
    )
    .replace(
      /https?:\/\/(?:www\.)?twitch\.tv\/drops\/inventory\b/gi,
      "on Twitch open Drops & Rewards > Inventory",
    )
    .replace(
      /https?:\/\/(?:www\.)?twitch\.tv\/drops\/campaigns\b/gi,
      "on Twitch open Drops & Rewards > All Campaigns",
    )
    .replace(ADDRESS, "[web address omitted]");
}
function isDomainFilterRefusal(error) {
  return error?.__g2gDomainFilterRefused === true;
}
function markDomainFilterRefusal(error) {
  if (
    /^Message is blocked by domain filter\.?$/i.test(
      String(error?.message || "").trim(),
    )
  )
    error.__g2gDomainFilterRefused = true;
  return error;
}
module.exports = {
  hasWebAddress,
  assertNoWebAddress,
  prose,
  isDomainFilterRefusal,
  markDomainFilterRefusal,
};
