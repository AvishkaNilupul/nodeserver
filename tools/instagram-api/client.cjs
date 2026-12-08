const fs = require('fs');
const path = require('path');
const os = require('os');
async function main() {
  const [action, target, text, keyArg] = process.argv.slice(2);
  const dataDir = process.env.INSTAGRAM_API_DATA_DIR || path.join(os.homedir(), 'Library/Application Support/InstagramApiTest');
  const port = Number(process.env.INSTAGRAM_API_PORT || 4115);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid local API port');
  const headers = {authorization: 'Bearer ' + fs.readFileSync(path.join(dataDir, 'api-token'), 'utf8').trim(), 'content-type': 'application/json'};
  let body = {}, key;
  if (action === 'upload') {body = {imageBase64: fs.readFileSync(target).toString('base64'), caption: text || ''}; key = keyArg;}
  else if (action === 'comment') {body = {url: target, text}; key = keyArg;}
  else if (['like','unlike'].includes(action)) {body = action === 'like' && !/^https?:/i.test(target || '') ? {username: target} : {url: target}; key = text;}
  else if (['follow','unfollow'].includes(action)) {body = {username: target}; key = text;}
  else if (action === 'photo') {body={imageBase64:fs.readFileSync(target).toString('base64')};key=text;}
  else if (action === 'remove-photo') {key=target;}
  else if (action === 'set-name') {body={name:target};key=text;}
  else if (action === 'bio') {body = {bio: target}; key = text;}
  else if (action === 'login' && target) {if(!['direct','proxy'].includes(target))throw Error('Use login direct or login proxy');body={network:target};}
  else if (!['capabilities','name','account','profile','login','verify','close','diagnostic','save-session'].includes(action)) throw Error('Actions: capabilities, account, profile, name, set-name TEXT KEY, bio TEXT KEY, photo FILE KEY, remove-photo KEY, login, verify, close, diagnostic, upload FILE CAPTION KEY, comment URL TEXT KEY, like/unlike URL KEY, follow/unfollow USERNAME KEY');
  if (['upload','comment','like','unlike','follow','unfollow','bio','photo','remove-photo','set-name'].includes(action)) {
    if (!key) throw Error('Supply an operation key; reuse it for the same request if the connection fails');
    headers['idempotency-key'] = key;
  }
  const read = ['capabilities','name','account','profile'].includes(action);
  const response = await fetch('http://127.0.0.1:' + port + '/v1/' + (action === 'set-name' ? 'name' : action === 'bio' ? 'profile' : ['photo','remove-photo'].includes(action) ? 'profile-photo' : action), {method: read ? 'GET' : ['bio','set-name'].includes(action) ? 'PATCH' : action === 'remove-photo' ? 'DELETE' : 'POST', headers,
    ...(read ? {} : {body: JSON.stringify(body)})});
  console.log(await response.text()); if (!response.ok) process.exitCode = 1;
}
main().catch(error => {console.error(error.message); process.exitCode = 1;});
