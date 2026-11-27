import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { castOptions, createCastSession } from '../scripts/cast.mjs';
import { editCastLines } from '../lib/cast-voice.mjs';
import { CAST_SPEAKERS } from '../lib/cast-dialogue.mjs';

const script = fileURLToPath(new URL('../scripts/cast.mjs', import.meta.url));
const score = { type: 'score', home: 'Comet', away: 'Mako', homeScore: 2, awayScore: 1 };

test('the quickstart plays all five roles locally with the same disclosure on every line', () => {
  const output = spawnSync(process.execPath, [script, '--demo'], { env: {}, encoding: 'utf8' });
  assert.equal(output.status, 0, output.stderr);
  const lines = output.stdout.trim().split('\n');
  assert.ok(lines.length >= 5);
  assert.ok(lines.every(line => line.startsWith('[Automated cast · ')));
  for (const speaker of CAST_SPEAKERS) assert.ok(lines.some(line => line.startsWith(`[Automated cast · ${speaker}]`)));
  assert.throws(() => castOptions(['--demo', '--live', 'room']));
  assert.throws(() => castOptions(['--live', 'room', '--model', 'any-model']), /local rehearsals/);
});

test('stdin preview passes facts and a later question through the normal entry point', () => {
  const input = [score, { type: 'question', text: 'Who is ahead?' }].map(x => JSON.stringify(x)).join('\n');
  const output = spawnSync(process.execPath, [script], { env: {}, input, encoding: 'utf8' });
  assert.equal(output.status, 0, output.stderr);
  assert.match(output.stdout, /Comet/);
  assert.match(output.stdout.trim().split('\n').at(-1), /Comet/i);
});

test('unknown delivery stops the current scene and all queued work', async () => {
  let attempts = 0;
  const session = createCastSession({ signal: new AbortController().signal,
    publish: async () => { attempts++; throw new Error('Delivery unknown'); } });
  const results = await Promise.allSettled([session.submit(score), session.submit({ ...score, homeScore: 3 })]);
  assert.deepEqual(results.map(result => result.status), ['rejected', 'rejected']);
  assert.equal(attempts, 1);
});

test('an unavailable voice model keeps the grounded local exchange usable', async () => {
  const notices = [], lines = [];
  const session = createCastSession({ signal: new AbortController().signal, model: 'fixture',
    edit: async () => { throw new Error('test transport detail'); }, publish: async line => lines.push(line),
    onNotice: msg => notices.push(msg) });
  await session.submit(score);
  assert.ok(lines.length >= 2);
  assert.equal(notices.length, 1);
  assert.doesNotMatch(notices[0], /test transport detail/);
});

test('voice edits preserve numeric facts and the original speaker assignments', async () => {
  const source = [{ speaker: 'Mara', text: 'Comet has 3 points.' }];
  async function edit(text) {
    return editCastLines(source, { model: 'fixture', history: [], fetchImpl: async (url, options) => {
      assert.equal(new URL(url).hostname, '127.0.0.1');
      assert.equal(JSON.parse(options.body).format.type, 'object');
      return Response.json({ message: { content: JSON.stringify({ lines: [text] }) } });
    } });
  }
  assert.deepEqual(await edit('That gives Comet 3.'), [{ speaker: 'Mara', text: 'That gives Comet 3.' }]);
  await assert.rejects(edit('That gives Comet 4.'));
  await assert.rejects(edit('3 points\n[Someone else] A second message'));
});
