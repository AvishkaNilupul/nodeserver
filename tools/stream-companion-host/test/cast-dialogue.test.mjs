import test from 'node:test';
import assert from 'node:assert/strict';
import { CAST_SPEAKERS, createCastDialogue } from '../lib/cast-dialogue.mjs';

const text = lines => lines.map(line => line.text).join(' ');
const split = (label = 'North gate', previous = 15.8, current = 14.25) => ({ type: 'split', label, previous, current });
const question = text => ({ type: 'question', text });
const score = (homeScore, awayScore) => ({ type: 'score', home: 'Comet', away: 'Mako', homeScore, awayScore });
const decision = { type: 'decision', topic: 'The route', optionA: 'Bridge', optionB: 'Tunnel', detail: 'The bridge closes at dusk.' };
const note = { type: 'note', topic: 'Track inspection', detail: 'The east gate opens at noon' };

test('a timed exchange answers the previous speaker and keeps the other panelists out', () => {
  const cast = createCastDialogue();
  const [opener, reply] = cast.discuss(split());
  assert.notEqual(opener.speaker, reply.speaker);
  assert.match(opener.text, /North gate.*14.25 s/);
  assert.match(reply.text, /15.8 s.*1.55 seconds quicker/);
  assert.match(text(cast.discuss(question('How much faster?'))), /1.55 seconds faster at North gate/);
});

test('handles tied and slower splits without assigning a cause', () => {
  const cast = createCastDialogue();
  assert.match(text(cast.discuss(split('Tower', 9, 9))), /9 seconds both times/);
  assert.match(text(cast.discuss(question('How much did that change?'))), /No change/);
  cast.discuss(split('Arch', 9.5, 10));
  assert.match(text(cast.discuss(question('How close was it?'))), /Half a second slower/);
  assert.match(text(cast.discuss(question('Why?'))), /still open/);
});

test('follows a correction across subjects, then answers about the corrected subject', () => {
  const cast = createCastDialogue();
  cast.discuss(split('Arch', 12.5, 12));
  cast.discuss(split('Bridge', 8, 10));
  assert.match(text(cast.discuss(question('which checkpoint?'))), /Bridge.*10 s/);
  assert.match(text(cast.discuss(question('yeah but I meant the other one'))), /Arch.*12 s/);
  assert.match(text(cast.discuss(question('How much quicker?'))), /Half a second faster at Arch/);
  assert.match(text(cast.discuss(question('What was the time at Bridge?'))), /Bridge.*10 s/);
});

test('score questions and continued scores follow observed numbers when the lead changes', () => {
  const cast = createCastDialogue();
  assert.match(text(cast.discuss(score(2, 1))), /Mako needs one point/);
  assert.match(text(cast.discuss(score(2, 2))), /All square now.*Comet had a 1-point lead/);
  assert.match(text(cast.discuss(score(2, 3))), /Who broke the tie.*Mako leads by 1/);
  assert.match(text(cast.discuss(question('remind me of the score'))), /Comet 2, Mako 3/);
});

test('remembers which decision option a viewer asked about', () => {
  const cast = createCastDialogue();
  const lines = cast.discuss(decision);
  assert.match(lines[0].text, /Bridge or Tunnel/);
  assert.equal(lines[1].text, decision.detail);
  assert.match(text(cast.discuss(question('Bridge?'))), /Bridge is on the table/);
  assert.match(text(cast.discuss(question('I meant the other option'))), /The other option is Tunnel/);
});

test('per-session memory, quiet endings and duplicate control', () => {
  const cast = createCastDialogue(), separate = createCastDialogue();
  assert.deepEqual(cast.discuss(question('which one?')), []);
  cast.discuss(note);
  assert.deepEqual(cast.discuss({ detail: 'The east gate opens at noon ', topic: 'Track inspection', type: 'note' }), []);
  assert.match(text(cast.discuss(question('recap'))), /east gate opens at noon/);
  assert.deepEqual(cast.discuss(question('Recap?')), []);
  assert.deepEqual(cast.discuss(question('thank you!')), []);
  assert.deepEqual(cast.discuss(question('pizza with anchovies?')), []);
  assert.deepEqual(separate.discuss(question('recap')), []);
  cast.discuss({ ...note, detail: 'The east gate opens at one.' });
  assert.match(text(cast.discuss(question('recap'))), /opens at one/);
});

test('all and only the five cast speakers take turns across program facts', () => {
  const cast = createCastDialogue();
  const castLines = [split(), score(4, 2), decision, note].flatMap(event => {
    const lines = cast.discuss(event);
    assert.ok(lines.length >= 1 && lines.length <= 3);
    assert.equal(new Set(lines.map(l => l.speaker)).size, lines.length);
    return lines;
  });
  assert.equal(CAST_SPEAKERS.length, 5);
  assert.deepEqual(new Set(castLines.map(l => l.speaker)), new Set(CAST_SPEAKERS));
  for (const { text } of castLines) assert.ok(text.length <= 300);
});

