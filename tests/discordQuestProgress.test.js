const { test } = require('node:test');
const assert = require('node:assert/strict');
const { questProgress } = require('../utils/discordFarm/questProgress');
const quest = { id: 'q', name: 'Test', taskConfig: { tasks: { WATCH_VIDEO: { target: 60 } } } };
test('progress preserves unknown measurements and clamps reported values', () => {
  const unknown = questProgress(quest); assert.equal(unknown.state, 'not started');
  assert.equal(unknown.tasks[0].percent, null); assert.equal(unknown.tasks[0].value, null);
  const measured = questProgress({ ...quest, userStatus: { enrolled_at: 'now', progress: { WATCH_VIDEO: { value: 15 } } } });
  assert.equal(measured.state, 'in progress'); assert.equal(measured.tasks[0].percent, 25);
  assert.equal(questProgress({ ...quest, userStatus: { progress: { WATCH_VIDEO: { value: 999 } } } }).tasks[0].value, 60);
  assert.equal(questProgress({ ...quest, userStatus: { progress: { WATCH_VIDEO: { value: -1 } } } }).tasks[0].percent, null);
});
test('confirmed completion and claiming remain separate states', () => {
  const completed = questProgress({ ...quest, userStatus: { completed_at: 'now' } });
  assert.equal(completed.tasks[0].percent, 100); assert.equal(completed.state, 'ready to claim');
  assert.equal(questProgress({ ...quest, userStatus: { claimed_at: 'now' } }).state, 'claimed');
});
test('legacy play progress and unknown task targets are handled without invented percentages', () => {
  const q = { ...quest, taskConfig: { tasks: { PLAY_ON_DESKTOP: { target: 900 }, UNKNOWN: {} } }, userStatus: { stream_progress_seconds: 300 } };
  const result = questProgress(q);
  assert.equal(result.tasks[0].percent, 33); assert.equal(result.tasks[1].percent, null);
  assert.equal(questProgress({ id: 'q' }).tasks.length, 0);
});
test('progress responses expose only display fields', () => {
  const result = questProgress({ ...quest, config: { private: 'hidden' }, userStatus: { traffic_metadata_sealed: 'hidden' } });
  assert.doesNotMatch(JSON.stringify(result), /hidden|traffic_metadata/);
});
test('progress endpoint is guarded, cached, read-only and sanitizes upstream errors', async () => {
  const express = require('express');
  const { createRouter } = require('../routes/discordFarmRoutes');
  let reads = 0, fail = false;
  const id = '123456789012345678901234';
  const app = express();
  app.use((req, _res, next) => { req.session = { admin: { role: req.headers['x-role'] || 'superadmin' } }; next(); });
  app.use(createRouter({ Model: { findById: async () => ({ _id: id, userId: '123456789012345678', credentials: { token: 'test-only' } }) },
    catalog: async () => { reads++; if (fail) throw new Error('private token hidden'); return [quest]; } }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const url = `http://127.0.0.1:${server.address().port}/admin/discord-farm/progress/`;
  try {
    const denied = await fetch(url + id, { headers: { 'x-role': 'admin' } }); assert.equal(denied.status, 403);
    const invalid = await fetch(url + 'invalid'); assert.equal(invalid.status, 400);
    const first = await fetch(url + id); assert.equal(first.status, 200); assert.equal(first.headers.get('cache-control'), 'no-store');
    const data = await first.json(); assert.equal(data.quests[0].name, 'Test'); assert.ok(Date.parse(data.updatedAt));
    await fetch(url + id); assert.equal(reads, 1);
    fail = true;
    const error = await fetch(url + '223456789012345678901234'); assert.equal(error.status, 502);
    assert.doesNotMatch(await error.text(), /private token/);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
