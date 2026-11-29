const {serverOf, cleanCountry} = require('./regions.cjs');

function validate(payload) {
  const account = payload?.account;
  if (payload?.version !== 1 || !account || !/^[a-z0-9_-]{6,64}$/i.test(account.localId || '') ||
      !/^[a-z0-9_]{3,64}$/i.test(account.accountName || '')) throw Error('Invalid identity');
  if (!['reserved', 'created'].includes(account.status)) throw Error('Invalid signup state');
  if (typeof account.password !== 'string' || !account.password || account.password.length > 256 ||
      account.password.startsWith('enc:')) throw Error('Invalid credential');
  if (typeof account.email !== 'string' || account.email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(account.email)) throw Error('Invalid inbox');
  cleanCountry(account.requestedCountry);
  cleanCountry(account.proxyCountry);
  serverOf(account.requestedServer);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(account.birthDate || '')) throw Error('Invalid birth date');
  const birthDate = new Date(account.birthDate + 'T00:00:00Z');
  if (!Number.isFinite(birthDate.getTime()) || birthDate.toISOString().slice(0, 10) !== account.birthDate) {
    throw Error('Invalid birth date');
  }
  let signedUpAt = null;
  if (account.status === 'created') {
    if (typeof account.completedAt !== 'string' || !account.completedAt) throw Error('Missing completion');
    signedUpAt = new Date(account.completedAt);
    if (!Number.isFinite(signedUpAt.getTime())) throw Error('Missing completion');
  }
  return {
    ...account,
    loginKey: account.accountName.toLowerCase(),
    email: account.email.toLowerCase(),
    signedUpAt,
  };
}

async function importAccount({payload, collection, encrypt, now = () => new Date()}) {
  const account = validate(payload);
  const time = now();
  const identity = {
    localId: account.localId,
    loginKey: account.loginKey,
    requestedCountry: account.requestedCountry,
    requestedServer: account.requestedServer,
  };
  const row = {
    ...identity,
    accountName: account.accountName,
    password: encrypt(account.password),
    email: encrypt(account.email),
    birthDate: encrypt(account.birthDate),
    proxyCountry: account.proxyCountry,
    country: null,
    gameServer: null,
    regionCheckedAt: null,
    regionEvidence: '',
    gameInitialized: false,
    gameInitializedAt: null,
    gameEvidence: '',
    riotId: '',
    puuid: '',
    emailVerified: false,
    loginVerifiedAt: null,
    level: null,
    rank: 'Unknown',
    skinCount: null,
    championCount: null,
    stage: account.status === 'created' ? 'stock' : 'signup_pending',
    signedUpAt: account.signedUpAt,
    importedAt: time,
    notes: '',
    listingId: '',
    listingUrl: '',
    priceUsd: null,
    soldAt: null,
    createdAt: time,
    updatedAt: time,
  };
  try {
    await collection.updateOne({localId: account.localId}, {$setOnInsert: row}, {upsert: true});
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
  if (account.status === 'created') {
    await collection.updateOne({...identity, stage: 'signup_pending'}, {
      $set: {stage: 'stock', signedUpAt: account.signedUpAt, updatedAt: time},
    });
  }
  const saved = await collection.findOne(identity, {projection: {_id: 1, stage: 1}});
  if (!saved) throw Error('Duplicate or mismatched account');
  return {success: true, localId: account.localId, cloudId: String(saved._id), stage: saved.stage};
}

if (require.main === module) {
  const mongoose = require('mongoose');
  (async () => {
    try {
      require('dotenv').config({quiet: true});
      let input = '';
      for await (const chunk of process.stdin) {
        input += chunk;
        if (Buffer.byteLength(input) > 16384) throw Error('Payload too large');
      }
      const payload = JSON.parse(input);
      validate(payload);
      await mongoose.connect(process.env.MONGO_URI, {serverSelectionTimeoutMS: 10000});
      await require('../../models/LeagueAccount').init();
      const result = await importAccount({
        payload,
        collection: mongoose.connection.db.collection('leagueaccounts'),
        encrypt: require('../../utils/secretBox').encrypt,
      });
      console.log(JSON.stringify(result));
    } catch {
      console.log(JSON.stringify({success: false, message: 'League import failed'}));
      process.exitCode = 1;
    } finally {
      await mongoose.disconnect();
    }
  })();
}

module.exports = {validate, importAccount};
