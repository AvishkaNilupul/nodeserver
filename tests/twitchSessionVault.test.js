const test = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeJar,
  validateToken,
  unpackImport,
} = require("../utils/twitchSessionVault");
const token = "synthetic_session_1234567890";
const identity = { login: "fixture", userId: "12345" };
const cookies = () => [
  { name: "auth-token", value: token, domain: ".twitch.tv" },
  { name: "login", value: "fixture", domain: ".twitch.tv" },
];
const response = (data) => async () => ({
  status: 200,
  json: async () => data,
});
const valid = {
  login: "fixture",
  user_id: "12345",
  client_id: "kimne78kx3ncx6brgo4mv6wki5h1ko",
  expires_in: 0,
};
test("zero expires_in with HTTP200 remains a valid session", async () => {
  assert.equal(
    (await validateToken(token, identity, response(valid))).userId,
    "12345",
  );
});
test("different numeric account and non-web clients fail validation", async () => {
  await assert.rejects(
    validateToken(token, identity, response({ ...valid, user_id: "67890" })),
    /session_identity_mismatch/,
  );
  await assert.rejects(
    validateToken(
      token,
      identity,
      response({ ...valid, client_id: "android_client" }),
    ),
    /website_session_required/,
  );
});
test("validation transport and response bodies never escape", async () => {
  await assert.rejects(
    validateToken(token, identity, async () => {
      throw new Error(token);
    }),
    (e) => e.message === "session_validation_unavailable",
  );
  await assert.rejects(
    validateToken(token, identity, async () => ({
      status: 401,
      json: async () => ({ message: token }),
    })),
    /session_expired/,
  );
});
test("duplicate auth cookies, expired jars and oversized imports are rejected", () => {
  assert.throws(
    () =>
      normalizeJar("fixture", [
        ...cookies(),
        { ...cookies()[0], domain: "www.twitch.tv" },
      ]),
    /auth_cookie_required/,
  );
  const old = cookies();
  old[0].expirationDate = 100;
  assert.throws(() => normalizeJar("fixture", old), /auth_cookie_expired/);
  assert.throws(
    () =>
      unpackImport({
        jars: Object.fromEntries(
          Array.from({ length: 11 }, (_, i) => ["test" + i, cookies()]),
        ),
      }),
    /import_limit_10/,
  );
});
