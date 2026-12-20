"use strict";

// Shared by the registration pool and the restricted buyer reader. Secrets stay
// in memory; IMAP uses EXAMINE and BODY.PEEK and never changes mailbox flags.
const { ImapFlow } = require("imapflow");
const { simpleParser } = require("mailparser");

function notFound() {
  return Object.assign(new Error("message not found"), { code: "not_found" });
}

function scopeMismatch(error) {
  return /AADSTS70000/.test(String(error?.errorMessage || error?.message || ""));
}

// Multipart mail can contain a text part that omits the HTML action link.
// Keep plain-text API output, but retain HTTP(S) anchor destinations as text.
function messageText(parsed) {
  const text = parsed.text || "";
  const links = new Set();
  const html = typeof parsed.html === "string" ? parsed.html : "";
  for (const match of html.matchAll(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)) {
    const raw = (match[1] ?? match[2] ?? match[3]).replace(/&(?:amp|quot|apos|#(\d+)|#x([a-f0-9]+));/gi, (entity, dec, hex) => {
      if (dec || hex) { const code = parseInt(dec || hex, dec ? 10 : 16); return code <= 0x10ffff ? String.fromCodePoint(code) : entity; }
      return ({"&amp;":"&", "&quot;":'"', "&apos;":"'"})[entity.toLowerCase()];
    });
    let url; try { url = new URL(raw); } catch { continue; }
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) continue;
    if (!text.includes(url.href)) links.add(url.href);
  }
  return links.size ? text + "\n\n" + [...links].join("\n") : text;
}

function createReader({ Client = ImapFlow, parse = simpleParser, request = fetch, timeoutMs = 20000 } = {}) {
  const cache = new Map();
  let active = 0;
  function state(account) {
    let entry = cache.get(account.email);
    if (!entry || entry.refresh !== account.refreshToken || entry.client !== account.clientId) {
      entry = { refresh: account.refreshToken, client: account.clientId };
      cache.set(account.email, entry);
    }
    return entry;
  }

  async function tokenFor(account, signal) {
    const entry = state(account);
    if (entry.token && entry.until > Date.now()) return entry.token;
    // Scope is intentionally omitted: these vendor grants target Outlook,
    // and MSAL's extra OIDC/Graph scopes can reject otherwise valid grants.
    const response = await request("https://login.microsoftonline.com/common/oauth2/v2.0/token", {
      method: "POST", signal,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: account.clientId, grant_type: "refresh_token", refresh_token: account.refreshToken }),
    });
    const data = await response.json();
    if (!response.ok || !data.access_token || !/IMAP\.AccessAsUser\.All/i.test(data.scope || "")) {
      throw new Error("Outlook IMAP permission unavailable; reconnect this inbox");
    }
    entry.token = data.access_token;
    entry.until = Date.now() + Math.max(0, (Number(data.expires_in) || 3600) - 300) * 1000;
    return entry.token;
  }

  async function readImap(account, options = {}) {
    if (active >= 4) throw new Error("Outlook reader busy; retry shortly");
    active++;
    const controller = new AbortController();
    let client, timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); client?.close(); }, timeoutMs);
    try {
      const accessToken = await tokenFor(account, controller.signal);
      client = new Client({
        host: "outlook.office365.com", port: 993, secure: true,
        auth: { user: account.email, accessToken }, logger: false,
        connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 10000,
        maxLiteralSize: 2 * 1024 * 1024, disableAutoIdle: true,
      });
      // ImapFlow can emit a connection error outside a pending command.
      client.on("error", () => {});
      await client.connect();
      const mailbox = await client.mailboxOpen("INBOX", { readOnly: true });
      const validity = String(mailbox.uidValidity);
      if (options.checkOnly) return [];
      const top = Math.min(50, Math.max(1, Number(options.top) || 10));
      const since = options.sinceIso ? Date.parse(options.sinceIso) : -Infinity;
      if (options.sinceIso && !Number.isFinite(since)) throw new Error("Invalid mailbox cutoff");
      let range, byUid = false;
      if (options.id !== undefined) {
        const match = /^imap:(\d+):(\d+)$/.exec(options.id);
        if (!match || match[1] !== validity) throw notFound();
        range = match[2]; byUid = true;
      } else {
        if (!mailbox.exists) return [];
        const limit = options.allowed ? 150 : top;
        range = `${Math.max(1, mailbox.exists - limit + 1)}:${mailbox.exists}`;
      }
      const headers = [];
      for await (const message of client.fetch(range, { uid: true, flags: true, internalDate: true, envelope: true, size: true }, { uid: byUid })) {
        const address = message.envelope?.from?.[0]?.address || "";
        if (options.allowed && !options.allowed(address)) continue;
        if (!(new Date(message.internalDate).getTime() >= since)) continue;
        headers.push(message);
      }
      headers.sort((a, b) => new Date(b.internalDate) - new Date(a.internalDate) || b.uid - a.uid);
      const out = [];
      for (const header of headers.slice(0, top)) {
        if (header.size > 2 * 1024 * 1024) throw new Error("Outlook message exceeds reader size limit");
        const message = await client.fetchOne(header.uid, { source: true }, { uid: true });
        if (!message?.source) continue;
        const parsed = await parse(message.source, { skipHtmlToText: false, skipTextToHtml: true, skipImageLinks: true, maxHtmlLengthToParse: 2 * 1024 * 1024 });
        const from = parsed.from?.value?.[0];
        if (options.allowed && !options.allowed(from?.address || "")) continue;
        const text = messageText(parsed);
        out.push({
          id: `imap:${validity}:${header.uid}`,
          subject: parsed.subject || "(no subject)",
          from: { emailAddress: { address: from?.address || "", name: from?.name || "" } },
          // The server receipt time, not the sender-controlled Date header.
          receivedDateTime: new Date(header.internalDate).toISOString(),
          bodyPreview: text.slice(0, 255), body: { content: text, contentType: "text" },
          isRead: header.flags?.has("\\Seen") || false,
        });
      }
      if (options.id !== undefined && !out.length) throw notFound();
      return out;
    } catch (error) {
      if (timedOut) throw new Error("Outlook IMAP read timed out");
      if (error.code === "not_found" || /^Outlook |^Invalid mailbox/.test(error.message || "")) throw error;
      // Provider/library exceptions may contain addresses or SASL details.
      throw new Error("Outlook IMAP read failed; check inbox access");
    } finally {
      clearTimeout(timer); client?.close(); active--;
    }
  }

  async function read(account, graphRead, options = {}) {
    const entry = state(account);
    const useImap = options.id?.startsWith("imap:") || entry.imapUntil > Date.now();
    if (!useImap) {
      try { return { via: "graph", messages: await graphRead() }; }
      catch (error) { if (!scopeMismatch(error)) throw error; }
    }
    const messages = await readImap(account, options);
    entry.imapUntil = Date.now() + 10 * 60 * 1000;
    return { via: "imap", messages };
  }

  return { read };
}

module.exports = { createReader, reader: createReader() };
