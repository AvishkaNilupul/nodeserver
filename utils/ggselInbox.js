// GGSel buyer chats for the complaint sweep — READ ONLY (2026-12-13).
//
// Why this exists: GGSel refunds a buyer ITSELF when the order chat goes
// unanswered. Its Support writes to us once a buyer has waited ~12 h, gives us
// 3 h, then refunds: three orders (2026-09-22, 2026-09-23 and 2026-12-10) were
// refunded that way. Until now scripts/complaint-
// sweep.js listed GGSel as "no message API wired", and the owner only saw the
// seller office inbox by opening it.
//
// API: seller API v2 chats, https://seller.ggsel.com/docs/en/v2/chats
//  - GET /chats         buyer chats. Without filter[last_message_at_from] it
//                       returns the latest `limit` chats (oldest first). Every
//                       chat carries last_message.author (seller | buyer |
//                       support | notifications), so a chat waiting on us is
//                       found from the list alone, with no per-chat read.
//  - GET /chats/system  the "Support" and "Notifications" chats.
// Two GETs per sweep. GGSel's chat limits are 2000 requests a minute, far from
// the offer-API reads that once got this server cut off for ~10 h.
//
// Rules, all deliberate:
//  - It never sends and never marks a chat read (POST /chats/{id}/read is never
//    called). Reading history does not change read state on GGSel's side.
//  - It needs the key permission "View chats" (chats_general). The key the site
//    uses for offers ("site") did NOT have it on 2026-12-13, and GGSel does not
//    let an existing key's permissions be edited. So a separate read-only key can
//    be given in GGSEL_CHAT_API_KEY; without it the stored GGSel apiKey is tried.
//    A refusal is reported as a gap that says what to do, never retried.
//  - Do not use the deprecated v1 chat list (/api/debates/v2/chats): it returns
//    UNREAD chats only, and a chat the owner had opened but not answered was
//    missed that way on 2026-11-18.
//  - Buyer e-mails are masked and passwords are scrubbed before anything leaves
//    this module: sweep output lands in support-sweeps/ (latest.json, corpus.jsonl).
const GG_API = "https://seller.ggsel.com/api_sellers/v2";

const DEFAULT_LIMIT = 50;
const FALLBACK_LIMIT = 20; // if GGSel refuses 50 with a 422
const REPLY_WINDOW_H = 12; // GGSel Support steps in after this
const LATE_ALERT_H = 8; // second alert, while there is still time to answer
const URGENT_MAX_H = 72; // older buyer-last chats are not "reply now" any more
const WARN_MAX_H = 14 * 24;
const SUPPORT_MAX_H = 7 * 24;
const TEXT_CHARS = 1000;

const PERMISSION_HINT =
  'the key needs GGSel\'s "View chats" permission — create a key with it in the seller office ' +
  "(API Settings) and set GGSEL_CHAT_API_KEY on the server";

// --- small helpers ------------------------------------------------------------

const hoursBetween = (at, now) =>
  at ? Math.round(((now - new Date(at).getTime()) / 3600e3) * 10) / 10 : null;

// "samplebuyer@example.com" -> "sa***@example.com". Keeps enough to tell two buyers
// apart in a report without storing a full address.
function maskEmail(email) {
  const s = String(email || "").trim();
  const at = s.indexOf("@");
  if (at < 1) return s ? "***" : "";
  return s.slice(0, Math.min(2, at)) + "***" + s.slice(at);
}

// Password scrubbing is shared with the G2G reader; a buyer sometimes pastes
// the login it received back into the chat.
function maskSecrets(text) {
  return require("./g2gInbox").maskSecrets(text);
}

// GGSel v2 list responses are { data: [...], pagination: {...} }; accept a bare
// array too so a shape change does not read as "no chats".
function listOf(body) {
  if (Array.isArray(body)) return body;
  if (body && Array.isArray(body.data)) return body.data;
  if (body && body.data && Array.isArray(body.data.items)) return body.data.items;
  if (body && Array.isArray(body.items)) return body.items;
  return null;
}

function chatApiKey(deps = {}) {
  const env = deps.env || process.env;
  if (env.GGSEL_CHAT_API_KEY) return { key: String(env.GGSEL_CHAT_API_KEY).trim(), source: "GGSEL_CHAT_API_KEY" };
  const loadSettings = deps.loadSettings || require("./settings").loadSettings;
  const decrypt = deps.decrypt || require("./secretBox").decrypt;
  const st = ((loadSettings() || {}).marketplaces || {}).ggsel || {};
  const key = st.apiKey ? String(decrypt(st.apiKey) || "").trim() : "";
  return { key, source: key ? "stored apiKey" : "" };
}

