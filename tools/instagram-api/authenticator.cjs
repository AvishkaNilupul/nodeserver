const crypto=require('crypto'),fs=require('fs'),path=require('path');
const {LocalVault}=require('../epic-signup/local-vault.cjs');
function secretBytes(secret){
 if(typeof secret!=='string')throw Error('Invalid authenticator key');
 const value=secret.toUpperCase().replace(/[\s-]/g,'').replace(/=+$/,'');
 if(!/^[A-Z2-7]{16,128}$/.test(value))throw Error('Invalid authenticator key');
 let bits=0,buffer=0;const bytes=[];for(const c of value){buffer=(buffer<<5)|'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c);bits+=5;if(bits>=8){bits-=8;bytes.push((buffer>>>bits)&255)}}
 if(bits&&(buffer&((1<<bits)-1)))throw Error('Invalid authenticator key padding');
 return Buffer.from(bytes);
}
function hotp(secret,counter,{digits=6,algorithm='sha1'}={}){
 if(![6,8].includes(digits)||!['sha1','sha256','sha512'].includes(algorithm)||!Number.isSafeInteger(counter)||counter<0)throw Error('Invalid authenticator parameters');
 const moving=Buffer.alloc(8);moving.writeBigUInt64BE(BigInt(counter));const h=crypto.createHmac(algorithm,secretBytes(secret)).update(moving).digest(),o=h[h.length-1]&15;return String((h.readUInt32BE(o)&0x7fffffff)%10**digits).padStart(digits,'0');
}
function totp(secret,now=Date.now(),options={}){if(!Number.isSafeInteger(now)||now<0)throw Error('Invalid authenticator time');return hotp(secret,Math.floor(now/30000),options)}
class AuthenticatorStore{
 constructor(dataDir,account){this.directory=path.join(dataDir,'authenticator');this.account=account;}
 read(){if(!fs.existsSync(path.join(this.directory,'accounts.vault')))return null;const r=new LocalVault(this.directory).data.accounts[0];if(!r||r.id!==this.account.id||r.username!==this.account.username)throw Error('Authenticator identity mismatch');return r;}
 save(patch){const previous=this.read();const v=new LocalVault(this.directory);v.data.accounts=[{...previous,...patch,id:this.account.id,username:this.account.username,updatedAt:new Date().toISOString()}];v.save();return this.metadata();}
 prepare(secret,remoteAccountId){secretBytes(secret);const previous=this.read();if(previous?.secret&&previous.secret!==secret)throw Error('An authenticator setup is already saved; reconcile it before replacing its key');return this.save({state:'prepared',secret,remoteAccountId,preparedAt:new Date().toISOString()});}
 metadata(){const r=this.read();return {state:r?.state||'not-configured',enabled:r?.state==='enabled',hasSecret:!!r?.secret,recoveryCount:r?.recoveryCodes?.length||0,verifiedAt:r?.verifiedAt||null,encrypted:true};}
 code(now=Date.now()){const r=this.read();if(r?.state!=='enabled'||!r.secret)throw Error('No verified local authenticator is available');return {code:totp(r.secret,now),expiresAt:new Date((Math.floor(now/30000)+1)*30000).toISOString(),serverTime:new Date(now).toISOString()};}
 recovery(){const r=this.read();if(r?.state!=='enabled'||!Array.isArray(r.recoveryCodes))throw Error('Recovery codes are not saved');return [...r.recoveryCodes];}
}
module.exports={secretBytes,hotp,totp,AuthenticatorStore};
