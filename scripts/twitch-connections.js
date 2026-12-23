#!/usr/bin/env node
"use strict";

// Token arrives over stdin, never through argv, files, or output.
// printf ... | node scripts/twitch-connections.js --login LOGIN
// Add --publisher-id ID --game-id ID to preview an inventory-verified disconnect.
// Add --campaign-id ID to verify against that campaign instead of old inventory.
// Add --disconnect to perform exactly one DELETE. No database/config writes.
const fs = require("node:fs");
const {
  createClient,
  DEFAULT_CLIENT_ID,
} = require("../utils/twitchConnections");

function parseArgs(args) {
  const result = {
    clientId: DEFAULT_CLIENT_ID,
    execute: false,
    credentialsJson: false,
  };
  const names = {
    "--login": "login",
    "--user-id": "userId",
    "--client-id": "clientId",
    "--publisher-id": "publisherClientId",
    "--campaign-id": "campaignId",
    "--game-id": "gameId",
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--disconnect") {
      result.execute = true;
      continue;
    }
    if (arg === "--credentials-json") {
      result.credentialsJson = true;
      continue;
    }
    if (!names[arg] || !args[i + 1] || args[i + 1].startsWith("--"))
      throw new Error("invalid_arguments");
    if (Object.hasOwn(result, names[arg]) && names[arg] !== "clientId")
      throw new Error("duplicate_argument");
    result[names[arg]] = args[++i];
  }
  if (!result.login) throw new Error("login_required");
  if (
    result.execute ||
    result.publisherClientId ||
    result.campaignId ||
    result.gameId
  ) {
    if (!result.publisherClientId || !result.gameId)
      throw new Error("target_fields_required");
  }
  return result;
}

function parseCredentials(input, json = false) {
  if (!json) return { token: input };
  let value;
  try {
    value = JSON.parse(input);
  } catch {
    throw new Error("invalid_credentials_json");
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => k !== "token" && k !== "sessionToken") ||
    typeof value.token !== "string" ||
    (value.sessionToken !== undefined && typeof value.sessionToken !== "string")
  ) {
    throw new Error("invalid_credentials_json");
  }
  return value;
}

async function main(args, input) {
  const options = parseArgs(args);
  const credentials = parseCredentials(input, options.credentialsJson);
  const client = createClient({ ...credentials, clientId: options.clientId });
  if (!options.publisherClientId) return client.list(options);
  return client.disconnect(options, { execute: options.execute });
}

if (require.main === module) {
  (async () => {
    parseArgs(process.argv.slice(2));
    if (process.stdin.isTTY) throw new Error("token_stdin_required");
    const token = fs.readFileSync(0, "utf8").trim();
    const result = await main(process.argv.slice(2), token);
    console.log(JSON.stringify(result, null, 2));
    if (result.attempted && !result.verified) process.exitCode = 1;
  })().catch((error) => {
    // Only our known symbolic errors; never serialize transport errors/headers.
    console.error(
      JSON.stringify({
        error: /^[a-z_]+$/.test(error.code || error.message)
          ? error.code || error.message
          : "request_failed",
        ...(error.status ? { status: error.status } : {}),
      }),
    );
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, parseCredentials, main };
