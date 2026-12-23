// One document per quest attempt the fleet starts. Append-only — never
// updated after `finishedAt` is written. Meant for operator review of fleet
// behaviour (which accounts advanced, which hit rate limits, which stalled)
// without leaking anything sensitive. No token, no proxy credentials, no raw
// Discord response bodies — only the IP label the request egressed from so we
// can correlate with Pi-host IP rotation.

const mongoose = require("mongoose");

const discordQuestRunLogSchema = new mongoose.Schema(
  {
    accountId: { type: mongoose.Schema.Types.ObjectId, ref: "DiscordTestAccount", required: true, index: true },
    userId: { type: String, required: true, index: true },
    questId: { type: String, required: true, index: true },
    questName: String,
    // One of PLAY_ON_DESKTOP | STREAM_ON_DESKTOP | ACHIEVEMENT_IN_ACTIVITY |
    // WATCH_VIDEO | WATCH_VIDEO_ON_MOBILE | PLAY_ACTIVITY (latter is skipped).
    keyName: String,
    target: Number, // seconds
    startedAt: { type: Date, default: Date.now, index: true },
    finishedAt: Date,
    // "done" when progress reached target; "fail" otherwise; "aborted" when
    // the fleet stopped the run.
    result: { type: String, enum: ["done", "fail", "aborted"], required: true },
    lastProgress: Number, // seconds credited by Discord at stop
    reason: String, // for fail/aborted: short human-readable explanation
    // Transport label, e.g. "local", "proxy:residential.example.com", "pi:pi-1".
    // Set from the `via` field on the first HTTP response; stable across the run.
    ipVia: String,
    // Number of HTTP requests dispatched for this run. Useful to spot stalls
    // (target=60s with 25+ requests → each beat credited less than expected).
    requestCount: { type: Number, default: 0 },
    // At most one transient-error sample per run; keeps the log lean while
    // surfacing the dominant failure mode when something goes wrong.
    lastError: String,
  },
  { timestamps: true, optimisticConcurrency: true },
);

discordQuestRunLogSchema.index({ accountId: 1, questId: 1, startedAt: -1 });

module.exports = mongoose.models.DiscordQuestRunLog
  || mongoose.model("DiscordQuestRunLog", discordQuestRunLogSchema);
