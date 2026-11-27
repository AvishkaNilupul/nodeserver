import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createCastDialogue } from '../lib/cast-dialogue.mjs';
import { listenForCastQuestions } from '../lib/cast-audience.mjs';
import { createCastPublisher, formatCastLine } from '../lib/cast-twitch.mjs';
import { editCastLines } from '../lib/cast-voice.mjs';

const HELP = `Five fictional speakers on one channel-owned cast

  npm run cast -- --demo
  npm run cast -- --input moments.ndjson [--model LOCAL_OLLAMA_MODEL]
  npm run cast -- --live CHANNEL [--audience] [--input moments.ndjson]

By default, read one JSON event per line from stdin and preview the conversation.
--demo       Rehearse a short sequence locally.
--live       Deliver labeled messages through the channel owner's identity.
--audience   Accept !cast questions and native replies to the cast in that channel.
--input      Read supplied facts from a file. An audience listener stays on at EOF.
--model      Audition alternate wording locally with an installed Ollama model.
Ctrl-C ends the session. See docs/CAST.md for events and Twitch credentials.`;

const demo = [
  { type: 'split', label: 'the bridge', previous: 19.4, current: 18.6 },
  { type: 'split', label: 'the switchback', previous: 12.3, current: 12.8 },
  { type: 'question', text: 'I meant the earlier one. Was it faster?' },
  { type: 'score', home: 'Comet', away: 'Mako', homeScore: 3, awayScore: 3 },
  { type: 'score', home: 'Comet', away: 'Mako', homeScore: 3, awayScore: 4 },
  { type: 'question', text: 'Who is ahead?' },
  { type: 'decision', topic: 'the final lap', optionA: 'the inside lane', optionB: 'the outside lane',
    caseA: 'It cuts four meters off the lap.', caseB: 'There’s standing water on the inside. The outside is dry.' }
];

export function castOptions(args) {
  const { values } = parseArgs({ args, options: {
    demo: { type: 'boolean' }, input: { type: 'string' }, live: { type: 'string' },
    audience: { type: 'boolean' }, model: { type: 'string' }, help: { type: 'boolean', short: 'h' }
  } });
  if (values.live !== undefined && !/^[a-zA-Z0-9_]{1,25}$/.test(values.live)) throw new Error('Enter a Twitch channel login for --live.');
  if (values.demo && (values.live || values.input || values.audience)) throw new Error('Use --demo by itself or with --model.');
  if (values.audience && !values.live) throw new Error('--audience needs an explicit --live channel.');
  if (values.model && values.live) throw new Error('--model is for local rehearsals. Live shows use the fact-based dialogue.');
  return values;
}

export function createCastSession({ publish, model, signal, waitMs = 0, now = Date.now,
                                    edit = editCastLines, onNotice = () => {} }) {
  const dialogue = createCastDialogue();
  const history = [];
  let lastSent = -Infinity;
  // One event at a time. Later questions see the last completed exchange.
  let queue = Promise.resolve();
  let queuedQuestions = 0;
  let stopped;
  function submit(event, fromAudience = false) {
    if (fromAudience && queuedQuestions >= 6) return Promise.resolve();
    if (fromAudience) queuedQuestions++;
    const received = now();
    const work = queue.then(async () => {
      if (stopped) throw stopped;
      signal.throwIfAborted();
      if (fromAudience && now() - received > 60_000) return;
      let lines;
      try { lines = dialogue.discuss(event); }
      catch (error) {
        if (fromAudience) return;
        throw error;
      }
      if (model && lines.length) {
        try { lines = await edit(lines, { model, history, signal }); }
        catch {
          signal.throwIfAborted();
          onNotice('Local voice edit unavailable or invalid. Using the original lines.');
        }
      }
      for (const line of lines) {
        const delay = lastSent + waitMs - now();
        if (delay > 0) await sleep(delay, undefined, { signal });
        signal.throwIfAborted();
        try { await publish(line); }
        catch (error) {
          stopped = error;
          throw error;
        }
        lastSent = now();
        history.push(line);
        if (history.length > 6) history.shift();
      }
    }).finally(() => { if (fromAudience) queuedQuestions--; });
    queue = work.catch(() => {});
    return work;
  }
  return { submit, drain: () => queue };
}

async function main(args) {
  const options = castOptions(args);
  if (options.help) return console.log(HELP);
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let publisher, reader, file, listening, session, failed, uncertainDelivery;
  const fail = error => { if (!abort.signal.aborted) { failed = error; stop(); } };
  try {
    if (options.live) {
      publisher = await createCastPublisher({
        channel: options.live, token: process.env.TWITCH_CAST_USER_TOKEN,
        appToken: process.env.TWITCH_CAST_APP_TOKEN
      });
      publisher.signal.addEventListener('abort', () => fail(new Error('Broadcaster authorization ended. Cast stopped.')), { once: true });
      abort.signal.throwIfAborted();
      abort.signal.addEventListener('abort', () => publisher.close(), { once: true });
      if (options.audience && !publisher.identity.scopes.includes('user:read:chat')) {
        throw new Error('--audience requires the broadcaster user token to have user:read:chat.');
      }
    }
    const notice = text => console.error(text);
    session = createCastSession({
      signal: abort.signal, model: options.model, waitMs: publisher ? 5_000 : 0, onNotice: notice,
      publish: async line => {
        const formatted = formatCastLine(line);
        if (publisher) {
          try { await publisher.send(line); }
          catch (error) {
            if (error.delivery === 'unknown') uncertainDelivery = error;
            throw error;
          }
        }
        console.log(formatted);
      }
    });
    if (options.demo) {
      for (const event of demo) await session.submit(event);
      return;
    }
    file = options.input ? createReadStream(options.input, { encoding: 'utf8' }) : undefined;
    reader = createInterface({ input: file || process.stdin, crlfDelay: Infinity, terminal: false });
    abort.signal.addEventListener('abort', () => reader.close(), { once: true });
    if (options.audience) {
      listening = listenForCastQuestions({
        token: process.env.TWITCH_CAST_USER_TOKEN, identity: publisher.identity, signal: abort.signal,
        onQuestion: (text, conversationKey) => session.submit({ type: 'question', text, conversationKey }, true).catch(fail),
        onStatus: notice
      }).catch(fail);
    }
    if (!file && process.stdin.isTTY) notice('Ready for a JSON moment or question. Ctrl-C ends the cast.');
    let index = 0;
    for await (const line of reader) {
      index++;
      if (abort.signal.aborted) break;
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); }
      catch { throw new Error(`Invalid JSON at input line ${index}.`); }
      await session.submit(event);
    }
    if (listening) await listening;
    if (failed) throw failed;
  } catch (error) {
    if (failed || !abort.signal.aborted) throw failed || error;
  } finally {
    stop();
    reader?.close();
    file?.destroy();
    publisher?.close();
    await listening;
    await session?.drain();
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    if (uncertainDelivery) throw uncertainDelivery;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message || 'Cast stopped.');
    process.exitCode = 1;
  });
}
