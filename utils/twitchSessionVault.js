"use strict";
const crypto = require("crypto");
const box = require("./secretBox");
const WEB_CLIENT = "kimne78kx3ncx6brgo4mv6wki5h1ko";
class LabError extends Error {
  constructor(code, status = 409) {
    super(code);
    this.code = code;
    this.status = status;
  }
}
function check(ok, code, status) {
  if (!ok) throw new LabError(code, status);
}
function loginName(value) {
  check(
    typeof value === "string" && /^[a-z0-9_]{1,25}$/i.test(value),
    "invalid_login",
    400,
  );
  return value.toLowerCase();
}
function normalizeJar(login, input) {
  login = loginName(login);
  check(
    Array.isArray(input) && input.length > 0 && input.length <= 100,
    "invalid_cookie_array",
    400,
  );
  const seen = new Set();
  const cookies = input.map((c) => {
    check(
      c &&
        typeof c === "object" &&
        typeof c.name === "string" &&
        /^[a-zA-Z0-9_.-]{1,100}$/.test(c.name),
      "invalid_cookie",
      400,
    );
    check(
      typeof c.value === "string" &&
        c.value.length <= 8192 &&
        !Array.from(c.value).some(
          (ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127,
        ),
      "invalid_cookie_value",
      400,
    );
    const domain = String(c.domain || "")
      .toLowerCase()
      .replace(/^\./, "");
    check(
      ["twitch.tv", "www.twitch.tv", "id.twitch.tv"].includes(domain),
      "invalid_cookie_domain",
      400,
    );
    const path = c.path || "/";
    check(
      typeof path === "string" && path.startsWith("/") && path.length <= 1024,
      "invalid_cookie_path",
      400,
    );
    const key = domain + ":" + path + ":" + c.name;
    check(!seen.has(key), "duplicate_cookie", 400);
    seen.add(key);
    const expirationDate = Number(c.expirationDate ?? c.expires);
    return {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path,
      secure: c.secure === true,
      httpOnly: c.httpOnly === true,
      hostOnly: c.hostOnly === true,
      session: c.session === true,
      ...(["no_restriction", "lax", "strict", "unspecified"].includes(
        c.sameSite,
      )
        ? { sameSite: c.sameSite }
        : {}),
      ...(Number.isFinite(expirationDate) &&
      expirationDate > 0 &&
      expirationDate < 1e11
        ? { expirationDate }
        : {}),
    };
  });
  const auth = cookies.filter((c) => c.name === "auth-token");
  check(
    auth.length === 1 && /^[a-zA-Z0-9_-]{10,512}$/.test(auth[0].value),
    "auth_cookie_required",
    400,
  );
  const identity = cookies.filter((c) => c.name === "login");
  check(
    identity.length >= 1 &&
      identity.every((c) => c.value.toLowerCase() === login),
    "cookie_login_mismatch",
    400,
  );
  check(
    !auth[0].expirationDate || auth[0].expirationDate * 1000 > Date.now(),
    "auth_cookie_expired",
    400,
  );
  return {
    login,
    cookies,
    token: auth[0].value,
    cookieCount: cookies.length,
    cookieNames: [...new Set(cookies.map((c) => c.name))].sort(),
    hasPersistent: cookies.some((c) => c.name === "persistent"),
    authExpiresAt: auth[0].expirationDate
      ? new Date(auth[0].expirationDate * 1000)
      : null,
  };
}
async function validateToken(token, expected, request = globalThis.fetch) {
  let response, data;
  try {
    response = await request("https://id.twitch.tv/oauth2/validate", {
      headers: { Authorization: "OAuth " + token },
      redirect: "error",
      signal: globalThis.AbortSignal.timeout(15000),
    });
    data = await response.json();
  } catch {
    throw new LabError("session_validation_unavailable", 502);
  }
  check(
    response.status === 200,
    response.status === 401
      ? "session_expired"
      : "session_validation_unavailable",
    response.status === 401 ? 409 : 502,
  );
  check(data.client_id === WEB_CLIENT, "website_session_required");
  check(
    data.login?.toLowerCase() === expected.login &&
      /^\d+$/.test(data.user_id) &&
      String(data.user_id) === String(expected.userId),
    "session_identity_mismatch",
  );
  return {
    login: expected.login,
    userId: data.user_id,
    validatedAt: new Date(),
  };
}
function unpackImport(body) {
  check(
    body && typeof body === "object" && !Array.isArray(body),
    "invalid_import",
    400,
  );
  if (body.login)
    return [
      {
        login: loginName(body.login),
        cookies: body.cookies,
        capturedAt: body.capturedAt,
      },
    ];
  const jars = body.jars;
  check(
    jars && typeof jars === "object" && !Array.isArray(jars),
    "invalid_import",
    400,
  );
  const entries = Object.entries(jars);
  check(entries.length > 0 && entries.length <= 10, "import_limit_10", 400);
  return entries.map(([login, value]) => ({
    login: loginName(login),
    cookies: value?.cookies || value,
    capturedAt: value?.capturedAt,
  }));
}
function sealJar(jar) {
  return box.encrypt(JSON.stringify(jar.cookies));
}
function openJar(row) {
  check(box.isEncrypted(row.jarCipher), "encrypted_session_missing");
  let value;
  try {
    value = JSON.parse(box.decrypt(row.jarCipher));
  } catch {
    throw new LabError("session_decrypt_failed");
  }
  return normalizeJar(row.login, value);
}
function fingerprint(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}
module.exports = {
  LabError,
  check,
  loginName,
  normalizeJar,
  validateToken,
  unpackImport,
  sealJar,
  openJar,
  fingerprint,
};
