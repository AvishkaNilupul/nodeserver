const crypto = require('crypto');
const {serverOf, cleanCountry} = require('./regions.cjs');

const terminal = task => ['failed', 'completed'].includes(task.state);
class DurableQueue {
  constructor(vault, {now = Date.now} = {}) {
    this.vault = vault; this.now = now;
    vault.data.workerId ||= crypto.randomUUID();
    vault.data.queueTasks ||= [];
    this.tasks = vault.data.queueTasks;
    vault.save();
  }
  save() { this.vault.save(); }
  current() { return this.tasks.find(task => !terminal(task)); }
  publicState() {
    return {paused: !!this.vault.data.queuePaused, workerId: this.vault.data.workerId,
      tasks: this.tasks.map(({leaseToken, remote, ...task}) => ({...task, remote: !!remote}))};
  }
  mark(task, state, message = '') {
    if (task.state === state && task.message === message) return;
    task.state = state; task.message = message; task.updatedAt = new Date(this.now()).toISOString();
    task.revision = (task.revision || 0) + 1; this.save();
  }
  enqueue({targets, autoSubmit = false, requestKey = crypto.randomUUID(), remote = null}) {
    const prior = this.tasks.filter(task => task.requestKey === requestKey);
    if (prior.length) return prior;
    if (!Array.isArray(targets) || !targets.length || targets.length > 20 ||
        this.tasks.filter(task => !terminal(task)).length + targets.length > 20) throw Error('Queue at most 20 accounts');
    if (typeof autoSubmit !== 'boolean' || !/^[a-z0-9_.:-]{6,128}$/i.test(requestKey)) throw Error('Invalid queue request');
    const clean = targets.map(target => ({requestedServer: serverOf(target.requestedServer).code,
      requestedCountry: cleanCountry(target.requestedCountry)}));
    const time = new Date(this.now()).toISOString();
    const added = clean.map(target => ({id: crypto.randomUUID(), requestKey, ...target, autoSubmit,
      state: 'queued', message: '', createdAt: time, updatedAt: time, revision: 1,
      sessionId: null, leaseToken: crypto.randomBytes(24).toString('base64url'), remote}));
    this.tasks.push(...added); this.vault.data.queuePaused = false; this.save(); return added;
  }
  task(id, leaseToken) {
    const task = this.tasks.find(value => value.id === id);
    if (!task || task.leaseToken !== leaseToken) throw Error('Queue claim does not match');
    return task;
  }
  bind(id, leaseToken, session) {
    const task = this.task(id, leaseToken);
    if (task.state !== 'running' || task.requestedCountry !== session.requestedCountry ||
        task.requestedServer !== session.requestedServer || (task.sessionId && task.sessionId !== session.id)) {
      throw Error('Queue identity does not match');
    }
    task.sessionId = session.id; task.revision = (task.revision || 0) + 1; this.save(); return task;
  }
  bySession(id) { return this.tasks.find(task => task.sessionId === id); }
  stage(session) {
    const task = this.bySession(session.id); if (!task || terminal(task)) return;
    if (['challenge', 'needs-action', 'failed'].includes(session.stage) ||
        (!task.autoSubmit && !['reserved', 'submitted'].includes(session.stage)) || session.stage === 'terms') {
      this.mark(task, 'waiting-for-user', 'Open the signup window and complete its required action.');
    }
  }
  complete(session) {
    const task = this.bySession(session.id); if (!task || terminal(task)) return;
    const saved = this.vault.data.accounts.find(account => account.id === task.sessionId && account.username === session.username);
    if (session.status !== 'created' || !session.completedAt || !saved || saved.status !== 'created' || session.mailPending) {
      this.mark(task, 'waiting-for-user', 'Account saving or mail finalization needs attention.'); return;
    }
    task.completedAt = session.completedAt; this.mark(task, 'completed', 'Signup saved. League game setup still needs verification.');
  }
  resume(session) {
    const task = this.bySession(session.id); if (task && !terminal(task)) {task.autoSubmit = session.autoSubmit; this.mark(task, 'running');}
  }
  pause() { this.vault.data.queuePaused = true; this.save(); }
  continue() {
    if (this.tasks.some(task => task.state === 'waiting-for-user' || task.state === 'running')) throw Error('Resume the current signup first');
    this.vault.data.queuePaused = false; this.save();
  }
  poll({busy = false, lastError = false} = {}) {
    let task = this.current();
    if (task?.sessionId) {
      const session = this.vault.data.sessions.find(value => value.id === task.sessionId);
      if (session?.status === 'created') this.complete(session);
      else if (session) {
        this.stage(session);
        const check = session.verificationCheck;
        if (!busy || lastError || check?.state === 'read-error' ||
            (check?.state === 'waiting' && this.now() - Date.parse(check.startedAt) >= 300000)) {
          this.mark(task, 'waiting-for-user', 'Resume this reserved signup; its identity and inbox are preserved.');
        }
      } else if (!busy) {
        this.mark(task, task.remote ? 'waiting-for-user' : 'failed', 'Restore the original saved identity before continuing; no replacement inbox was allocated.');
        this.pause();
      }
      task = this.current();
    }
    if (task?.state === 'running' && !task.sessionId && !busy && this.now() - Date.parse(task.startedAt) > 60000) {
      this.mark(task, 'failed', 'Browser startup was interrupted before signup. No automatic retry was made.'); this.pause();
    }
    if (!task || task.state !== 'queued' || busy || this.vault.data.queuePaused) return null;
    const legacyActive = this.vault.data.sessions.some(session => !['created', 'cancelled', 'parked'].includes(session.status));
    if (legacyActive) return null;
    task.startedAt = new Date(this.now()).toISOString(); this.mark(task, 'running');
    return {taskId: task.id, leaseToken: task.leaseToken, requestedServer: task.requestedServer,
      requestedCountry: task.requestedCountry, autoSubmit: task.autoSubmit};
  }
  failed(id, leaseToken) {
    const task = this.task(id, leaseToken); if (terminal(task)) return;
    this.mark(task, task.sessionId ? 'waiting-for-user' : 'failed', 'Browser worker needs attention. Open the creator to review.');
    this.pause();
  }
}
module.exports = {DurableQueue, terminal};
