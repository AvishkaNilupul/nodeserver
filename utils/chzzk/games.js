"use strict";
// Which CHZZK events the farm takes.
//
// Until 2026-12-25 it took every event with codes: 1,846 codes in two months,
// 10 bundles sold, 1,205 expired unsold. Only five games ever sold, so only
// those are farmed (owner, 2026-12-25). Any other event can still be taken by
// adding its number in the panel ("Add campaign #").
const { OVERWATCH, CALL_OF_DUTY, signOf } = require("../soop/gameIdentity");

const NAMED = [[OVERWATCH, "Overwatch"], [CALL_OF_DUTY, "Call of Duty"]];
const SELLERS = new Set(["fifa_online4", "league_of_legends", "honkai_impact_star_rail"]);

// "Overwatch" | "Call of Duty" | null. The names SOOP drops are known by; the
// category id is the dependable one here ("Call_of_Duty_Modern_Warfare4").
function gameOf(camp) {
  const c = {
    title: camp.title,
    cateName: `${camp.categoryId || ""} ${camp.categoryValue || ""}`.replace(/_/g, " "),
    items: (camp.rewards || []).map((r) => ({ name: r && r.title })),
  };
  const hit = NAMED.find(([no]) => signOf(c, no));
  return hit ? hit[1] : null;
}

function isWanted(camp) {
  if (!camp) return false;
  return camp.source === "manual" || SELLERS.has(String(camp.categoryId || "").toLowerCase()) || gameOf(camp) !== null;
}

module.exports = { gameOf, isWanted };
