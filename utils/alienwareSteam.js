'use strict';
const crypto = require('crypto');
const box = require('./secretBox');

const ACTIVE = ['queued', 'connecting', 'playing', 'settling'];
const LEASE_MS = 4 * 60000;
const PHASES = ['connecting', 'playing', 'settling', 'completed', 'failed'];
const ERRORS = new Set(['steam_error', 'login_timeout', 'guard_required', 'another_session_playing',
  'not_licensed', 'inventory_unavailable', 'worker_interrupted', 'steam_disconnected',
  'command_deadline', 'invalid_identity', 'lease_lost', 'token_save_failed']);
const error = (message, status=400) => Object.assign(new Error(message), { status, user: true });
const validId = v => typeof v === 'string' && /^[\w:-]{1,180}$/.test(v);
function appIds(value, empty=false) {
  if (!Array.isArray(value) || value.length > 12 || (!empty && !value.length) ||
      value.some(n => !Number.isInteger(n) || n < 1 || n > 2147483647) || new Set(value).size !== value.length)
    throw error('Invalid game selection');
  return value;
}
function inventory(value) {
  if (!Array.isArray(value) || value.length > 1000) throw error('Invalid Steam inventory');
  const seen = new Set();
  return value.map(v => {
    appIds([v.appId]);
    if (seen.has(v.appId) || typeof v.name !== 'string' || v.name.length > 160 ||
        !Number.isInteger(v.minutes) || v.minutes < 0 || v.minutes > 1e8 || typeof v.licensed !== 'boolean')
      throw error('Invalid Steam game');
    seen.add(v.appId);
    return { appId: v.appId, name: v.name, minutes: v.minutes, licensed: v.licensed };
  });
}
function cleanResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw error('Invalid Steam result');
  const out = {};
  for (const key of ['startedAt', 'stoppedAt']) if (value[key]) {
    const d = new Date(value[key]);
    if (!Number.isFinite(+d)) throw error('Invalid Steam result time');
    out[key] = d.toISOString();
  }
  for (const key of ['before', 'after']) if (value[key]) out[key] = inventory(value[key]);
  if (value.licensed) out.licensed = appIds(value.licensed, true);
  return out;
}
function view(row) {
  return { account: row.account, steamID: row.steamID, enabled: row.enabled, gen: row.gen,
    phase: row.phase, command: row.command, result: row.result, recent: row.recent || [],
    inventory: row.inventory || [], inventoryAt: row.inventoryAt, lastSeenAt: row.lastSeenAt,
    lastError: row.lastError || '' };
}
function createService(options={}) {
  const M = options.models || {
    Binding: require('../models/AlienwareSteamBinding'), Account: require('../models/SteamAccount'),
    Boost: require('../models/SteamBoost'), Listing: require('../models/SteamListing'),
    G2g: require('../models/SteamG2gUnit'), Sale: require('../models/SteamSale'), Mail: require('../models/BuyerMailSession'),
  };
  const now = options.now || Date.now;
  const readMail = options.readMail || (request => require('./outlookGraphReader').readMailFor(request));
  async function binding(account, { secrets=false }={}) {
    if (typeof account !== 'string' || !/^[\w-]{1,80}$/.test(account)) throw error('Unknown Alienware account', 404);
    const row = await M.Binding.findOne({ account }).select('+holdTag' + (secrets ? ' +refreshToken' : '')).lean();
    if (!row) throw error('Steam automation is not configured', 404);
    return row;
  }
  async function custody(row) {
    const a = await M.Account.findById(row.steamAccountId).lean();
    if (!row.enabled || !a || a.stage !== 'problem' || a.soldAt || !row.holdTag || !(a.notes || '').includes(row.holdTag))
      throw error('Steam personal hold is not valid', 409);
    const id = row.steamAccountId;
    const conflicts = await Promise.all([
      M.Boost.exists({ steamAccountId: id, state: { $in: ['queued', 'boosting', 'stopping'] } }),
      M.Listing.exists({ accounts: { $elemMatch: { steamAccountId: id, state: { $in: ['listed', 'sold'] } } } }),
      M.G2g.exists({ steamAccountId: id, state: { $in: ['loading', 'listed', 'sold'] } }),
      M.Sale.exists({ 'accounts.steamAccountId': id }),
      M.Mail.exists({ kind: 'steam', steamAccountId: id, revokedAt: null, expiresAt: { $gt: new Date(now()) } }),
    ]);
    if (conflicts.some(Boolean)) throw error('Steam account has another owner or active reservation', 409);
    return a;
  }
  const match = (r, body) => {
    if (r.gen !== body.gen || !r.command || r.command.id !== body.commandId || !validId(body.workerId))
      throw error('Stale Steam command', 409);
  };
  async function phoneStatus(account) { return view(await binding(account)); }
  async function submit(body) {
    const row = await binding(body.account);
    await custody(row);
    if (body.steamID !== row.steamID) throw error('Linked Steam identity does not match the reserved account', 409);
    if (!validId(body.key) || !['inventory', 'license', 'play'].includes(body.kind)) throw error('Invalid Steam command');
    const apps = appIds(body.apps, body.kind === 'inventory');
    const minutes = body.kind === 'play' ? body.minutes : 0;
    if (body.kind === 'play' && (!Number.isInteger(minutes) || minutes < 1 || minutes > 121)) throw error('Invalid session duration');
    if (row.command?.key === body.key || (row.recent || []).some(c => c.key === body.key)) return view(row);
    if (ACTIVE.includes(row.phase)) throw error('Another Steam command is active', 409);
    const command = { id: crypto.randomUUID(), key: body.key, kind: body.kind, apps, minutes,
      createdAt: new Date(now()).toISOString() };
    const previous = row.command ? [{ ...row.command, phase: row.phase, result: row.result }] : [];
    const updated = await M.Binding.findOneAndUpdate({ _id: row._id, gen: row.gen, enabled: true,
      phase: { $nin: ACTIVE }, 'command.id': row.command?.id || { $exists: false } },
    { $set: { command, phase: 'queued', result: null, lastError: '', workerId: '', leaseUntil: null,
      recent: [...(row.recent || []), ...previous].slice(-40) } }, { returnDocument: 'after' }).lean();
    if (!updated) throw error('Steam command changed; refresh before retrying', 409);
    return view(updated);
  }
  async function assignments() {
    const rows = await M.Binding.find({ enabled: true, phase: { $in: ACTIVE } }).select('+holdTag').lean();
    const accounts = [];
    for (const row of rows) {
      try {
        await custody(row);
        if (row.workerId && +new Date(row.leaseUntil) <= now()) {
          await M.Binding.updateOne({ _id:row._id, gen:row.gen, 'command.id':row.command.id,
            phase:{$in:ACTIVE}, workerId:row.workerId, leaseUntil:{$lte:new Date(now())} },
            {$set:{phase:'failed',lastError:'worker_interrupted',leaseUntil:null}});
          continue;
        }
        accounts.push({ account: row.account, steamID: row.steamID, gen: row.gen,
          command: row.command, phase: row.phase, workerId: row.workerId, leaseUntil: row.leaseUntil });
      } catch (_) { /* Omission revokes the worker's lease without releasing custody. */ }
    }
    return { accounts };
  }
  async function claim(body) {
    const row = await binding(body.account, { secrets: true }); match(row, body);
    await custody(row);
    if (!ACTIVE.includes(row.phase)) throw error('Steam command is no longer active', 409);
    if (row.workerId && row.workerId !== body.workerId && +new Date(row.leaseUntil) > now())
      throw error('Steam command is leased to another worker', 409);
    if (row.workerId && row.workerId !== body.workerId && row.phase !== 'queued') {
      await M.Binding.updateOne({ _id: row._id, gen: row.gen, 'command.id': body.commandId, workerId: row.workerId,
        leaseUntil: { $lte: new Date(now()) } }, { $set: { phase: 'failed', lastError: 'worker_interrupted', leaseUntil: null } });
      throw error('Interrupted session needs a fresh inventory check', 409);
    }
    const lease = await M.Binding.findOneAndUpdate({ _id: row._id, gen: row.gen, enabled: true,
      'command.id': body.commandId, phase: { $in: ACTIVE },
      $or: [{ workerId: body.workerId }, { workerId: '' }, { leaseUntil: { $lte: new Date(now()) } }] },
    { $set: { workerId: body.workerId, leaseUntil: new Date(now() + LEASE_MS), lastSeenAt: new Date(now()), phase: 'connecting' } },
    { returnDocument: 'after' }).select('+holdTag +refreshToken').lean();
    if (!lease) throw error('Steam command was claimed by another worker', 409);
    const account = await custody(lease);
    const refreshToken = box.decrypt(lease.refreshToken) || '';
    return { ...view(lease), login: { accountName: account.accountName, refreshToken,
      password: refreshToken ? '' : box.decrypt(account.password) || '' } };
  }
  async function leased(body) {
    const row = await binding(body.account); match(row, body);
    if (row.workerId !== body.workerId || +new Date(row.leaseUntil) <= now()) throw error('Steam worker lease expired', 409);
    await custody(row); return row;
  }
  async function token(body) {
    const row = await leased(body);
    if (body.clear !== true && (typeof body.refreshToken !== 'string' || body.refreshToken.length < 20 || body.refreshToken.length > 4000))
      throw error('Invalid Steam login token');
    await M.Binding.updateOne({ _id: row._id, gen: row.gen, workerId: body.workerId, 'command.id': body.commandId,
      leaseUntil: { $gt: new Date(now()) } }, { $set: { refreshToken: body.clear === true ? '' : box.encrypt(body.refreshToken) } });
    return { saved: true };
  }
  async function guard(body) {
    const row = await leased(body);
    const since = Date.parse(body.since);
    if (!Number.isFinite(since) || Math.abs(now() - since) > 10 * 60000) throw error('Invalid Steam Guard time');
    const account = await M.Account.findById(row.steamAccountId).lean();
    const email = box.decrypt(account.email);
    if (!email || !email.includes('@')) throw error('Steam account has no saved inbox');
    const { messages } = await readMail({ inboxAddress: email, sinceIso: new Date(since - 60000).toISOString(), top: 10, kind: 'steam' });
    const hit = require('./steamBoost')._internal.steamGuardCode(messages, new Date(since).toISOString(),
      Array.isArray(body.exclude) ? body.exclude.slice(0, 20).map(String) : []);
    return hit ? { code: hit.code, messageId: hit.messageId } : { code: null };
  }
  async function report(body) {
    const row = await leased(body);
    if (!PHASES.includes(body.phase) || (body.error && !ERRORS.has(body.error))) throw error('Invalid Steam worker status');
    if (!ACTIVE.includes(row.phase)) return view(row);
    const done = ['completed', 'failed'].includes(body.phase);
    const set = { phase: body.phase, lastSeenAt: new Date(now()), lastError: body.error || '',
      leaseUntil: new Date(now() + LEASE_MS) };
    if (body.inventory) { set.inventory = inventory(body.inventory); set.inventoryAt = new Date(now()); }
    if (body.result) set.result = cleanResult(body.result);
    if (done && !body.result) throw error('Finished command needs a result');
    const updated = await M.Binding.findOneAndUpdate({ _id: row._id, gen: row.gen, workerId: body.workerId,
      'command.id': body.commandId, phase: { $in: ACTIVE }, leaseUntil: { $gt: new Date(now()) } },
    { $set: set }, { returnDocument: 'after' }).lean();
    if (!updated) throw error('Steam command changed before report', 409);
    return view(updated);
  }
  return { phoneStatus, submit, assignments, claim, token, guard, report, custody };
}
module.exports = { createService, inventory, cleanResult, view, ACTIVE, LEASE_MS };
