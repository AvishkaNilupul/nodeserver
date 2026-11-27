// The five bylines belong to a fictional broadcast panel, not Twitch users.
export const CAST_SPEAKERS = Object.freeze(['Mara', 'Ivo', 'Pip', 'Tess', 'Sol']);

function field(event, name, limit = 60) {
  const raw = event[name];
  if (typeof raw !== 'string' || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(raw))
    throw new Error(`${name} must be plain, single-line text.`);
  const value = raw.trim().replace(/\s+/gu, ' ');
  if (!value || value.length > limit) throw new Error(`${name} must be between 1 and ${limit} characters.`);
  return value;
}

function numberField(event, name, count = false) {
  const value = event[name];
  if (!Number.isFinite(value) || value < 0 || value > 1_000_000 || (count && !Number.isInteger(value)))
    throw new Error(`${name} must be a nonnegative ${count ? 'whole number' : 'number of seconds'} up to 1000000.`);
  return value;
}

function normalize(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('Expected a cast event object.');
  const { type } = event;
  switch (type) {
    case 'split':
      return { type, label: field(event, 'label'), previous: numberField(event, 'previous'), current: numberField(event, 'current') };
    case 'score': {
      const home = field(event, 'home'), away = field(event, 'away');
      if (home.toLowerCase() === away.toLowerCase()) throw new Error('The home and away names must differ.');
      return { type, home, away, homeScore: numberField(event, 'homeScore', true), awayScore: numberField(event, 'awayScore', true) };
    }
    case 'decision': {
      const optionA = field(event, 'optionA'), optionB = field(event, 'optionB');
      if (optionA.toLowerCase() === optionB.toLowerCase()) throw new Error('The two options must differ.');
      const detail = event.detail === undefined || event.detail === '' ? '' : field(event, 'detail', 170);
      if ((event.caseA === undefined) !== (event.caseB === undefined)) throw new Error('Supply both caseA and caseB for a two-sided decision.');
      const reasons = event.caseA === undefined ? {} : { caseA: field(event, 'caseA', 130), caseB: field(event, 'caseB', 130) };
      return { type, topic: field(event, 'topic'), optionA, optionB, detail, ...reasons };
    }
    case 'note':
      return { type, topic: field(event, 'topic'), detail: field(event, 'detail', 170) };
    case 'question':
      return { type, text: field(event, 'text', 300), conversationKey: event.conversationKey === undefined ? '' : field(event, 'conversationKey', 128) };
    default:
      throw new Error('Unknown cast event. Use split, score, decision, note or question.');
  }
}

const line = (speaker, text) => ({ speaker, text });
const sentence = text => /[.!?…]$/u.test(text) ? text : `${text}.`;
const initial = text => text[0].toLocaleUpperCase('en') + text.slice(1);
const digits = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3, useGrouping: false });
function seconds(value) {
  if (value > 0 && value < 0.001) return 'under a millisecond';
  const rounded = Number(digits.format(value));
  if (rounded === 0.5) return 'half a second';
  if (rounded === 1) return 'one second';
  return `${digits.format(value)} seconds`;
}

function splitCall(e, turn, previous) {
  const gap = seconds(Math.abs(e.current - e.previous));
  const now = seconds(e.current), then = seconds(e.previous);
  if (e.current === e.previous) {
    return [line('Mara', `${initial(e.label)} in ${now}. Hold on, wasn’t that the last time too?`),
      line('Ivo', `Exactly. ${initial(then)} both times.`)];
  }
  const faster = e.current < e.previous;
  if (previous?.current === e.previous && e.current < e.previous && e.previous < previous.previous) {
    return [line('Pip', `Another gain at ${e.label}?`),
      line('Ivo', `Two in a row. ${digits.format(previous.previous)}, then ${digits.format(e.previous)}, now ${now}.`)];
  }
  if (turn % 2 === 0) {
    return [line('Mara', `${initial(e.label)} in ${now}. What was the earlier split?`),
      line('Ivo', `${initial(then)}. That’s ${gap} ${faster ? 'quicker' : 'slower'} this time.`)];
  }
  return [line('Pip', `Did they beat ${then} at ${e.label}?`),
    line('Tess', faster ? `By ${gap}. The new time is ${now}.` : `Missed it by ${gap}. That split was ${now}.`)];
}

function scoreFacts(e) {
  const gap = Math.abs(e.homeScore - e.awayScore);
  const leader = e.homeScore > e.awayScore ? e.home : e.away;
  const trailer = leader === e.home ? e.away : e.home;
  const score = `${e.home} ${e.homeScore}, ${e.away} ${e.awayScore}`;
  return { gap, leader, trailer, score };
}

