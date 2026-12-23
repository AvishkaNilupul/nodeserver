// Is an egress alive, and which country does it leave from? Asked through its
// SOCKS port, never direct.
const https = require("node:https");
const { SocksProxyAgent } = require("socks-proxy-agent");

// Two independent sites, so one of them being down is not a dead egress.
const SITES = [
  { url: "https://www.cloudflare.com/cdn-cgi/trace", read: (t) => (t.match(/^loc=([A-Z]{2})$/m) || [])[1] },
  { url: "https://ipinfo.io/country", read: (t) => (t.trim().match(/^[A-Z]{2}$/) || [])[0] },
];

// One deadline for the whole exchange. It rejects by itself: destroying a
// request whose proxy handshake is still pending reports nothing until the
// proxy library gives up, 30 s later — which made a frozen tunnel (it accepts
// and then says nothing) take minutes to be called dead.
function fetchText(url, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const agent = new SocksProxyAgent(`socks5h://127.0.0.1:${port}`, { timeout: timeoutMs });
    const req = https.get(url, { agent }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        if (text.length < 4096) text += c;
      });
      res.on("error", reject);
      res.on("end", () => {
        clearTimeout(timer);
        resolve(text);
      });
    });
    const timer = setTimeout(() => {
      reject(new Error("timeout"));
      req.destroy();
    }, timeoutMs);
    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// route: { port, countries } -> { ok, cc, error? }. Never throws.
async function check(route, { sites = SITES, timeoutMs = 7000 } = {}) {
  let error = "no answer";
  for (const site of sites) {
    try {
      const cc = site.read(await fetchText(site.url, route.port, timeoutMs));
      if (!cc) {
        error = "no country in the answer";
        continue;
      }
      if (route.countries.length && !route.countries.includes(cc)) return { ok: false, cc, error: `exits in ${cc}` };
      return { ok: true, cc };
    } catch (err) {
      error = err.code || err.message || "network error";
    }
  }
  return { ok: false, cc: null, error };
}

module.exports = { check, SITES };
