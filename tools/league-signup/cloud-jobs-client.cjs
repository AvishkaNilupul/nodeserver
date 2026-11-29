const {spawn} = require('child_process');
const path = require('path');
const os = require('os');

function createJobsRpc({host, remoteRoot, keyFile = path.join(os.homedir(), '.ssh', 'claude_prod_deploy_ed25519'), spawnProcess = spawn}) {
  if (!/^[a-z0-9@.:-]+$/i.test(host || '') || !/^\/[a-z0-9._/-]+$/i.test(remoteRoot || '')) throw Error('Invalid server target');
  return payload => new Promise((resolve, reject) => {
    const child = spawnProcess('ssh', ['-i', keyFile, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2', host,
      "cd '" + remoteRoot + "' && node tools/league-signup/cloud-jobs.cjs"], {stdio: ['pipe', 'pipe', 'pipe'], timeout: 45000});
    let output = '';
    child.stdout.on('data', data => {output += data; if (output.length > 16384) child.kill();});
    child.stderr.on('data', () => {}); child.stdin.on('error', () => {});
    child.on('error', () => reject(Error('Server jobs unavailable')));
    child.on('close', code => {
      try {const data = JSON.parse(output.trim()); if (code !== 0 || !data.success) throw Error(); resolve(data);}
      catch {reject(Error('Server jobs unavailable'));}
    });
    child.stdin.end(JSON.stringify({...payload, version: 1}));
  });
}

class CloudJobs {
  constructor({queue, rpc}) { this.queue = queue; this.rpc = rpc; this.running = false; this.error = ''; }
  async runDue() {
    if (this.running) return; this.running = true;
    const {queue} = this, workerId = queue.vault.data.workerId;
    try {
      for (const task of queue.tasks) {
        if (!task.remote || task.state === 'queued' || task.reportedRevision === task.revision) continue;
        const state = task.state, revision = task.revision;
        const session = queue.vault.data.sessions.find(value => value.id === task.sessionId);
        const message = state === 'completed' ? 'signup-complete' : state === 'failed' ? 'worker-error'
          : state === 'running' ? 'signup-running' : session?.stage === 'challenge' ? 'captcha-required'
            : session?.stage === 'terms' ? 'agreement-required' : session?.verificationCheck ? 'mail-delayed' : 'resume-required';
        const result = await this.rpc({version: 1, action: 'report', workerId, jobId: task.remote.id, leaseToken: task.remote.leaseToken,
          state, localId: task.sessionId || undefined, message});
        if (result.job?.id !== task.remote.id || result.job.state !== state) throw Error('Job report acknowledgement mismatch');
        task.reportedRevision = revision; queue.save();
      }
      const active = queue.vault.data.sessions.some(session => !['created', 'cancelled', 'parked'].includes(session.status));
      if (!queue.current() && !active && !queue.vault.data.queuePaused) {
        const result = await this.rpc({version: 1, action: 'claim', workerId});
        if (result.job) {
          const job = result.job;
          if (!/^[a-z0-9_-]{6,128}$/i.test(job.id || '') || typeof job.leaseToken !== 'string' || job.leaseToken.length < 16 || job.autoSubmit !== false) throw Error('Invalid server job');
          const [task] = queue.enqueue({targets: [job], autoSubmit: false, requestKey: 'cloud:' + job.id, remote: {id: job.id, leaseToken: job.leaseToken}});
          if (job.state === 'waiting-for-user' || job.localId) {
            task.sessionId ||= job.localId || null;
            queue.mark(task, 'waiting-for-user', 'Resume this reserved signup; no new identity will be allocated.');
          }
        }
      }
      this.error = '';
    } catch { this.error = 'Server jobs unavailable; saved local work is preserved.'; }
    finally {this.running = false;}
  }
  start() {this.runDue(); this.timer = setInterval(() => this.runDue(), 15000); this.timer.unref();}
  stop() {clearInterval(this.timer);}
}
module.exports = {createJobsRpc, CloudJobs};
