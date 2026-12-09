const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {accountDirectory, readSession, accountSession} = require('../instagram-api/session.cjs');
const {validateImage} = require('../instagram-api/image.cjs');
const {validateProfilePatch} = require('../instagram-api/profile.cjs');
const {username} = require('../instagram-api/browser.cjs');
const running = new Set();
function inputError(message) {return Object.assign(Error(message), {input:true});}
function validateAction(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw inputError('Choose an account action');
  const {action, key, network, ...input} = body;
  if (!['check','upload','photo','photo-if-missing','bio','follow','unfollow','follow-status','status','authenticator-enable'].includes(action)) throw inputError('Unknown account action');
  if (action !== 'check' && !/^[A-Za-z0-9_-]{8,100}$/.test(key || '')) throw inputError('A valid operation key is required');
  if (network !== undefined && !['direct','proxy'].includes(network)) throw inputError('Choose direct or proxy networking');
  // Non-mutation reads always use direct. Only profile-picture updates may use
  // proxy; feed posts, bio and follows keep the direct path so other actions
  // match the rhythm of ordinary use rather than the signup proxy exit.
  if (network === 'proxy' && action !== 'photo-if-missing' && action !== 'photo') throw inputError('Proxy routing is only allowed for profile-picture updates');
  const resolvedNetwork = network === 'proxy' ? 'proxy' : 'direct';
  try {
    if (action === 'check' || action === 'status' || action === 'authenticator-enable') {
      if (Object.keys(input).length) throw Error('Unexpected action fields');
      return {action, key, network:resolvedNetwork, input:{}};
    }
    if (action === 'bio') return {action, key, network:resolvedNetwork, input:validateProfilePatch(input)};
    if (action === 'follow' || action === 'unfollow' || action === 'follow-status') {
      if (Object.keys(input).some(k => k !== 'username')) throw Error('Unexpected follow fields');
      return {action, key, network:resolvedNetwork, input:{username:username(input.username)}};
    }
    if (Object.keys(input).some(k => !['imageBase64', ...(action === 'upload' ? ['caption'] : [])].includes(k))) throw Error('Unexpected image fields');
    validateImage(input.imageBase64);
    if (action === 'upload' && (typeof input.caption !== 'string' || input.caption.length > 2200)) throw Error('Caption must be at most 2200 characters');
    return {action, key, network:resolvedNetwork, input:action === 'upload' ? {imageBase64:input.imageBase64, caption:input.caption} : {imageBase64:input.imageBase64}};
  } catch (error) {throw inputError(error.message);}
}
async function performAccountAction(account, body, root, fetcher, temporaryPort) {
  const value = validateAction(body);
  const mutationRoute = {'authenticator-enable':'authenticator-enable',upload:'upload', photo:'profile-photo', 'photo-if-missing':'profile-photo-if-missing', bio:'profile', follow:'follow', unfollow:'unfollow'}[value.action];
  const expectedHash = mutationRoute && crypto.createHash('sha256').update(JSON.stringify({name:mutationRoute,input:value.input,account:account.id})).digest('hex');
  const matches = operation => operation?.account === account.id && operation.key === value.key && operation.hash === expectedHash;
  if (account.status !== 'created') throw inputError('Select a created account');
  if (['follow','unfollow'].includes(value.action) && value.input.username.toLowerCase() === account.username.toLowerCase()) throw inputError('Choose a different account to follow');
  const directory = accountDirectory(account, root), record = readSession(directory, account);
  if (!record || record.backend !== 'http') throw inputError('This account needs a saved HTTP API session');
  if (temporaryPort) record.port = temporaryPort;
  if (!Number.isInteger(record.port) || record.port < 1024 || record.port > 65535 || record.port === 4114) throw Error('Invalid saved API port');
  const token = fs.readFileSync(path.join(directory, 'api-token'), 'utf8').trim();
  async function request(route, method = 'GET', data, key) {
    const response = await fetcher('http://127.0.0.1:' + record.port + '/v1/' + route, {
      method, redirect:'error', headers:{authorization:'Bearer ' + token, 'content-type':'application/json', ...(key ? {'idempotency-key':key} : {})},
      ...(data === undefined ? {} : {body:JSON.stringify(data)}), signal:AbortSignal.timeout(180000)});
    const result = await response.json();
    if (!response.ok && !['failed','uncertain','started','submitted'].includes(result.state))
      throw Object.assign(Error('Account API could not complete this step'), {code:result.code || 'API_UNAVAILABLE'});
    return result;
  }
  const current = await request('account');
  if (current.id !== account.id || current.username !== account.username || current.backend !== 'http') throw Error('Account API identity or backend mismatch');
  if (value.action === 'status') return {operation:await request('operations/' + value.key)};
  if (current.busy) throw Object.assign(Error('This account is already busy'), {code:'BUSY'});
  const networkMode = value.network || 'direct', wantsProxy = networkMode === 'proxy';
  let connectionOwned = false, mutationAttempted = false;
  try {
    // Close any old connection first; every Studio action explicitly chooses its own network.
    await request('close', 'POST', {}); connectionOwned = true;
    const login = await request('login', 'POST', {network:networkMode});
    if (login.result?.username !== account.username || login.result?.backend !== 'http' || login.result?.network !== networkMode || login.result?.proxyUsed !== wantsProxy)
      throw Error((wantsProxy ? 'Proxy' : 'Direct') + ' account identity could not be verified');
    const proof = (await request('diagnostic', 'POST', {})).result;
    if (proof?.backend !== 'http' || proof.network !== networkMode || proof.proxyUsed !== wantsProxy || proof.verifiedIdentity !== account.username || proof.state !== 'ready')
      throw Error('A ' + (wantsProxy ? 'proxy' : 'direct') + ' API connection is required');
    if (value.action === 'check') return {identity:login.result, profile:(await request('profile')).result, session:accountSession(account, root)};
    if (value.action === 'follow-status') return {relationship:(await request('follows/check','POST',value.input)).result};
    mutationAttempted = true;
    const operation = await request(mutationRoute, value.action === 'bio' ? 'PATCH' : 'POST', value.input, value.key);
    if (!matches(operation)) throw Error('Operation does not match the submitted action');
    return {operation};
  } catch (error) {
    // A lost response must never become an automatic second publish.
    if (value.key) {
      const operation = await request('operations/' + value.key).catch(() => null);
      if (matches(operation)) return {operation};
    }
    error.uncertain = mutationAttempted;
    throw error;
  } finally {
    try {if (connectionOwned) await request('close', 'POST', {});} catch { /* Never hide a durable action result behind a close error. */ }
  }
}
async function runAccountAction(account,body,root,fetcher=fetch,options={}) {
  validateAction(body);
  if(account.status!=='created')throw inputError('Select a created account');
  if(running.has(account.id))throw Object.assign(Error('This account is already busy'),{code:'BUSY'});
  const directory=accountDirectory(account,root),record=readSession(directory,account);
  if(!record||record.backend!=='http')throw inputError('This account needs saved HTTP login cookies');
  running.add(account.id);let temporary,result;
  try {
    if(!Number.isInteger(record.port)||record.port<1024||record.port>65535||record.port===4114)
      temporary=await (options.openOnDemand||require('./on-demand-api.cjs').openOnDemandApi)(account,directory);
    result=await performAccountAction(account,body,root,fetcher,temporary?.port);
  } finally {
    try{await temporary?.close();}catch(error){if(!result)throw error;result.connectionCleanupFailed=true;}finally{running.delete(account.id);}
  }
  if(temporary&&result?.session)result.session=accountSession(account,root);
  return result;
}
module.exports = {runAccountAction, validateAction};
