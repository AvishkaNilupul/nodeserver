const fs = require("node:fs/promises");

// The central pool is authoritative. This helper never returns a token or
// writes the pool; the original password travels only into Eldorado's vault.
function passwordFromPool(source, email) {
  const address = String(email || "")
    .trim()
    .toLowerCase();
  if (!/^[^\s@]+@(outlook\.com|hotmail\.com)$/i.test(address))
    throw Error("Original Outlook credentials are unavailable");
  const matches = [];
  for (const line of String(source).split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split(line.includes("|") ? "|" : ":");
    if (parts[0]?.trim().toLowerCase() !== address) continue;
    if (parts.length < 4 || !parts[1]?.trim())
      throw Error("Original Outlook credentials are unavailable");
    matches.push(parts[1]);
  }
  if (matches.length !== 1)
    throw Error("Original Outlook credentials are unavailable");
  return matches[0];
}

async function originalPassword(email) {
  try {
    const source = await fs.readFile(
      process.env.OUTLOOK_POOL_ACCOUNT_FILE ||
        "/opt/redeemer-outlook/data/outlooks.txt",
      "utf8",
    );
    return passwordFromPool(source, email);
  } catch {
    throw Error("Original Outlook credentials are unavailable");
  }
}
module.exports = { originalPassword, passwordFromPool };
