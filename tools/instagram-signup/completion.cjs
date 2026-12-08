const fs = require('fs');
const path = require('path');

// A public home page or another user's profile is not completion evidence.
function completionEvidence({url, body, username, fullName, verificationSubmitted}) {
  if (!verificationSubmitted || !/^[a-z0-9_.]{1,30}$/i.test(username || '')) return null;
  let location;
  try { location = new URL(url); } catch { return null; }
  if (location.protocol !== 'https:' || location.hostname !== 'www.instagram.com') return null;
  const text = String(body || '');
  const lines = text.split(/\r?\n/).map(line => line.trim().toLowerCase());
  if (!lines.includes(username.toLowerCase()) || /confirm you.?re (?:human|a real person)|confirm your identity|video selfie|enter the confirmation code/i.test(text)) return null;
  if (location.pathname === '/' && fullName && lines.includes(fullName.trim().toLowerCase()) &&
      lines.includes('switch') && lines.includes('messages')) {
    return {source: 'instagram-home-feed', username};
  }
  if ((location.pathname === `/${username}/` || location.pathname === `/${username}` || location.pathname === '/accounts/edit/' || location.pathname === '/accounts/edit') &&
      /\bedit profile\b/i.test(text)) return {source: 'instagram-own-profile', username};
  return null;
}

// Recovery uses private captures from this identity's own persistent profile.
// The observed time remains historical; this does not claim a fresh login.
function savedCompletion(dataDir, session, identity) {
  const directory = path.join(dataDir, 'profiles', String(session.id).replace(/[^A-Za-z0-9_-]/g, ''), 'diagnostic');
  const started = Date.parse(session.createdAt);
  if (!Number.isFinite(started) || !session.verificationSubmitted) return null;
  let names;
  try { names = fs.readdirSync(directory); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  for (const name of names.filter(name => /^post-confirm-\d+\.json$/.test(name)).sort()) {
    let capture;
    try { capture = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')); } catch { continue; }
    const observed = Date.parse(capture.ts);
    if (!Number.isFinite(observed) || observed < started || observed > Date.now() + 60000) continue;
    const evidence = completionEvidence({url: capture.url, body: capture.bodyText, ...identity, verificationSubmitted: true});
    if (evidence) return {...evidence, observedAt: capture.ts, capture: name, recoveredAt: new Date().toISOString()};
  }
  return null;
}

module.exports = {completionEvidence, savedCompletion};