function scoreCall(e, turn, previous) {
  const { gap, leader, trailer, score } = scoreFacts(e);
  if (previous) {
    const before = scoreFacts(previous);
    if (!gap && before.gap) return [line('Tess', `${score}. All square now.`),
      line('Sol', `${before.leader} had a ${before.gap}-point lead on the previous board.`)];
    if (gap && (!before.gap || before.leader !== leader)) {
      return [line('Pip', before.gap ? `Wasn’t ${before.leader} ahead?` : `Who broke the tie?`),
        line('Tess', `${leader} leads by ${gap} now. ${score}.`)];
    }
  }
  if (!gap) return [line('Tess', `${score}. Dead even.`), line('Ivo', 'Next point breaks the tie.')];
  if (turn % 2) return [line('Sol', `How far back is ${trailer}?`), line('Tess', `${gap === 1 ? 'One point' : gap + ' points'}. ${score}.`)];
  return [line('Tess', `${score}.`), line('Pip', `So ${trailer} needs ${gap === 1 ? 'one point' : gap + ' points'} to draw level.`)];
}

function names(e) {
  if (e.type === 'split') return [e.label];
  if (e.type === 'score') return [e.home, e.away];
  if (e.type === 'decision') return [e.topic, e.optionA, e.optionB];
  return [e.topic];
}

function sameSubject(a, b) {
  if (a.type !== b.type) return false;
  if (a.type === 'score') return names(a).every(x => names(b).some(y => x.toLowerCase() === y.toLowerCase()));
  return names(a)[0].toLowerCase() === names(b)[0].toLowerCase();
}

function scene(e, turn, previous) {
  switch (e.type) {
    case 'split': return splitCall(e, turn, previous);
    case 'score': return scoreCall(e, turn, previous);
    case 'decision': {
      const options = `${e.optionA} or ${e.optionB}`;
      if (e.caseA) {
        const close = e.detail ? sentence(initial(e.detail)) : 'Still an open call.';
        return [line('Tess', `I’d take ${e.optionA}. ${sentence(initial(e.caseA))}`),
          line('Sol', `I lean ${e.optionB}. ${sentence(initial(e.caseB))}`),
          line('Mara', `That’s the choice for ${e.topic}. ${close}`)];
      }
      if (!e.detail) return [line('Mara', `What’s still on the table for ${e.topic}?`),
        line('Sol', `${options}. We don’t have a pick yet.`)];
      return [line('Sol', `${options} for ${e.topic}. What tips it?`), line('Mara', sentence(e.detail))];
    }
    case 'note':
      if (previous && previous.detail !== e.detail) return [line('Pip', `The earlier word on ${e.topic} was “${previous.detail}”.`),
        line('Sol', `Here’s the update. ${sentence(initial(e.detail))}`)];
      return [line('Sol', `${initial(e.topic)} — ${sentence(initial(e.detail))}`)];
  }
}

function recap(e) {
  switch (e.type) {
    case 'note': return line('Sol', `${initial(e.topic)} — ${sentence(e.detail)}`);
    case 'decision': return line('Mara', `${initial(e.topic)}. The choices were ${e.optionA} and ${e.optionB}.`);
    case 'split': return line('Ivo', `${initial(e.label)}. ${initial(seconds(e.current))} this time, ${seconds(e.previous)} before.`);
    case 'score': {
      const { gap, leader, score } = scoreFacts(e);
      return line('Tess', `${score}. ${gap ? leader + ' leads by ' + gap : 'They’re level'}.`);
    }
  }
}

const words = text => text.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+/gu)?.join(' ') || '';
function mentions(query, name) {
  const label = words(name);
  return label && (' ' + query + ' ').includes(' ' + label + ' ');
}

function requestedType(q) {
  if (/\b(score|scoreboard|points?|ahead|behind|leading|lead|tied|tie)\b/.test(q)) return 'score';
  if (/\b(split|checkpoint|time|seconds?|slower|faster|quicker)\b/.test(q)) return 'split';
  if (/\b(option|options|choice|choices|route|decision)\b/.test(q)) return 'decision';
  return '';
}

