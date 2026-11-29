const fs = require('fs');
const path = require('path');
const os = require('os');
const {spawnSync} = require('child_process');

if (process.platform !== 'darwin') throw Error('Run local-app.cjs directly on this platform');
const home = os.homedir();
const scope = 'gui/' + process.getuid();
const label = 'com.avishka.league-account-generator';
const directory = path.join(home, 'Library', 'LaunchAgents');
const log = path.join(home, 'Library', 'Logs', 'league-local-generator.log');
fs.mkdirSync(directory, {recursive: true});
const xml = value => value.replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
}[character]));
const node = fs.existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : process.execPath;
const file = path.join(directory, label + '.plist');
if (spawnSync('launchctl', ['print', scope + '/' + label], {stdio: 'ignore'}).status === 0) {
  if (spawnSync('launchctl', ['bootout', scope + '/' + label], {stdio: 'inherit'}).status !== 0) {
    throw Error('Could not stop the previous League service');
  }
}
if (fs.existsSync(file)) fs.copyFileSync(file, file + '.backup-' + Date.now());
fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(node)}</string><string>${xml(path.join(__dirname, 'local-app.cjs'))}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(path.resolve(__dirname, '../..'))}</string>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>15</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`);
let loaded = false;
for (let attempt = 0; attempt < 3; attempt++) {
  if (spawnSync('launchctl', ['bootstrap', scope, file], {stdio: 'ignore'}).status === 0) {
    loaded = true;
    break;
  }
  spawnSync('/bin/sleep', ['0.3']);
}
if (!loaded) throw Error('Could not start the League generator. Retry once launchd releases the previous registration.');
console.log('League generator installed at http://127.0.0.1:4112');
