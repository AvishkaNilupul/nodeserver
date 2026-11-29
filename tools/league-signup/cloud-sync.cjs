const {spawn} = require('child_process');
const path = require('path');
const os = require('os');
const {CloudSync} = require('../valorant-signup/cloud-sync.cjs');
const {loadCloudTarget} = require('../steam-signup/cloud-sync.cjs');

function payload(session) {
  return {
    version: 1,
    account: {
      localId: session.id,
      accountName: session.username,
      password: session.password,
      email: session.email,
      birthDate: session.birthDate,
      status: session.status,
      requestedCountry: session.requestedCountry,
      proxyCountry: session.creationLocation.country,
      requestedServer: session.requestedServer,
      completedAt: session.completedAt || null,
    },
  };
}

function createUploader({host, remoteRoot, keyFile = path.join(os.homedir(), '.ssh', 'claude_prod_deploy_ed25519'), spawnProcess = spawn}) {
  if (!/^[a-z0-9@.:-]+$/i.test(host || '') || !/^\/[a-z0-9._/-]+$/i.test(remoteRoot || '')) {
    throw Error('Invalid server target');
  }
  return session => new Promise((resolve, reject) => {
    const child = spawnProcess('ssh', [
      '-i', keyFile, '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=2', host,
      "cd '" + remoteRoot + "' && node tools/league-signup/cloud-import.cjs",
    ], {stdio: ['pipe', 'pipe', 'pipe'], timeout: 45000});
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 16384) child.kill();
    });
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {});
    child.on('error', () => reject(Error('Site upload unavailable')));
    child.on('close', code => {
      try {
        const data = JSON.parse(output.trim());
        if (code !== 0 || !data.success || data.localId !== session.id || !data.cloudId) throw Error();
        resolve(data);
      } catch {
        reject(Error('Site upload unavailable'));
      }
    });
    child.stdin.end(JSON.stringify(payload(session)));
  });
}

module.exports = {CloudSync, createUploader, loadCloudTarget, payload};
