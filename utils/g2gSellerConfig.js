const { loadSettings, updateSettings } = require("./settings");
const { encrypt, decrypt } = require("./secretBox");
const { getStore } = require("./g2gOpenApi");

const CALLBACK_PATH = "/webhooks/g2g/orders";

function callbackUrl() {
  try {
    const origin = new URL(process.env.PUBLIC_BASE_URL);
    if (origin.protocol !== "https:" || origin.username || origin.password) return "";
    return new URL(CALLBACK_PATH, origin.origin).href;
  } catch {
    return "";
  }
}

function configError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function sellerKeys(bag) {
  return {
    userId: decrypt(bag.userId),
    apiKey: decrypt(bag.apiKey),
    apiSecret: decrypt(bag.apiSecret),
  };
}

function getConfig() {
  const bag = loadSettings().marketplaces?.g2g || {};
  return {
    ...sellerKeys(bag),
    webhookUrl: callbackUrl(),
    webhookSecret: decrypt(bag.webhookSecret),
  };
}

function status() {
  const bag = loadSettings().marketplaces?.g2g || {};
  const userId = decrypt(bag.userId);
  const keysPresent = Boolean(userId && bag.apiKey && bag.apiSecret);
  const webhookUrl = callbackUrl();
  return {
    userId, keysPresent,
    keysVerified: Boolean(keysPresent && userId === bag.openApiVerifiedSeller),
    webhookUrl,
    webhookConfigured: Boolean(webhookUrl && bag.webhookSecret),
  };
}

function checkSeller(bag, userId) {
  if (bag.userId && decrypt(bag.userId) !== userId) {
    throw configError(409, "The API key must belong to the G2G seller configured on this server.");
  }
}

// updateSettings writes on every normal return. Abort an unchanged mutation
// under the lock so testing an already verified pair does not rewrite settings.
const verificationUnchanged = Symbol("unchanged G2G key verification");

async function recordVerification(keys, verified) {
  try {
    await updateSettings(settings => {
      const bag = settings.marketplaces?.g2g || {};
      const current = sellerKeys(bag);
      if (current.userId !== keys.userId || current.apiKey !== keys.apiKey || current.apiSecret !== keys.apiSecret) {
        const error = configError(409, "The saved G2G API credentials changed during verification. Test the current key again.");
        error.code = "G2G_KEYS_CHANGED";
        throw error;
      }
      const marker = verified ? keys.userId : "";
      if ((bag.openApiVerifiedSeller || "") === marker) throw verificationUnchanged;
      if (verified) bag.openApiVerifiedSeller = marker;
      else delete bag.openApiVerifiedSeller;
    });
  } catch (error) {
    if (error !== verificationUnchanged) throw error;
  }
}

async function verifySavedKeys() {
  const keys = sellerKeys(loadSettings().marketplaces?.g2g || {});
  if (!keys.userId || !keys.apiKey || !keys.apiSecret) {
    const error = configError(503, "Configure the G2G seller API credentials first.");
    error.code = "G2G_KEYS_MISSING";
    throw error;
  }
  let store;
  try {
    store = await getStore(keys);
  } catch (error) {
    if ((error.status === 401 && error.upstreamCode === "40100001") ||
        (error.status === 403 && error.upstreamCode === "40300001")) {
      await recordVerification(keys, false);
    }
    throw error;
  }
  await recordVerification(keys, true);
  return store;
}

// Only an explicit, successful store-identity check may replace a saved pair.
// Recheck the seller under the settings lock in case setup overlapped a change.
async function saveVerifiedKeys(input) {
  const clean = key => typeof input?.[key] === "string" ? input[key].trim() : "";
  const userId = clean("userId"), apiKey = clean("apiKey"), apiSecret = clean("apiSecret");
  if (!/^\d{1,24}$/.test(userId) ||
      ![apiKey, apiSecret].every(value => /^[\x21-\x7e]{1,512}$/.test(value))) {
    throw configError(400, "Enter the numeric seller ID, API key and its matching secret.");
  }
  checkSeller(loadSettings().marketplaces?.g2g || {}, userId);
  await getStore({ userId, apiKey, apiSecret });
  await updateSettings(settings => {
    settings.marketplaces ??= {};
    const bag = settings.marketplaces.g2g ??= {};
    checkSeller(bag, userId);
    if (!bag.userId) bag.userId = encrypt(userId);
    bag.apiKey = encrypt(apiKey);
    bag.apiSecret = encrypt(apiSecret);
    bag.openApiVerifiedSeller = userId;
  });
}

async function saveWebhookSecret(value) {
  if (typeof value !== "string" || (value && !/^[\x21-\x7e]{1,512}$/.test(value))) {
    throw configError(400, "Enter the secret token configured on the G2G webhook.");
  }
  if (value && !callbackUrl()) throw configError(503, "Configure an HTTPS PUBLIC_BASE_URL first.");
  await updateSettings(settings => {
    const bag = settings.marketplaces?.g2g;
    if (!bag?.userId || (value && decrypt(bag.userId) !== bag.openApiVerifiedSeller)) {
      throw configError(409, "Verify the seller API credentials before setting up order events.");
    }
    bag.webhookSecret = value ? encrypt(value) : "";
  });
}

module.exports = { CALLBACK_PATH, getConfig, status, saveVerifiedKeys, verifySavedKeys, saveWebhookSecret };
