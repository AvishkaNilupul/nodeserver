// Bounded operational timings only. Never persist account IDs, URLs, errors,
// request bodies, exchange codes or credentials supplied by a worker.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const STATUSES = new Set(['claimed', 'already_owned', 'submitted', 'rate_limited',
  'region_unavailable', 'not_free', 'busy', 'worker_unavailable', 'error',
  'needs_captcha', 'captcha_unsupported', 'captcha_unsolvable', 'session_failed']);

function createMetrics({file, now = Date.now}) {
  function read() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
  }
  const duration = value => Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  function record(event) {
    const entry = {at: new Date(now()).toISOString(),
      workerStatus: STATUSES.has(event.workerStatus) ? event.workerStatus : 'other',
      status: STATUSES.has(event.status) ? event.status : 'other',
      workerMs: duration(event.workerMs), verificationMs: duration(event.verificationMs),
      retryAfterSeconds: Number.isFinite(event.retryAfterSeconds) && event.retryAfterSeconds > 0
        ? event.retryAfterSeconds : null,
      verified: event.verified === true};
    let temporary;
    try {
      const previous = read();
      const samples = Array.isArray(previous.samples) ? previous.samples.slice(-99) : [];
      samples.push(entry);
      temporary = file + '.' + crypto.randomUUID() + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify({samples}) + '\n', {mode: 0o600});
      fs.renameSync(temporary, file);
    } catch {
      if (temporary) { try { fs.unlinkSync(temporary); } catch {} }
      // Diagnostic storage must never interrupt checkout or ownership sync.
    }
    return entry;
  }
  return {record};
}
module.exports = {createMetrics, ...createMetrics({file: path.join(__dirname, '../_epic_claim_metrics.json')})};
