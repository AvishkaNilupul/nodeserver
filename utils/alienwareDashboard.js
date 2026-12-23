const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const secretBox = require("./secretBox");

const SNAPSHOT_FIELDS = new Set([
  "account", "checkedAt", "lastSuccessAt", "startedAt", "nextAttemptAt", "phase", "phaseUpdatedAt",
  "status", "error", "loginId", "streakDay", "calendarDay", "calendarReward", "redeemableArp", "lifetimeArp",
  "timeOnSiteArp", "timeOnSiteCap", "twitchArp", "twitchMinutes", "twitchUnderCap", "twitchUpdatedAt",
  "dailyLoginArp", "dailyQuestArp", "earnedSinceTracking", "netBalanceChangeSinceTracking",
  "battlePass", "rewardActions", "bonusActions", "dailyQuests", "twitchPlayback", "timeOnSite", "opportunities", "steamAutomation",
]);
const NESTED_FIELDS = new Set([
  "status", "path", "tokens", "arpCredited", "claimed", "milestone", "title", "scion", "store", "opensAt",
  "fragments", "verifiedFreeFragments", "fragmentsSpent", "totalArpConverted", "purchases", "tokensSpent", "arp",
  "reconciled", "enrollment", "birthday", "fragmentsCredited", "totalArpCredited", "totalFreeFragments",
  "id", "complete", "rewardArp", "error", "channel", "creditedDuringRun", "cap", "elapsedSeconds", "polls",
]);
function fail(message, status = 400) { const error = new Error(message); error.status = status; throw error; }
function text(value, limit) { if (typeof value !== "string" || value.length > limit) fail("Invalid text field"); return value; }
const OPPORTUNITY_PATH = /^\/(?:quests\/\d+|steam\/quests\/[a-z0-9-]+|steam\/community-event\/[a-z0-9-]+|control-center\/battle-pass\/\d+|battle-store|member\/[\w-]+\/artifacts|ucf\/show\/\d+(?:\/[\w-]+)*)$/;
function cleanOpportunities(value) {
  if (!value || !["checked", "unavailable"].includes(value.status) || !Array.isArray(value.items) || value.items.length > 40) fail("Invalid opportunities");
  const result = { status: value.status, items: [] };
  if (value.checkedAt) {
    if (!Number.isFinite(+new Date(value.checkedAt))) fail("Invalid opportunity timestamp");
    result.checkedAt = new Date(value.checkedAt).toISOString();
  } else if (value.status === "checked") fail("Missing opportunity timestamp");
  const seen = new Set();
  for (const item of value.items) {
    if (!item || typeof item !== "object") fail("Invalid opportunity");
    const id = text(item.id, 160), path = text(item.path, 300);
    if (!/^[\w:-]+$/.test(id) || seen.has(id) || !OPPORTUNITY_PATH.test(path)) fail("Invalid opportunity identity or path");
    if (!["daily", "steam", "steam_event", "battle_pass", "token_store"].includes(item.kind)) fail("Invalid opportunity kind");
    if (!["complete", "ready", "needs_interaction", "requires_playtime", "in_progress", "check_eligibility", "automatic", "scheduled"].includes(item.status)) fail("Invalid opportunity status");
    if (item.rewardArp !== null && (!Number.isInteger(item.rewardArp) || item.rewardArp < 0 || item.rewardArp > 10000)) fail("Invalid opportunity reward");
    seen.add(id);
    result.items.push({ id, path, kind: item.kind, status: item.status, title: text(item.title, 200),
      note: text(item.note, 300), rewardArp: item.rewardArp });
  }
  return result;
}
const STEAM_STATES = new Set('found source_unavailable completed already_complete credit_unverified not_live waiting_library free_license_pending store_unavailable requires_ownership enrolling enrollment_unverified duration_unrecognized awaiting_credit waiting_community credit_delayed needs_review ready warming_up licensing queued connecting playing settling playtime_unverified'.split(' '));
function cleanSteam(value) {
  if (!value || !['checked','disabled','unavailable','linked_account_mismatch','paused'].includes(value.status) ||
      !Array.isArray(value.items) || value.items.length > 40) fail('Invalid Steam status');
  const result = {status:value.status,items:[]};
  if (value.steamID !== undefined) {
    if (!/^7656119\d{10}$/.test(value.steamID)) fail('Invalid Steam identity');
    result.steamID = value.steamID;
  }
  if (value.checkedAt) {
    if (!Number.isFinite(+new Date(value.checkedAt))) fail('Invalid Steam timestamp');
    result.checkedAt = new Date(value.checkedAt).toISOString();
  }
  if (value.phase !== undefined) {
    if (!['idle','queued','connecting','playing','settling','completed','failed'].includes(value.phase)) fail('Invalid Steam phase');
    result.phase = value.phase;
  }
  if (value.lastError) {
    if (!/^[a-z_]{1,80}$/.test(value.lastError)) fail('Invalid Steam error');
    result.lastError = value.lastError;
  }
  const number = (n, max) => {if (!Number.isInteger(n) || n < 0 || n > max) fail('Invalid Steam amount'); return n;};
  if (value.verifiedArp !== undefined) result.verifiedArp = number(value.verifiedArp, 10000000);
  if (value.playingApps !== undefined) {
    if (!Array.isArray(value.playingApps) || value.playingApps.length > 12) fail('Invalid Steam games');
    result.playingApps = value.playingApps.map(n=>number(n, 2147483647));
  }
  const seen = new Set();
  for (const item of value.items) {
    const path = text(item.path,300);
    if (!/^\/steam\/(quests|community-event)\/[a-z0-9-]+$/.test(path) || seen.has(path) || !STEAM_STATES.has(item.status)) fail('Invalid Steam task');
    seen.add(path);
    const row = {path,title:text(item.title,200),status:item.status};
    for (const field of ['rewardArp','verifiedArp','requiredMinutes','playedMinutes','appId']) {
      if (item[field] === null || item[field] === undefined) row[field] = null;
      else row[field] = number(item[field],field==='appId'?2147483647:10000000);
    }
    result.items.push(row);
  }
  return result;
}
const cleanSnapshotField = (key,value) => key === 'opportunities' ? cleanOpportunities(value) : key === 'steamAutomation' ? cleanSteam(value) : cleanNested(value);
function cleanNested(value, depth = 0) {
  if (depth > 5) fail("Status nesting too deep");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") return text(value, 300);
  if (Array.isArray(value)) {
    if (value.length > 100) fail("Too many status entries");
    return value.map(v => cleanNested(v, depth + 1));
  }
  if (!value || typeof value !== "object") fail("Invalid status field");
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    // Explicitly omit all fields outside this status schema, including secrets.
    if (NESTED_FIELDS.has(key)) result[key] = cleanNested(item, depth + 1);
  }
  return result;
}
function validatePayload(body, allowedAccounts, now = new Date()) {
  if (!body || typeof body !== "object" || Array.isArray(body)) fail("Invalid payload");
  const roots = new Set(["version", "account", "phoneReportedAt", "heartbeatOnly", "profile", "snapshot", "keys"]);
  if (Object.keys(body).some(k => !roots.has(k))) fail("Unexpected payload field");
  if (body.version !== 1 || !allowedAccounts.includes(body.account)) fail("Account is not allowed", 403);
  const stamp = new Date(body.phoneReportedAt);
  if (!Number.isFinite(+stamp) || Math.abs(+now - +stamp) > 10 * 60000) fail("Phone clock or timestamp is stale");
  const result = { account: body.account, phoneReportedAt: stamp, heartbeatOnly: body.heartbeatOnly === true };
  if (result.heartbeatOnly) {
    if (body.profile || body.snapshot || body.keys) fail("Heartbeat must not contain account data");
    return result;
  }
  const profile = body.profile || {};
  if (Object.keys(profile).some(k => !["email", "twitchLogin"].includes(k))) fail("Unexpected profile field");
  result.profile = {};
  if (profile.email) {
    result.profile.email = text(profile.email, 254);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result.profile.email)) fail("Invalid account email");
  }
  if (profile.twitchLogin) result.profile.twitchLogin = text(profile.twitchLogin, 50);
  if (!body.snapshot || typeof body.snapshot !== "object" || Array.isArray(body.snapshot)) fail("Missing phone status");
  result.snapshot = {};
  for (const [key, value] of Object.entries(body.snapshot)) {
    if (SNAPSHOT_FIELDS.has(key)) result.snapshot[key] = cleanSnapshotField(key,value);
  }
  if (result.snapshot.account !== result.account) fail("Snapshot account mismatch");
  if (!Array.isArray(body.keys) || body.keys.length > 500) fail("Invalid key inventory");
  const seen = new Set();
  result.keys = body.keys.map(k => {
    if (!k || typeof k !== "object" || Object.keys(k).some(f => !["giveawayId", "title", "code", "assignedAt"].includes(f))) fail("Invalid giveaway record");
    const id = String(k.giveawayId);
    if (!/^[1-9]\d{0,19}$/.test(id) || seen.has(id)) fail("Invalid or duplicate giveaway ID");
    seen.add(id);
    const assigned = k.assignedAt ? new Date(k.assignedAt) : null;
    return { giveawayId: id, title: text(k.title, 300), code: text(k.code, 4000),
      assignedAt: assigned && Number.isFinite(+assigned) ? assigned : null };
  });
  return result;
}
function publicAccount(row) {
  const snapshot = {};
  for (const [key, value] of Object.entries(row.snapshot || {})) if (SNAPSHOT_FIELDS.has(key)) snapshot[key] = cleanSnapshotField(key,value);
  return { account: row.account, email: secretBox.decrypt(row.emailEncrypted), twitchLogin: row.twitchLogin || "",
    phoneReportedAt: row.phoneReportedAt, lastHeartbeatAt: row.lastHeartbeatAt, snapshot,
    keys: (row.keys || []).map(k => ({ giveawayId: k.giveawayId, title: k.title, codeHint: k.codeHint,
      assignedAt: k.assignedAt, firstSavedAt: k.firstSavedAt, unusedConfirmedAt: k.unusedConfirmedAt,
      url: "https://www.alienwarearena.com/ucf/show/" + k.giveawayId, validity: "unverified" })) };
}
function mergeAccount(current, input, now = new Date()) {
  if (current?.phoneReportedAt && +new Date(current.phoneReportedAt) > +input.phoneReportedAt) fail("Newer phone snapshot already stored", 409);
  const keys = new Map((current?.keys || []).map(k => [k.giveawayId, { ...k }]));
  for (const incoming of input.keys) {
    const old = keys.get(incoming.giveawayId);
    const hash = crypto.createHash("sha256").update(incoming.code).digest("hex");
    // Treat assignment IDs as immutable. Never silently replace a code
    // behind an existing sale, or repurpose a reviewed campaign's title.
    if (old && (old.codeHash !== hash || old.title !== incoming.title ||
        +new Date(old.assignedAt || 0) !== +new Date(incoming.assignedAt || 0))) {
      fail("Stored giveaway assignment changed. Review before replacing it.", 409);
    }
    keys.set(incoming.giveawayId, { giveawayId: incoming.giveawayId, title: incoming.title,
      codeEncrypted: old?.codeHash === hash ? old.codeEncrypted : secretBox.encrypt(incoming.code),
      codeHash: hash, codeHint: incoming.code ? "••••••••" : "Empty",
      assignedAt: incoming.assignedAt, firstSavedAt: old?.firstSavedAt || now, unusedConfirmedAt: old?.unusedConfirmedAt });
  }
  return { account: input.account, source: "phone", snapshot: input.snapshot,
    emailEncrypted: input.profile.email ? secretBox.encrypt(input.profile.email) : current?.emailEncrypted || "",
    twitchLogin: input.profile.twitchLogin || current?.twitchLogin || "", keys: [...keys.values()],
    phoneReportedAt: input.phoneReportedAt, lastHeartbeatAt: now };
}
function readSyncConfig() {
  const location = process.env.ALIENWARE_SYNC_CONFIG || path.join(os.homedir(), ".local/share/redeemer/alienware-sync.json");
  try {
    const value = JSON.parse(fs.readFileSync(location, "utf8"));
    if (typeof value.secret !== "string" || value.secret.length < 40 || !Array.isArray(value.accounts)) return null;
    return value;
  } catch { return null; }
}
function matchesSecret(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(actual), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function sameOrigin(req) {
  const origin = req.get("origin");
  return origin === req.protocol + "://" + req.get("host");
}
module.exports = { validatePayload, publicAccount, mergeAccount, readSyncConfig, matchesSecret, sameOrigin };
