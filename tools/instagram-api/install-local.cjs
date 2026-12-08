const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
if (process.platform !== 'darwin') throw Error('Use server.cjs directly on this platform');
const [selected, portArg = '4116'] = process.argv.slice(2);
const port = selected ? Number(portArg) : 4115;
if (!Number.isInteger(port) || port < 1024 || port > 65535 || (selected && [4114,4115].includes(port))) throw Error('Invalid separate test port');
const root = path.join(os.homedir(), 'Library/Application Support/InstagramApiTest');
const account = selected ? require('./account-test.cjs').selectAccount(selected, path.join(os.homedir(), 'Library/Application Support/InstagramAccountGenerator')).account : null;
const label = 'com.avishka.instagram-api-test' + (account ? '.' + account.id : '');
const scope = 'gui/' + process.getuid();
const directory = account ? path.join(root, 'accounts', account.id) : root;
const args = account ? [process.execPath, path.join(__dirname, 'account-test.cjs'), selected, String(port)] : [process.execPath, path.join(__dirname, 'server.cjs')];
fs.mkdirSync(directory, {recursive: true, mode: 0o700});
const agents = path.join(os.homedir(), 'Library/LaunchAgents'); fs.mkdirSync(agents, {recursive: true});
const escape = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const plist = path.join(agents, label + '.plist');
spawnSync('launchctl', ['bootout', scope + '/' + label], {stdio: 'ignore'});
for (const filename of ['stdout.log', 'stderr.log']) {
  const file = path.join(directory, filename); fs.closeSync(fs.openSync(file, 'a', 0o600)); fs.chmodSync(file, 0o600);
}
fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${args.map(arg => '<string>' + escape(arg) + '</string>').join('')}</array>
<key>WorkingDirectory</key><string>${escape(path.resolve(__dirname, '../..'))}</string>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${escape(path.join(directory, 'stdout.log'))}</string>
<key>StandardErrorPath</key><string>${escape(path.join(directory, 'stderr.log'))}</string>
</dict></plist>`, {mode: 0o600});
async function start() {
  let result;
  for (let attempt = 0; attempt < 20; attempt++) {
    result = spawnSync('launchctl', ['bootstrap', scope, plist], {encoding: 'utf8'});
    if (result.status === 0) break;
    // launchd can retain a booted-out job until its browser finishes closing.
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  if (result.status !== 0) throw Error('Could not start Instagram API test: ' + result.stderr.trim());
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/health', {signal: AbortSignal.timeout(1000)});
      if (response.ok && (await response.json()).service === 'instagram-api-test') {
        console.log('Instagram API test installed: http://127.0.0.1:' + port); return;
      }
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw Error('Instagram API test did not become healthy; inspect its private stderr.log');
}
start().catch(error => {console.error(error.message); process.exitCode = 1;});
