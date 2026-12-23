function normalizedLogin(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

function distinctLogins(accounts) {
  return new Set(
    (accounts || []).map((a) => normalizedLogin(a.login)).filter(Boolean),
  );
}

function assertDistinctLogins(accounts) {
  const identities = distinctLogins(accounts);
  if (identities.size !== (accounts || []).length)
    throw new Error(
      "G2G accounts have missing or duplicate normalized logins; operator review required",
    );
  return identities;
}

module.exports = { normalizedLogin, distinctLogins, assertDistinctLogins };
