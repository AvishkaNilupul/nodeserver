const fs = require('fs');
const path = require('path');
const os = require('os');
const {execFileSync} = require('child_process');
const {LocalVault} = require('../epic-signup/local-vault.cjs');
const {createApp} = require('./server.cjs');
const {generate} = require('../instagram-signup/fingerprint.cjs');

function selectAccount(value, makerDir) {
  if (!/^[A-Za-z0-9_.]{1,30}$/.test(value || '')) throw Error('Specify a saved completed username');
  for (const f of ['accounts.vault', 'vault.key']) if (!fs.existsSync(path.join(makerDir, f))) throw Error('Maker vault is missing');
  const account = new LocalVault(makerDir).data.accounts.find(a => a.username === value && a.status === 'created');
  if (!account?.password) throw Error('No completed account with saved credentials matches');
  if (!/^[A-Za-z0-9-]+$/.test(account.id)) throw Error('Invalid saved account ID');
  const country = account.requestedCountry || account.creationLocation?.country;
  if (!country || (account.creationLocation?.country && country !== account.creationLocation.country)) throw Error('Saved country is missing or inconsistent');
  return {account, country};
}
function prepareProfile(makerDir, dataDir, account) {
  const source = path.join(makerDir, 'profiles', account.id);
  const destination = path.join(dataDir, 'browser');
  if (fs.existsSync(destination)) return;
  if (!fs.existsSync(source)) throw Error('Saved browser profile is missing');
  const commands = execFileSync('ps', ['-axo', 'command'], {encoding: 'utf8'}).split('\n');
  if (commands.some(command => command.includes('--user-data-dir=' + source))) throw Error('The maker profile is currently running; cannot copy it');
  const temporary = destination + '.preparing';
  if (fs.existsSync(temporary)) throw Error('An interrupted profile copy needs inspection');
  fs.mkdirSync(temporary, {mode: 0o700});
  fs.cpSync(source, temporary, {recursive: true, filter: file => !['SingletonLock','SingletonCookie','SingletonSocket','DevToolsActivePort','diagnostic'].includes(path.basename(file))});
  fs.renameSync(temporary, destination);
  fs.chmodSync(destination, 0o700);
}
module.exports = {selectAccount, prepareProfile};
if (require.main === module) {
  const [selected, portArg = '4116'] = process.argv.slice(2);
  const port = Number(portArg);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 4114 || port === 4115) throw Error('Choose a separate local test port');
  const makerDir = path.join(os.homedir(), 'Library/Application Support/InstagramAccountGenerator');
  const {account, country} = selectAccount(selected, makerDir);
  const dataDir = path.join(os.homedir(), 'Library/Application Support/InstagramApiTest/accounts', account.id);
  fs.mkdirSync(dataDir, {recursive: true, mode: 0o700}); fs.chmodSync(dataDir, 0o700);
  const backendFile=path.join(dataDir,'backend.json');
  if(!fs.existsSync(backendFile)||JSON.parse(fs.readFileSync(backendFile,'utf8')).backend!=='http')prepareProfile(makerDir, dataDir, account);
  const {app, driver} = createApp({account, dataDir, port, browserOptions: {browserIdentity: generate(account.id, country)}});
  const server = app.listen(port, '127.0.0.1', () => console.log(JSON.stringify({username: account.username, country, url: 'http://127.0.0.1:' + port, dataDir})));
  module.exports.runtime = {app, driver, server};
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal, async () => {server.close(); await driver.close(); process.exit(0);});
}
