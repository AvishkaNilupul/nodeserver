"use strict";

// Loopback only. The existing superadmin session authenticates to nodeserver.
// No marketplace client, seller tokens, database or settings in this process.
async function request(path, body) {
  const cookie = process.env.NODESERVER_ADMIN_COOKIE;
  if (!cookie) throw Error("Set NODESERVER_ADMIN_COOKIE to the running server's superadmin session cookie");
  const port = process.env.PORT || "3000";
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw Error("Invalid PORT");
  const res = await fetch("http://127.0.0.1:" + port + "/marketplaces/g2g/" + path, {
    method: body ? "POST" : "GET", redirect: "error",
    headers: { Cookie: cookie, Accept: "application/json", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok || !Array.isArray(data.results)) throw Error(data.message || "Admin request failed: " + res.status);
  return data;
}

function run(main) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}

module.exports = { request, run };
