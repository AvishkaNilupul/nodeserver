const { test } = require('node:test');
const assert = require('node:assert/strict');
const { report, tick, validate } = require('./telegram-monitor.cjs');

const now = Date.parse('2026-12-21T12:00:00Z');
const snapshot = {
  account: 'Owner', checkedAt: '2026-12-21T10:00:00Z', nextAttemptAt: '2026-12-22T01:00:00Z',
  status: 'daily_rewards_recorded', redeemableArp: 200, lifetimeArp: 300,
  balanceChange: 5, earnedSinceTracking: 10, streakDay: 4, calendarDay: 20,
  dailyLoginArp: 3, dailyQuestArp: 5, dailyQuests: [],
};

test('report separates balance, login ARP, quest ARP, and manual quests', () => {
  const text = report({ ...snapshot, dailyQuests: [{ title: 'Game', status: 'needs_interaction' }] });
  assert.match(text, /200 ARP \(\+5/);
  assert.match(text, /Login ARP recorded today: 3; quest\/game ARP: 5/);
  assert.match(text, /Game \(needs_interaction\)/);
});

test('successful reports are deduplicated and failed deliveries retry', async () => {
  const state = {};
  let sent = 0;
  const dependencies = { now, account: 'Owner', read: async () => snapshot, send: async () => ++sent > 1 };
  await tick(state, dependencies);
  assert.equal(state.lastReportedCheck, undefined);
  await tick(state, dependencies);
  await tick(state, dependencies);
  assert.equal(sent, 2);
  assert.equal(state.lastReportedCheck, snapshot.checkedAt);
});

test('three failed reads alert, repeated alerts wait six hours, recovery reports', async () => {
  const state = {};
  const messages = [];
  const dependencies = { now, account: 'Owner', read: async () => { throw Error(); }, send: async text => { messages.push(text); return true; } };
  await tick(state, dependencies); await tick(state, dependencies);
  assert.equal(messages.length, 0);
  await tick(state, dependencies); await tick(state, dependencies);
  assert.equal(messages.length, 1);
  await tick(state, { ...dependencies, now: now + 6 * 3600000 });
  assert.equal(messages.length, 2);
  await tick(state, { ...dependencies, read: async () => snapshot });
  assert.match(messages[2], /recovered/);
});

test('failed visit alerts immediately and failed Telegram does not mark delivery', async () => {
  const state = {};
  await tick(state, { now, account: 'Owner', read: async () => ({ ...snapshot, status: 'failed', error: 'session_expired' }), send: async () => false });
  assert.equal(state.failureAlerted, undefined);
});

test('overdue phone visit and wrong account cannot be reported as success', async () => {
  assert.throws(() => validate({ ...snapshot, account: 'Other' }, 'Owner'));
  const messages = [];
  await tick({}, { now, account: 'Owner', read: async () => ({ ...snapshot, nextAttemptAt: '2026-12-21T09:00:00Z' }), send: async text => { messages.push(text); return true; } });
  assert.match(messages[0], /phone_visit_overdue/);
});
