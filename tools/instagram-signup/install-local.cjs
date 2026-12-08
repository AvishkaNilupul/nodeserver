const fs = require('fs'), path = require('path'), os = require('os'), {spawnSync} = require('child_process');
if (process.platform !== 'darwin') throw Error('Run node tools/instagram-signup/local-app.cjs on this platform');
const label = 'com.avishka.instagram-account-generator', scope = 'gui/' + process.getuid();
const directory = path.join(os.homedir(), 'Library', 'LaunchAgents');
const data = path.join(os.homedir(), 'Library', 'Application Support', 'InstagramAccountGenerator');
fs.mkdirSync(directory, {recursive: true}); fs.mkdirSync(data, {recursive: true, mode: 0o700});
const xml = value => value.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[c]));
const file = path.join(directory, label + '.plist');
if (spawnSync('launchctl', ['print', scope + '/' + label], {stdio:'ignore'}).status === 0) {
  if (spawnSync('launchctl', ['bootout', scope + '/' + label], {stdio:'inherit'}).status !== 0) throw Error('Could not stop the existing Instagram service');
}
if (fs.existsSync(file)) fs.copyFileSync(file, file + '.backup-' + Date.now());
const node = fs.existsSync('/opt/homebrew/bin/node') ? '/opt/homebrew/bin/node' : process.execPath;
fs.writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(path.join(__dirname,'local-app.cjs'))}</string></array><key>WorkingDirectory</key><string>${xml(path.resolve(__dirname,'../..'))}</string><key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>20</integer><key>StandardOutPath</key><string>${xml(path.join(data,'service.log'))}</string><key>StandardErrorPath</key><string>${xml(path.join(data,'service.log'))}</string></dict></plist>`, {mode: 0o600});
const result = spawnSync('launchctl', ['bootstrap', scope, file], {stdio:'inherit'});
if (result.status !== 0) throw Error('Could not start Instagram Studio');
try {
  const desktop = path.join(os.homedir(), 'Desktop', 'Instagram Studio.webloc');
  if (!fs.existsSync(desktop)) fs.writeFileSync(desktop, '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>URL</key><string>http://127.0.0.1:4114/</string></dict></plist>\n', {flag: 'wx', mode: 0o600});
} catch { /* A missing Desktop does not prevent the service from running. */ }
console.log('Instagram Studio installed at http://127.0.0.1:4114');