// Why a GET failed, as a sweep source status.
function failure(e, what) {
  const st = e && e.response && e.response.status;
  if (st === 401 || st === 403) return { status: "gap", detail: what + ": GGSel refused the key (HTTP " + st + ") — " + PERMISSION_HINT };
  if (st === 429) return { status: "error", detail: what + ": rate limited by GGSel (HTTP 429)" };
  if (st) return { status: "error", detail: what + ": HTTP " + st };
  return { status: "error", detail: what + ": " + ((e && e.message) || "no answer") };
}

// --- reading ------------------------------------------------------------------

// Returns { status, detail, chats, system, unreadChats, keySource }.
// status: ok | skipped | gap | error. `system` is [] when only that read failed
// (its failure is in systemError) so buyer chats are still reported.
async function readGgselInbox({ limit = DEFAULT_LIMIT, deps = {} } = {}) {
  const http = deps.http || require("axios");
  const { key, source } = chatApiKey(deps);
  if (!key) return { status: "skipped", detail: "no GGSel API key", chats: [], system: [] };
  const opts = (params) => ({ headers: { Authorization: key }, params, timeout: 20000 });

  let res;
  try {
    res = await http.get(GG_API + "/chats", opts({ limit }));
  } catch (e) {
    const st = e && e.response && e.response.status;
    if (st !== 422 || limit <= FALLBACK_LIMIT) return { ...failure(e, "chat list"), chats: [], system: [], keySource: source };
    try {
      res = await http.get(GG_API + "/chats", opts({ limit: FALLBACK_LIMIT }));
    } catch (e2) {
      return { ...failure(e2, "chat list"), chats: [], system: [], keySource: source };
    }
  }
  const chats = listOf(res && res.data);
  if (!chats) return { status: "error", detail: "chat list: unexpected response shape", chats: [], system: [], keySource: source };
  const pagination = (res.data && res.data.pagination) || {};

  let system = [];
  let systemError = "";
  try {
    const s = await http.get(GG_API + "/chats/system", opts({}));
    system = listOf(s && s.data) || [];
  } catch (e) {
    systemError = failure(e, "system chats").detail;
  }

  return {
    status: "ok",
    detail: chats.length + " chats read" + (systemError ? " (" + systemError + ")" : ""),
    chats,
    system,
    systemError,
    unreadChats: Number.isFinite(pagination.unread_chats_count) ? pagination.unread_chats_count : null,
    keySource: source,
  };
}

// --- classifying ----------------------------------------------------------------

// One sweep item for a buyer chat whose LAST word is the buyer's, else null.
// Severity is by age, against GGSel's reply clock: anything up to 3 days is
// "urgent" (before 12 h we can still beat the escalation; after it the order
// can be refunded at any moment), up to 2 weeks "warn", older "info".
function chatItem(chat, { now = Date.now() } = {}) {
  const last = chat && chat.last_message;
  if (!last || last.author !== "buyer") return null;
  const at = last.created_at || chat.last_message_at || null;
  const age = hoursBetween(at, now);
  const ageKnown = Number.isFinite(age);
  const severity = !ageKnown || age <= URGENT_MAX_H ? "urgent" : age <= WARN_MAX_H ? "warn" : "info";
  const pastWindow = ageKnown && age >= REPLY_WINDOW_H;
  const offer = chat.offer || {};
  const title = String(offer.title || "").slice(0, 70);
  const text = maskSecrets(String(last.text || "")).slice(0, TEXT_CHARS) + (last.has_image ? (last.text ? " " : "") + "[Image]" : "");
  const clock = !ageKnown
    ? ""
    : pastWindow
      ? "past GGSel's " + REPLY_WINDOW_H + " h reply window — refund risk"
      : "reply within " + Math.max(0, Math.round((REPLY_WINDOW_H - age) * 10) / 10) + " h, before GGSel steps in";

  return {
    // The last message id is part of the key, so a buyer writing again is new.
    key: "ggsel:chat:" + chat.id + ":" + last.id,
    severity,
    platform: "ggsel",
    kind: "buyer-message",
    at,
    subject:
      "buyer waiting — order " + (chat.order_id || "?") +
      (title ? " — " + title : "") +
      " (" + (ageKnown ? age + "h" : "age ?") + ")",
    body: text,
    meta: {
      chatId: chat.id,
      orderId: chat.order_id || null,
      offerId: offer.id || null,
      offerTitle: offer.title || "",
      buyer: maskEmail(chat.buyer && chat.buyer.email),
      unreadCount: chat.unread_count || 0,
      lastMessageId: last.id,
      ageHours: age,
      pastReplyWindow: pastWindow,
      clock,
    },
  };
}

