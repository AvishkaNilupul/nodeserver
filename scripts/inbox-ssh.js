// Run a one-shot inbox worker in the app directory. Only stdin carries its data.
const { spawnSync } = require("node:child_process");

function request(target, query, program) {
  const { key, host, app } = target;
  if (!/^\/[a-zA-Z0-9_/-]+$/.test(app) || !/^[\w.-]+@[\w.-]+$/.test(host) || host.startsWith("-"))
    throw new Error();
  const input = program(query);
  const proc = spawnSync(
    "ssh",
    [
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=7",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "IdentitiesOnly=yes",
      "-i",
      key,
      host,
      "cd " + app + " && node -",
    ],
    { input, timeout: 60000, encoding: "utf8", maxBuffer: 1024 * 1024 },
  );
  try {
    const data = JSON.parse(proc.stdout);
    if (
      data?.status &&
      typeof data.status === "string" &&
      (proc.status === 0 || !["ok", "sent", "preview"].includes(data.status))
    )
      return data;
  } catch {
    /* Transport errors never mean an empty inbox. */
  }
  return { status: query.send ? "unconfirmed" : "connection_failed" };
}

module.exports = { request };