function answerQuestion(moments, context, q) {
  if (/^(?:thanks|thank you|ok|okay|got it|all good|cheers|never mind)(?: guys| everyone)?$/.test(q)) return [];
  const earlier = /\b(?:earlier|previous|before that|one before|first one|older)\b/.test(q);
  const other = /\bother (?:one|split|checkpoint|score|option|choice|route)\b/.test(q);
  const category = requestedType(q);
  const pool = category ? moments.filter(e => e.type === category) : moments;
  if (!pool.length) return [];
  const named = pool.filter(e => names(e).some(name => mentions(q, name)));
  let target = named.at(-1) || (pool.includes(context.focused) ? context.focused : pool.at(-1));
  let option = target.type === 'decision' && [target.optionA, target.optionB].find(name => mentions(q, name));
  if (target.type === 'decision' && !option) {
    if (/\b(?:first (?:option|choice|route)|option a)\b/.test(q)) option = target.optionA;
    if (/\b(?:second (?:option|choice|route)|option b)\b/.test(q)) option = target.optionB;
    if (other && !option && (context.optionInFocus || category === 'decision' || pool.length === 1)) {
      if (!context.optionInFocus || context.focused !== target) return [line('Mara', `Which one do you mean, ${target.optionA} or ${target.optionB}?`)];
      context.optionInFocus = context.optionInFocus === target.optionA ? target.optionB : target.optionA;
      const reason = context.optionInFocus === target.optionA ? target.caseA : target.caseB;
      return [line('Mara', `The other option is ${context.optionInFocus}.${reason ? ' ' + sentence(initial(reason)) : ''}`)];
    }
  }
  if (target.type === 'split' && /\b(?:earlier|previous|old) time\b/.test(q) && !other) {
    context.focused = target;
    return [line('Ivo', `The earlier time at ${target.label} was ${seconds(target.previous)}.`)];
  }
  if ((earlier || other) && !option) {
    const candidates = named.length ? named : pool;
    const index = candidates.indexOf(target);
    if (index > 0) target = candidates[index - 1];
    else if (target.type === 'split') {
      context.focused = target;
      return [line('Ivo', `The earlier time at ${target.label} was ${seconds(target.previous)}.`)];
    } else return [];
  }
  if (target !== context.focused) context.optionInFocus = null;
  context.focused = target;
  if (option) {
    context.optionInFocus = option;
    const reason = (option === target.optionA ? target.caseA : target.caseB) || target.detail;
    return [line('Mara', reason ? `${initial(option)} is on the table. ${sentence(reason)}` : `${initial(option)} is one of the two choices for ${target.topic}.`)];
  }
  if (/\b(?:why|how come|cause|caused)\b/.test(q)) {
    if (!named.length && !category && !/^(?:why|how come)$|\b(?:that|it|they)\b/.test(q)) return [];
    if (target.type === 'decision' && context.optionInFocus && target.caseA) {
      const reason = context.optionInFocus === target.optionA ? target.caseA : target.caseB;
      return [line('Sol', sentence(initial(reason)))];
    }
    if (target.type === 'decision' && target.caseA) return [
      line('Tess', `For ${target.optionA}, here’s my reason. ${sentence(initial(target.caseA))}`),
      line('Sol', `And for ${target.optionB}, ${sentence(target.caseB)}`)];
    if ((target.type === 'decision' || target.type === 'note') && target.detail) return [line('Sol', `The detail we have is this. ${sentence(target.detail)}`)];
    if (target.type === 'decision') return [line('Mara', `All we have for ${target.topic} are the two options.`)];
    return [line('Sol', target.type === 'split' ? `I have the split at ${target.label}. What changed on the run is still open.` : 'I only have the numbers for that.')];
  }
  if (target.type === 'split' && /\b(?:gap|margin|change|difference|faster|slower|quicker|how (?:much|close))\b/.test(q)) {
    if (target.current === target.previous) return [line('Ivo', `No change at ${target.label}. Both came in at ${seconds(target.current)}.`)];
    return [line('Ivo', `${initial(seconds(Math.abs(target.current - target.previous)))} ${target.current < target.previous ? 'faster' : 'slower'} at ${target.label}.`)];
  }
  const recapWanted = earlier || other || named.length || category || /\b(?:which one|recap|remind|repeat|how far|what happened|what were the two)\b/.test(q);
  return recapWanted ? [recap(target)] : [];
}

// Each public fact brings the panel back to the show. A viewer’s correction
// changes only their own follow-ups until the next fact arrives.
export function createCastDialogue() {
  const moments = [], counts = new Map(), viewers = new Map();
  return {
    discuss(input) {
      const e = normalize(input);
      if (e.type === 'question') {
        const q = words(e.text);
        if (!q || !moments.length) return [];
        const context = viewers.get(e.conversationKey) || { focused: moments.at(-1), optionInFocus: null, lastQuestion: '' };
        if (context.lastQuestion === q) return [];
        context.lastQuestion = q;
        viewers.delete(e.conversationKey);
        viewers.set(e.conversationKey, context);
        if (viewers.size > 128) viewers.delete(viewers.keys().next().value);
        return answerQuestion(moments, context, q);
      }
      if (JSON.stringify(e) === JSON.stringify(moments.at(-1))) return [];
      const previous = moments.findLast(moment => sameSubject(moment, e));
      const count = counts.get(e.type) || 0;
      const lines = scene(e, count, previous);
      counts.set(e.type, count + 1);
      moments.push(e);
      if (moments.length > 8) moments.shift();
      viewers.clear();
      return lines;
    }
  };
}
