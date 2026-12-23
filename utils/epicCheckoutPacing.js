// A bounded experiment can expire without another app restart. The normal
// default remains five minutes; an expired/invalid deadline disables its override.
function checkoutGapMs(env = process.env, now = Date.now()) {
  const deadline = env.EPIC_CHECKOUT_GAP_UNTIL;
  if (deadline && !(Date.parse(deadline) > now)) return 5 * 60000;
  const raw = env.EPIC_CHECKOUT_GAP_MIN;
  const minutes = raw == null || raw === '' || !Number.isFinite(Number(raw)) ? 5 : Number(raw);
  return Math.max(0, minutes) * 60000;
}
module.exports = {checkoutGapMs};
