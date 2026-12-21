'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createRequire } = require('node:module');
const exec = promisify(execFile);
const HOUR = 3600000;

function delta(value) {
  return Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${value}` : 'baseline';
}

function report(snapshot, recovered = false) {
  const quests = snapshot.dailyQuests || [];
  const completed = quests.filter(q => q.status === 'completed_verified');
  const pending = quests.filter(q => !['already_complete', 'completed_verified'].includes(q.status));
  const lines = [
    `Alienware ARP ${recovered ? 'recovered' : 'daily update'} — ${snapshot.account}`,
    `Redeemable: ${snapshot.redeemableArp} ARP (${delta(snapshot.balanceChange)} since previous check)`,
    `Lifetime: ${snapshot.lifetimeArp} ARP; earned since tracking: ${delta(snapshot.earnedSinceTracking)}`,
    `Login ARP recorded today: ${snapshot.dailyLoginArp ?? 0}; quest/game ARP: ${snapshot.dailyQuestArp ?? 0}`,
    `Streak: day ${snapshot.streakDay}/7; calendar: day ${snapshot.calendarDay}`,
    `Daily quests: ${quests.length - pending.length}/${quests.length} complete; ${completed.length} auto-completed this visit`,
  ];
  if (snapshot.status !== 'daily_rewards_recorded') lines.push('Daily login reward credit is not fully verified.');
  if (pending.length) lines.push('Needs attention: ' + pending.map(q => `${q.title} (${q.status})`).join('; '));
  lines.push(`Checked: ${snapshot.checkedAt}`, `Next phone visit: ${snapshot.nextAttemptAt}`);
  return lines.join('\n');
}

function validate(snapshot, expected) {
  if (!snapshot || typeof snapshot !== 'object') throw new Error('invalid_phone_state');
  if (snapshot.account && snapshot.account !== expected) throw new Error('wrong_phone_account');
  if (!Number.isFinite(Date.parse(snapshot.checkedAt)) || !Number.isFinite(Date.parse(snapshot.nextAttemptAt))) {
    throw new Error('invalid_phone_state');
  }
  if (snapshot.status !== 'failed') {
    if (snapshot.account !== expected || !['daily_rewards_recorded', 'visit_verified_reward_unverified'].includes(snapshot.status)) {
      throw new Error('invalid_phone_state');
    }
    for (const key of ['redeemableArp', 'lifetimeArp', 'streakDay', 'calendarDay']) {
      if (!Number.isInteger(snapshot[key]) || snapshot[key] < 0) throw new Error('invalid_phone_state');
    }
  }
  return snapshot;
}

async function tick(state, { read, send, account, now = Date.now() }) {
  let snapshot;
  let failure;
  try {
    snapshot = validate(await read(), account);
    if (Date.parse(snapshot.checkedAt) > now + 10 * 60000) failure = 'phone_clock_ahead';
    else if (now > Date.parse(snapshot.nextAttemptAt) + HOUR) failure = 'phone_visit_overdue';
    else if (snapshot.status === 'failed') failure = snapshot.error || 'phone_visit_failed';
    state.readFailures = 0;
  } catch {
    state.readFailures = (state.readFailures || 0) + 1;
    if (state.readFailures < 3) return state;
    failure = 'phone_unreachable_or_invalid_state';
  }
  if (failure) {
    if (!state.failureAlerted || state.failureCode !== failure || now - (state.lastFailureSent || 0) >= 6 * HOUR) {
      const sent = await send(`Alienware ARP needs attention — ${account}\n${failure}\nDaily visits or reward checks are not succeeding. The phone will retry; interactive sign-in may be needed.`);
      if (sent) {
        state.failureAlerted = true;
        state.failureCode = failure;
        state.lastFailureSent = now;
      }
    }
    return state;
  }
  if (state.lastReportedCheck !== snapshot.checkedAt || state.failureAlerted) {
    if (await send(report(snapshot, !!state.failureAlerted))) {
      state.lastReportedCheck = snapshot.checkedAt;
      state.failureAlerted = false;
      delete state.failureCode;
    }
  }
  return state;
}

async function main() {
  const appRoot = process.env.ALIENWARE_APP_ROOT || process.cwd();
  const appRequire = createRequire(path.join(appRoot, 'package.json'));
  appRequire('dotenv').config({ path: path.join(appRoot, '.env'), quiet: true });
  const telegram = appRequire('./utils/telegram');
  const account = process.env.ALIENWARE_ACCOUNT;
  if (!account) throw new Error('ALIENWARE_ACCOUNT is required');
  const directory = process.env.ALIENWARE_MONITOR_DIRECTORY || path.join(os.homedir(), '.config/alienware-daily');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const statePath = path.join(directory, 'telegram-state.json');
  let state = {};
  if (fs.existsSync(statePath)) state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const sshArgs = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=8'];
  if (process.env.ALIENWARE_SSH_CONFIG) sshArgs.push('-F', process.env.ALIENWARE_SSH_CONFIG);
  sshArgs.push(process.env.ALIENWARE_PHONE_HOST || 'phone', 'cat alienware-daily/state.json');
  const dependencies = {
    account,
    read: async () => JSON.parse((await exec('ssh', sshArgs, { timeout: 20000, maxBuffer: 100000 })).stdout),
    send: async text => {
      // These are expressly requested reports, delivered through the established
      // recipients and retry transport without the generic alert-noise filter.
      const result = await telegram.sendToChatIds(telegram.getSuperChatIds(), text);
      const ok = !!result && result.sent > 0 && result.failed === 0;
      console.log(JSON.stringify({ at: new Date().toISOString(), telegramSent: ok, sent: result?.sent || 0 }));
      return ok;
    },
  };
  for (;;) {
    try {
      await tick(state, dependencies);
      const temporary = statePath + '.new';
      fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(temporary, statePath);
    } catch {
      console.error('alienware_monitor_cycle_failed');
    }
    if (process.argv.includes('--once')) return;
    await new Promise(resolve => setTimeout(resolve, 5 * 60000));
  }
}

module.exports = { report, validate, tick };
if (require.main === module) main().catch(() => { console.error('alienware_monitor_start_failed'); process.exitCode = 1; });