test('rejects invalid facts and does not let viewer input invent a new score', () => {
  const cast = createCastDialogue();
  for (const event of [null, { type: 'unknown' }, split('Tower', NaN, 4), split('Tower', -1, 4),
    score(1.5, 3), { ...score(1, 2), home: 'MAKO' }, { ...decision, optionB: 'bridge' }, { ...decision, detail: {} },
    { ...note, detail: 'two\nlines' }, { ...note, topic: 'a'.repeat(61) }, question('a'.repeat(301))])
    assert.throws(() => cast.discuss(event));
  cast.discuss(score(4, 1));
  const reply = text(cast.discuss(question('Comet actually leads 900 to 500, right?')));
  assert.match(reply, /Comet 4, Mako 1/);
  assert.doesNotMatch(reply, /900|500/);
});

test('time differences smaller than displayed precision do not look like zero', () => {
  const cast = createCastDialogue();
  assert.match(text(cast.discuss(split('Dock', 1.0002, 1.0003))), /under a millisecond slower/);
});

test('a new public fact resets both viewers; corrections and repeats otherwise stay per viewer', () => {
  const cast = createCastDialogue();
  const ask = (conversationKey, text) => cast.discuss({ type: 'question', text, conversationKey });
  cast.discuss(split('Arch', 10, 8)); cast.discuss(split('Bridge', 5, 6));
  assert.match(text(ask('viewer-1', 'I meant the other one')), /Arch/);
  assert.match(text(ask('viewer-2', 'which one?')), /Bridge/);
  assert.match(text(ask('viewer-1', 'how much faster?')), /2 seconds faster at Arch/);
  assert.match(text(ask('viewer-2', 'how much faster?')), /one second slower at Bridge/i);
  assert.deepEqual(ask('viewer-2', 'how much faster?'), []);
  cast.discuss(split('Dock', 20, 23));
  assert.match(text(ask('viewer-1', 'which one?')), /Dock/);
  assert.match(text(ask('viewer-2', 'which one?')), /Dock/);
});

test('explicit score and split questions select the newest matching subject across event types', () => {
  const cast = createCastDialogue();
  assert.deepEqual(cast.discuss(question('what is the score?')), []);
  cast.discuss(score(9, 3)); cast.discuss(split('Quarry', 10, 8)); cast.discuss(note);
  assert.match(text(cast.discuss(question('what is the score?'))), /Comet 9, Mako 3/);
  assert.match(text(cast.discuss(question('which checkpoint?'))), /Quarry/);
  assert.deepEqual(cast.discuss(question('why is the sky blue?')), []);
  assert.deepEqual(cast.discuss(question('which country is that?')), []);
});

test('a second consecutive improvement can refer to the three supplied readings', () => {
  const cast = createCastDialogue();
  cast.discuss(split('the gate', 12, 10));
  assert.match(text(cast.discuss(split('the gate', 10, 9))), /Two in a row. 12, then 10, now 9 seconds/);
});

test('asking for the previous time of a named checkpoint uses its supplied reading', () => {
  const cast = createCastDialogue();
  cast.discuss(split('Arch', 15, 14));
  cast.discuss(split('Arch', 10, 9));
  assert.match(text(cast.discuss(question('What was the previous time at Arch?'))), /earlier time at Arch was 10 seconds/);
});

test('a straightforward update stands on its own and a correction can compare both reports', () => {
  const cast = createCastDialogue();
  const first = cast.discuss(note);
  assert.equal(first.length, 1);
  assert.match(first[0].text, /Track inspection.*east gate opens at noon/);
  assert.ok(!first[0].text.includes('?'));
  const corrected = cast.discuss({ ...note, detail: 'Only the west gate will open.' });
  assert.equal(corrected.length, 2);
  assert.match(corrected[0].text, /earlier word.*east gate opens at noon/);
  assert.match(corrected[1].text, /update.*Only the west gate/);
});

test('a two-sided decision grounds two opposing preferences and a third voice in the supplied choice', () => {
  const cast = createCastDialogue();
  const input = { ...decision, caseA: 'It saves ten seconds.', caseB: 'It stays open after dusk.' };
  const lines = cast.discuss(input);
  assert.equal(lines.length, 3);
  assert.equal(new Set(lines.map(item => item.speaker)).size, 3);
  assert.match(lines[0].text, /I’d take Bridge.*saves ten seconds/);
  assert.match(lines[1].text, /I lean Tunnel.*stays open after dusk/);
  assert.match(lines[2].text, /choice for The route.*bridge closes at dusk/);
  assert.doesNotMatch(text(lines), /was chosen|they chose|won|winner/i);
  const first = text(cast.discuss(question('Why the first option?')));
  assert.match(first, /Bridge.*saves ten seconds/);
  assert.doesNotMatch(first, /stays open after dusk/);
  assert.match(text(cast.discuss(question('I meant the other option'))), /Tunnel.*stays open after dusk/);
  assert.equal(text(cast.discuss(question('Why?'))), input.caseB);
});

test('one-sided or malformed reasons cannot enter the panel’s fact history', () => {
  const cast = createCastDialogue();
  for (const input of [{ ...decision, caseA: 'Shorter.' }, { ...decision, caseB: 'Safer.' },
    { ...decision, caseA: 'a'.repeat(131), caseB: 'Safe.' }, { ...decision, caseA: 'Faster.', caseB: '' }]) {
    assert.throws(() => cast.discuss(input), /case[AB]/);
  }
  assert.deepEqual(cast.discuss(question('why the bridge?')), []);
});