const REFUND_NOTICE = /forced to issue a refund|вынуждены оформить возврат/i;
const ORDER_NO = /\b(\d{8,9})\b/;

// The "Support" chat: an administration request (3 h to answer) or the notice
// that GGSel refunded an order itself. "Notifications" are platform news, not
// complaints, and are left out.
function systemItem(sys, { now = Date.now() } = {}) {
  if (!sys || sys.kind !== "support") return null;
  const last = sys.last_message;
  if (!last || last.author !== "support") return null;
  const at = last.created_at || sys.last_message_at || null;
  const age = hoursBetween(at, now);
  if (Number.isFinite(age) && age > SUPPORT_MAX_H) return null;
  const text = String(last.text || "").slice(0, TEXT_CHARS);
  const order = (text.match(ORDER_NO) || [])[1] || null;
  const refunded = REFUND_NOTICE.test(text);
  return {
    key: "ggsel:support:" + sys.id + ":" + last.id,
    severity: refunded ? "warn" : "urgent",
    platform: "ggsel",
    kind: refunded ? "platform-refund" : "admin-request",
    at,
    subject: refunded
      ? "GGSel refunded order " + (order || "?") + " itself (no reply in time)"
      : "GGSel Support wrote" + (order ? " about order " + order : "") + " — 3 h to respond (" + (Number.isFinite(age) ? age + "h ago" : "age ?") + ")",
    body: text,
    meta: { chatId: sys.id, orderId: order, lastMessageId: last.id, ageHours: age },
  };
}

// --- alerting -----------------------------------------------------------------

// Which Telegram lines to send this run, and the alert state to keep.
// `sent` maps an item key to { new, late } ISO stamps. An urgent GGSel item is
// announced once when first seen; a waiting buyer gets one more line at
// LATE_ALERT_H, while there is still time before GGSel's 12 h. A key not seen
// for 14 days is forgotten.
function planAlerts(items, sent = {}, { now = Date.now() } = {}) {
  const iso = new Date(now).toISOString();
  const next = { ...sent };
  const lines = [];
  const live = new Set();
  for (const it of items || []) {
    if (!it || it.platform !== "ggsel" || it.severity !== "urgent") continue;
    live.add(it.key);
    const st = { ...(next[it.key] || {}) };
    const age = it.meta && it.meta.ageHours;
    const isBuyer = it.kind === "buyer-message";
    if (!st.new) {
      st.new = iso;
      // Already past the late mark when first seen: one line says it all.
      if (isBuyer && Number.isFinite(age) && age >= LATE_ALERT_H) st.late = iso;
      lines.push(alertLine(it));
    } else if (isBuyer && !st.late && Number.isFinite(age) && age >= LATE_ALERT_H) {
      st.late = iso;
      lines.push(alertLine(it, { late: true }));
    }
    st.seen = iso;
    next[it.key] = st;
  }
  for (const [k, st] of Object.entries(next)) {
    if (live.has(k)) continue;
    const t = new Date((st && (st.seen || st.new)) || 0).getTime();
    if (!(now - t <= 14 * 864e5)) delete next[k];
  }
  return { lines, sent: next };
}

function alertLine(it, { late = false } = {}) {
  const m = it.meta || {};
  const preview = String(it.body || "").replace(/\s+/g, " ").slice(0, 120);
  if (it.kind === "buyer-message") {
    return (
      (late ? "⏰ still unanswered: " : "• ") +
      "order " + (m.orderId || "?") +
      (m.offerTitle ? " (" + String(m.offerTitle).slice(0, 40) + ")" : "") +
      " — " + (Number.isFinite(m.ageHours) ? m.ageHours + "h" : "?") +
      (m.clock ? ", " + m.clock : "") +
      (preview ? "\n   “" + preview + "”" : "")
    );
  }
  return "• " + it.subject + (preview ? "\n   “" + preview + "”" : "");
}

function alertText(lines) {
  if (!lines || !lines.length) return "";
  return (
    "💬 GGSel chat needs a reply (" + lines.length + ")\n" +
    lines.join("\n") +
    "\nAnswer in the seller office → Chats. GGSel refunds a buyer itself after ~12 h without a reply."
  );
}

module.exports = {
  GG_API,
  REPLY_WINDOW_H,
  LATE_ALERT_H,
  readGgselInbox,
  chatItem,
  systemItem,
  planAlerts,
  alertText,
  maskEmail,
  chatApiKey,
  listOf,
};
