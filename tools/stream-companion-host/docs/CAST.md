# Channel cast

Mara, Ivo, Pip, Tess and Sol are five fictional panelists. A supplied score, split, decision or note starts a short exchange between the speakers who have something to add. The panel remembers eight recent moments and can answer a follow-up about an earlier one. Duplicate moments, acknowledgments and questions outside its context can produce silence.

## Try it

From `tools/stream-companion-host`, run `npm run cast -- --demo` with Node 22.16 or newer. Every public-format line starts with `[Automated cast · Name]`. A single broadcaster identity publishes every part. The four helper accounts and their message banks have separate configuration.

In the local controller, **Messages → Cast rehearsal** lets you enter facts and ask follow-ups in the browser. Rehearsal state stays in that tab. The terminal also accepts newline-delimited JSON from standard input or a file.

```sh
node scripts/cast.mjs <<'EOF'
{"type":"split","label":"North Gate","previous":15.8,"current":14.25}
{"type":"split","label":"South Bend","previous":8,"current":9}
{"type":"question","text":"I meant the earlier one. Was it faster?"}
EOF
```

| Input | Fields | What the cast can discuss |
| --- | --- | --- |
| `score` | `home`, `away`, `homeScore`, `awayScore` | Standings, changes of lead and ties. Scores are nonnegative whole numbers. |
| `split` | `label`, `previous`, `current` | Improvement, loss or no change. Times are seconds. |
| `decision` | `topic`, `optionA`, `optionB`, optional `detail` or paired `caseA`, `caseB` | The two options and the supplied tradeoff. Give a reason for each option for a three-speaker discussion. |
| `note` | `topic`, `detail` | An operator-provided fact in plain English. |
| `question` | `text` | A follow-up about the facts supplied during this session. |

Use broadcaster observations or a trusted game feed for the first four inputs. The cast has no direct video or audio input. Supplied facts can appear verbatim in chat. For live input, pipe a producer that writes new moments as they happen into `node scripts/cast.mjs --live CHANNEL`. A finite input file plays from its first line each time you launch it.

## Audience questions and delivery

Live publishing uses two credentials from one registered Twitch application. Put them in the process environment through your local credential manager.

| Environment variable | Twitch credential |
| --- | --- |
| `TWITCH_CAST_USER_TOKEN` | User access token for the channel owner. Grant `user:write:chat` and `user:bot`. For audience questions also grant `user:read:chat`. |
| `TWITCH_CAST_APP_TOKEN` | App access token for the same client ID, obtained with the client credentials flow. |

The publisher validates the owner's login and both tokens. Its send request uses the owner's ID for both the sender and broadcaster and explicitly requests source-channel-only delivery during Shared Chat. [Twitch chat API](https://dev.twitch.tv/docs/api/reference/chat/#send-chat-message) · [Token setup](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/)

```sh
node scripts/cast.mjs --live YOUR_CHANNEL --audience --input moments.ndjson
```

The live publisher spaces lines by at least five seconds. A rejected or uncertain send stops the session. A viewer can type `!cast who is ahead?` or use Twitch’s Reply button on a labeled cast line. The listener uses the viewer's ID in memory so two people's follow-ups can refer to different moments. With `--audience`, the listener continues after the input file ends. Press Ctrl-C to finish. [Twitch EventSub chat messages](https://dev.twitch.tv/docs/eventsub/eventsub-subscription-types/#channelchatmessage)

## Optional local voice editing

In a terminal rehearsal, add `--model MODEL_NAME` with an installed Ollama model on the same machine to audition alternate wording. The editor receives the draft and up to six recent cast lines over loopback. The cast keeps its speaker order and falls back to the original exchange if the local service is unavailable, changes numeric values or returns invalid output. A model can still misattribute a fact while preserving its numbers. Live mode uses the verified dialogue rules directly. [Ollama structured outputs](https://docs.ollama.com/capabilities/structured-outputs)
