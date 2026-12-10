"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { ITEM_ID, fail } = require("./g2gBrowserDetail");
const { readFulfillmentOrder, actionable } = require("./g2gBrowserFulfillment");

const APP_HOST = "api-34201740-152e-401e-ad8f-5c72eeaba386.sendbird.com";
const CHAT_HOME = "https://www.g2g.com/chat/#/";
const GAME_ITEMS = "0765978e-3fdf-48b4-bed3-184823aa439e";
const WAIT = 12500;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const digest = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");

function validateMessage(id, input, seller) {
  const count = (value) => Number.isSafeInteger(value) && value >= 0;
  if (
    !ITEM_ID.test(id) ||
    !/^\d{1,20}$/.test(seller) ||
    !/^\d{1,20}$/.test(input?.buyerId) ||
    input.buyerId === seller ||
    typeof input.offerId !== "string" ||
    !/^[A-Za-z0-9_-]{1,80}$/.test(input.offerId) ||
    typeof input.text !== "string" ||
    !input.text.trim() ||
    input.text.length >= 5000 ||
    /\r(?!\n)|[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(input.text) ||
    typeof input.handoverId !== "string" ||
    !/^[\w:-]{1,120}$/.test(input.handoverId) ||
    ![input.purchasedQty, input.deliveredQty, input.refundedQty].every(count) ||
    !input.purchasedQty ||
    input.purchasedQty < input.deliveredQty + input.refundedQty ||
    (!input.verifyOnly &&
      input.purchasedQty === input.deliveredQty + input.refundedQty) ||
    (input.verifyOnly !== undefined && typeof input.verifyOnly !== "boolean") ||
    typeof input.since !== "string" ||
    !Number.isFinite(Date.parse(input.since)) ||
    Date.parse(input.since) > Date.now()
  )
    throw fail("INVALID_HANDOVER");
}

function assertOrder(item, id, expected, seller, reconcileOnly = false) {
  if (
    !item ||
    item.order_item_id !== id ||
    item.seller_id !== seller ||
    item.service_id !== GAME_ITEMS ||
    item.offer_id !== expected.offerId ||
    item.buyer_id !== expected.buyerId
  )
    throw fail("HANDOVER_ORDER_CHANGED");
  if (reconcileOnly) return;
  if (
    item.purchased_qty !== expected.purchasedQty ||
    item.delivered_qty !== expected.deliveredQty ||
    item.refunded_qty !== expected.refundedQty
  )
    throw fail("HANDOVER_ORDER_CHANGED");
  actionable(item);
}

function matchingChannel(channel, seller, buyer, candidates) {
  if (
    !channel ||
    !candidates.includes(channel.channel_url) ||
    channel.custom_type !== "dm" ||
    channel.member_count !== 2 ||
    channel.is_super === true ||
    channel.is_broadcast === true ||
    !Array.isArray(channel.members) ||
    channel.members.length !== 2
  )
    return false;
  const ids = channel.members.map((member) => member.user_id);
  return ids.includes(seller) && ids.includes(buyer);
}

// Read only the channel's ordinary metadata and history requests issued by
// G2G's own chat page. Pending bubbles and websocket echoes cannot confirm a sale.
function observeChat(page, seller, input) {
  const target = [
    "g2g_dm_" + seller + "_" + input.buyerId,
    "g2g_dm_" + input.buyerId + "_" + seller,
  ];
  const states = new Map(
    target.map((key) => [key, { member: false, pages: [], messageId: null }]),
  );
  const since = Date.parse(input.since);
  const matchText = input.text.replace(/\r\n/g, "\n").trim();
  // The web editor sanitizes markup before it hands text to its chat SDK.
  // Recognize only the exact payload or its losslessly escaped HTML text.
  const escaped = matchText
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  async function inspect(response) {
    const url = new URL(response.url());
    const req = response.request();
    if (
      url.protocol !== "https:" ||
      url.host !== APP_HOST ||
      req.method() !== "GET" ||
      response.status() !== 200 ||
      response.fromServiceWorker() ||
      req.frame() !== page.mainFrame()
    )
      return;
    const site = new URL(page.url());
    if (site.origin !== "https://www.g2g.com" || site.pathname !== "/chat/")
      return;
    const route = url.pathname.replace(/^\/v3\/(?:sdk\/)?/, "");
    const listing =
      route === "users/" + seller + "/my_group_channels" ||
      route === "group_channels";
    const parts = route.split("/");
    const state = parts[0] === "group_channels" ? states.get(parts[1]) : null;
    if (
      !listing &&
      !(
        state &&
        (parts.length === 2 || (parts.length === 3 && parts[2] === "messages"))
      )
    )
      return;
    const data = await response.json();
    if (listing || parts.length === 2) {
      const rows = listing ? data.channels : [data];
      if (Array.isArray(rows))
        for (const row of rows) {
          const candidate = states.get(row?.channel_url);
          if (!candidate || candidate.conflict) continue;
          if (matchingChannel(row, seller, input.buyerId, target))
            candidate.member = true;
          else if (
            candidate.member ||
            (Number.isInteger(row.member_count) && row.member_count !== 2) ||
            row.is_super === true ||
            row.is_broadcast === true ||
            (Array.isArray(row.members) &&
              row.members.some(
                (m) => ![seller, input.buyerId].includes(m.user_id),
              ))
          ) {
            candidate.member = false;
            candidate.conflict = true;
          }
        }
      return;
    }
    if (!Array.isArray(data.messages) || data.messages.length > 201) return;
    const limit = Number(url.searchParams.get("prev_limit"));
    if (
      !Number.isSafeInteger(limit) ||
      limit <= 0 ||
      Number(url.searchParams.get("next_limit") || 0) !== 0 ||
      ["sender_ids", "custom_types", "custom_type", "message_type"].some(
        (key) => url.searchParams.get(key),
      )
    )
      return;
    const rows = data.messages;
    if (
      rows.some(
        (m) =>
          (m.channel_url && m.channel_url !== parts[1]) ||
          !Number.isSafeInteger(m.created_at) ||
          !Number.isSafeInteger(m.message_id) ||
          m.message_id <= 0,
      )
    )
      return;
    const match = rows.find(
      (m) =>
        m.type === "MESG" &&
        m.user?.user_id === seller &&
        (m.message === matchText || m.message === escaped) &&
        m.created_at >= since &&
        !m.removed_at,
    );
    if (match) state.messageId = match.message_id;
    const oldest = [...rows].sort(
      (a, b) => a.created_at - b.created_at || a.message_id - b.message_id,
    )[0];
    state.pages.push({
      timestamp: Number(url.searchParams.get("message_ts")),
      id: Number(url.searchParams.get("message_id")),
      end: rows.length < limit || (oldest && oldest.created_at <= since),
      oldest,
    });
    // Retain only structural pagination data for the current task.
    if (oldest)
      state.pages.at(-1).oldest = {
        created_at: oldest.created_at,
        message_id: oldest.message_id,
      };
  }
  const listener = (response) => {
    inspect(response).catch(() => {});
  };
  page.on("response", listener);
  return { states, stop: () => page.off("response", listener) };
}

function coversPlan(pages) {
  let node = pages.find((p) => p.timestamp === Number.MAX_SAFE_INTEGER);
  const seen = new Set();
  while (node && !seen.has(node)) {
    if (node.end) return true;
    seen.add(node);
    const before = node.oldest;
    node =
      before &&
      pages.find(
        (p) =>
          !seen.has(p) &&
          (p.timestamp === before.created_at || p.id === before.message_id),
      );
  }
  return false;
}

async function verifiedConversation(
  page,
  id,
  input,
  seller,
  readDetail,
  reconcileOnly,
) {
  assertOrder(
    await readDetail(page, id, seller),
    id,
    input,
    seller,
    reconcileOnly,
  );
  const destination = CHAT_HOME + "order-item/" + id;
  const link = page.locator("a:visible").filter({ hasText: /^Chat$/ });
  let found = false;
  for (const a of await link.all())
    if ((await a.evaluate((node) => node.href)) === destination) found = true;
  if (!found) throw fail("CHAT_LINK_UNAVAILABLE");
  const observer = observeChat(page, seller, input);
  try {
    await page.goto(destination, {
      waitUntil: "domcontentloaded",
      timeout: WAIT,
    });
    await page.waitForURL(CHAT_HOME, { timeout: WAIT });
    const deadline = Date.now() + WAIT;
    while (Date.now() < deadline) {
      for (const [channel, state] of observer.states) {
        if (!state.member) continue;
        const area = page.locator("#g-drag-area_" + channel + ":visible");
        const editor = area.locator(
          "#editor-" + channel + " [contenteditable=true]:visible",
        );
        const send = area.locator(".g-send-btn button[type=submit]:visible");
        if (
          (await area.count()) !== 1 ||
          (await editor.count()) !== 1 ||
          (await send.count()) !== 1
        )
          continue;
        if (state.messageId || coversPlan(state.pages))
          return { editor, send, state, observer, channel };
        const room = area.locator(".g-chat-room:visible");
        if ((await room.count()) === 1)
          await room.evaluate((el) => {
            for (let n = el; n && n !== document.body; n = n.parentElement) {
              if (
                n.scrollHeight > n.clientHeight &&
                /auto|scroll/.test(getComputedStyle(n).overflowY)
              ) {
                n.scrollTop = 0;
                break;
              }
            }
          });
      }
      await delay(100);
    }
    throw fail("CHAT_HISTORY_UNVERIFIED");
  } catch (e) {
    observer.stop();
    throw e;
  }
}

async function syncDir(dir) {
  const handle = await fs.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function readReceipt(file, fingerprint) {
  let entry;
  try {
    entry = JSON.parse(await fs.readFile(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw fail("HANDOVER_UNCONFIRMED");
  }
  if (entry.fingerprint !== fingerprint) throw fail("HANDOVER_CHANGED");
  return entry;
}

async function writeReceipt(file, data, exclusive) {
  const dest = exclusive ? file : file + "." + randomUUID() + ".tmp";
  const handle = await fs.open(dest, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(data));
    await handle.sync();
  } finally {
    await handle.close();
  }
  if (!exclusive) await fs.rename(dest, file);
  await syncDir(path.dirname(file));
}

async function deliverMessage(
  page,
  id,
  input,
  seller,
  { journalDir, readDetail = readFulfillmentOrder } = {},
) {
  validateMessage(id, input, seller);
  if (!journalDir || !path.isAbsolute(journalDir))
    throw fail("HANDOVER_UNAVAILABLE");
  if (await fs.mkdir(journalDir, { mode: 0o700, recursive: true }))
    await syncDir(path.dirname(journalDir));
  const file = path.join(
    journalDir,
    digest([seller, id, input.handoverId]) + ".json",
  );
  const fingerprint = digest([
    id,
    seller,
    input.buyerId,
    input.offerId,
    input.text,
  ]);
  const previous = await readReceipt(file, fingerprint);
  // This receipt was reconciled against a fresh service history before an
  // earlier app restart. It refers to exactly this buyer, item and body.
  if (previous?.messageId)
    return { confirmed: true, messageId: previous.messageId };
  let view;
  try {
    view = await verifiedConversation(
      page,
      id,
      input,
      seller,
      readDetail,
      Boolean(previous || input.verifyOnly),
    );
    let messageId = view.state.messageId;
    if (!messageId) {
      if (previous || input.verifyOnly) throw fail("HANDOVER_UNCONFIRMED");
      if (page.url() !== CHAT_HOME || !view.state.member)
        throw fail("CHAT_RECIPIENT_UNVERIFIED");
      const originalDraft = (await view.editor.innerText()).trim();
      if (originalDraft && originalDraft !== input.text.trim())
        throw fail("CHAT_COMPOSER_UNVERIFIED");
      await view.editor.fill(input.text, { timeout: 5000 });
      const entered = (await view.editor.innerText())
        .replace(/\r\n/g, "\n")
        .trim();
      if (
        entered !== input.text.replace(/\r\n/g, "\n").trim() ||
        !(await view.send.isEnabled())
      )
        throw fail("CHAT_COMPOSER_UNVERIFIED");
      // This stable file is never removed on timeout or loss of the caller.
      // A later invocation can only reconcile an existing server-side message.
      const roomSelector = "#g-drag-area_" + view.channel + " .g-chat-room";
      const knownIds = await page
        .locator(roomSelector + ' [id^="message-"]')
        .evaluateAll((nodes) => nodes.map((n) => n.id));
      const check = await page.context().newPage();
      try {
        assertOrder(await readDetail(check, id, seller), id, input, seller);
      } catch (error) {
        if (
          !originalDraft &&
          (await view.editor.innerText()).trim() === entered
        )
          await view.editor.fill("").catch(() => {});
        throw error;
      } finally {
        await check.close();
      }
      try {
        await writeReceipt(file, { fingerprint }, true);
      } catch (e) {
        if (e.code === "EEXIST") throw fail("HANDOVER_UNCONFIRMED");
        throw e;
      }
      if (page.url() !== CHAT_HOME || !view.state.member)
        throw fail("CHAT_RECIPIENT_UNVERIFIED");
      await view.send.click({ timeout: 4000 });
      // Wait for the website's own non-pending message element before leaving
      // its SDK time to send. Only fresh HTTP history below can acknowledge it.
      await page
        .waitForFunction(
          ({ area, ids, line }) => {
            const nodes = document.querySelectorAll(area + ' [id^="message-"]');
            return Array.from(nodes).some(
              (node) =>
                /^message-[1-9]\d*$/.test(node.id) &&
                !ids.includes(node.id) &&
                node.innerText.includes(line),
            );
          },
          {
            area: roomSelector,
            ids: knownIds,
            line: input.text.trim().split(/\r?\n/)[0],
          },
          { timeout: 7500, polling: 150 },
        )
        .catch(() => {});
      view.observer.stop();
      view = await verifiedConversation(
        page,
        id,
        input,
        seller,
        readDetail,
        true,
      );
      messageId = view.state.messageId;
      if (!messageId) throw fail("HANDOVER_UNCONFIRMED");
    }
    await writeReceipt(file, { fingerprint, messageId }, false);
    return { confirmed: true, messageId };
  } catch (e) {
    if (e.code && /^[A-Z_]+$/.test(e.code)) throw fail(e.code);
    throw fail("HANDOVER_UNCONFIRMED");
  } finally {
    view?.observer.stop();
  }
}

module.exports = { deliverMessage, validateMessage };
