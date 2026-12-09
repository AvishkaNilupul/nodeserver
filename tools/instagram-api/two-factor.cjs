const crypto=require('crypto');
const {bootstrap,formTokens}=require('./http-bootstrap.cjs');
const {ActionError}=require('./browser.cjs');
const {AuthenticatorStore,totp}=require('./authenticator.cjs');
// Document IDs and schemas read from Accounts Center's own JavaScript,2026-12-09.
const QUERIES={
 start:['FXAccountsCenterTwoFactorStartRootQuery','28496391756646675'],
 methods:['FXAccountsCenterTwoFactorSelectMethodDialogQuery','27911757155160445'],
 settings:['FXAccountsCenterTwoFactorSettingsDialogQuery','38191003250546188'],
 challenge:['TwoStepVerificationRootQuery','26677319665197312'],
 picker:['TwoStepVerificationChallengePickerDialogQuery','29241240255499179'],
 send:['useTwoStepVerificationSendCodeMutation','27297512486584094'],
 validate:['useTwoFactorLoginValidateCodeMutation','29046425138349150'],
 generate:['useFXSettingsTwoFactorGenerateTOTPKeyMutation','9837172312995248'],
 enable:['useFXSettingsTwoFactorEnableTOTPMutation','29164158613231327'],
 recovery:['FXAccountsCenterTwoFactorRecoveryCodesDialogQuery','29437375332532182'],
 fetchRecovery:['useFXSettingsTwoFactorFetchRecoveryCodesMutation','9467598200005906'],
 createRecovery:['useFXSettingsTwoFactorRegenerateRecoveryCodesMutation','29474597835486914']
};
const stop=(code,message)=>{throw new ActionError(code,message,409)};
function securityCode(messages,since,now=Date.now(),accountUsername){
 if(!Number.isFinite(since)||!Number.isFinite(now))return null;
 for(const m of [...messages||[]].sort((a,b)=>Date.parse(b.receivedDateTime)-Date.parse(a.receivedDateTime))){
  const received=Date.parse(m.receivedDateTime);if(!Number.isFinite(received))continue;
  const sender=m.from?.emailAddress?.address||'',meta=/^noreply@account\.meta\.com$/i.test(sender);
  if((!meta&&!/^[^@]+@(?:mail\.)?instagram\.com$/i.test(sender))||(meta&&!/^authenticate your profile$/i.test(m.subject||''))||Date.parse(m.receivedDateTime)<since-2000||Date.parse(m.receivedDateTime)>now+60000||/reset|suspend|disabled/i.test(m.subject||''))continue;
  const body=typeof m.body==='string'?m.body:m.body?.content||'',text=[m.subject,m.bodyPreview,body.replace(/<[^>]*>/g,' ')].join(' ');if(!/code/i.test(text)||(meta&&accountUsername&&!text.toLowerCase().includes(accountUsername.toLowerCase())))continue;const code=text.match(meta?/\b(\d{8})\b/:/\b(\d{6})\b/)?.[1];if(code)return code;
 }return null;
}
function maskedEmailMatches(email,masked){if(typeof email!=='string'||typeof masked!=='string'||!masked.includes('@'))return false;const parts=masked.split(/\*+/).map(p=>p.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));return new RegExp('^'+parts.join('.*')+'$','i').test(email)}
function findData(value,name){if(!value||typeof value!=='object')return; if(Object.hasOwn(value,name))return value[name];for(const v of Object.values(value)){const found=findData(v,name);if(found!==undefined)return found}}
class TwoFactorManager{
 constructor(driver,{fetcher=fetch,sleep=ms=>new Promise(r=>setTimeout(r,ms)),now=Date.now,mailWaitMs=90000}={}){Object.assign(this,{driver,fetcher,sleep,now,mailWaitMs});this.store=new AuthenticatorStore(driver.dataDir,driver.account);this.accountType='INSTAGRAM';this.device='device_id_fetch_ig_did';}
 async init(){await this.driver.profile();const r=await this.driver.transport.send('https://accountscenter.instagram.com/',{headers:{'Sec-Fetch-Mode':'navigate','Sec-Fetch-Dest':'document','Sec-Fetch-Site':'same-site'}});if(r.status!==200)stop('NEEDS_ACTION','Accounts Center requires verification');const parsed=bootstrap(r.body);this.tokens=formTokens(parsed);this.actorId=parsed.modules.RelayAPIConfigDefaults?.actorID;if(typeof this.actorId!=='string'||this.actorId!==this.driver.viewer.fbid)stop('IDENTITY_UNVERIFIED','Accounts Center mutation actor did not match the selected account');delete this.tokens.__d;this.tokens.__comet_req='24';const start=await this.query('start',{interface:'IG_WEB'});const id=this.driver.viewer.fbid;const identity=start.data?.fxcal_settings?.node?.identities_v2?.find(a=>a.id===id&&a.identity_type==='IG_USER'&&a.platform_info?.type==='INSTAGRAM');if(!identity||identity.profile_identifier!==id)stop('IDENTITY_UNVERIFIED','Authenticator account identity could not be verified');this.id=id;}
 vars(){return {account_id:this.id,account_type:this.accountType,interface:'IG_WEB'}}
 input(fields){return {input:{...fields,actor_id:this.actorId,account_id:this.id,account_type:this.accountType,client_mutation_id:crypto.randomUUID(),fdid:this.device}}}
 async query(kind,variables,{allowChallenge=false}={}){
  const [name,id]=QUERIES[kind],body=new URLSearchParams({...this.tokens,fb_api_caller_class:'RelayModern',fb_api_req_friendly_name:name,variables:JSON.stringify(variables),doc_id:id,server_timestamps:'true'});const r=await this.driver.transport.send('https://accountscenter.instagram.com/api/graphql/',{method:'POST',data:body.toString(),headers:{'Content-Type':'application/x-www-form-urlencoded','Origin':'https://accountscenter.instagram.com','Referer':'https://accountscenter.instagram.com/','X-FB-LSD':this.tokens.lsd,'X-FB-Friendly-Name':name}});
  if(r.status===429)stop('RATE_LIMITED','Instagram rate-limited authenticator setup');if(r.status!==200)stop('NEEDS_ACTION','Instagram stopped authenticator setup');let result;try{result=JSON.parse(r.body.replace(/^for \(;;\);/,''))}catch{stop('PROTOCOL_CHANGED','Instagram returned an unexpected authenticator response')}
  if(result.errors?.length){let challenge;for(const e of result.errors){if(e.code===2136001)try{const c=JSON.parse(e.description.replace(/("account_id"\s*:\s*)(\d+)/g,'$1"$2"'));if(c.challenge_type==='reauth'&&String(c.account_id)===this.id&&c.encrypted_context)challenge=c.encrypted_context}catch{}}
   if(allowChallenge&&challenge){await this.reauthenticate(challenge);return this.query(kind,variables);}
   const error=new ActionError(challenge?'AUTHENTICATOR_VERIFICATION_REQUIRED':'INSTAGRAM_REJECTED',challenge?'Instagram requires additional account verification':'Instagram rejected authenticator setup',409);error.remoteErrorCodes=result.errors.map(e=>e.code).filter(Number.isInteger);throw error;
  }return result;
 }
 async reauthenticate(context){
  const root=await this.query('challenge',{doesRequireTwoFacData:true,encryptedContext:context,isLoginChallenges:false,isPreAuthentication:false}),picker=await this.query('picker',{encryptedContext:context}),available=picker.data?.xfb_two_factor_login_methods?.methods?.filter(m=>m.is_disabled!==true)||[];const local=this.store.read();let method=(local?.state==='enabled'&&local.secret?available.find(m=>m.method==='TOTP'):null)||available.find(m=>m.method==='PASSWORD')||available.find(m=>m.method==='EMAIL');if(!method)stop('AUTHENTICATOR_VERIFICATION_REQUIRED','Instagram requires a verification method unavailable to this local setup');
  let code,masked=method.method_representation||null;
  if(method.method==='TOTP'){code=totp(local.secret,this.now());masked=null;}
  else if(method.method==='PASSWORD'){const key=root.data?.public_key_and_id_for_encryption;if(!key||!this.driver.account.password)stop('AUTHENTICATOR_VERIFICATION_REQUIRED','Instagram requires the account password');code=await require('../instagram-signup/http-signer.cjs').encryptPassword(this.driver.account.password,{...key,version:5});}
  else{const email=this.driver.account.email;if(!maskedEmailMatches(email,masked))stop('AUTHENTICATOR_VERIFICATION_REQUIRED','Instagram verification destination did not match the saved inbox');const since=this.now(),sent=await this.query('send',{challenge:'EMAIL',encryptedContext:context,maskedContactPoint:masked});if(sent.data?.xfb_two_step_verification_send_notification?.is_success!==true)stop('EMAIL_SEND_FAILED','Instagram could not send its confirmation email');
   while(this.now()-since<this.mailWaitMs){let j;try{const r=await this.fetcher('http://127.0.0.1:3999/api/accounts/'+encodeURIComponent(email)+'/read?top=20',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}',signal:AbortSignal.timeout(30000)});j=await r.json();if(!r.ok||!j.ok)stop('MAIL_UNAVAILABLE','The saved verification inbox could not be read')}catch(error){if(error instanceof ActionError)throw error;stop('MAIL_UNAVAILABLE','The saved verification inbox could not be read')}code=securityCode(j.messages,since,this.now(),this.driver.account.username);if(code)break;await this.sleep(5000)}if(!code)stop('EMAIL_CODE_TIMEOUT','Instagram confirmation email did not arrive in time');
  }
  const valid=await this.query('validate',{code:{sensitive_string_value:code},encryptedContext:context,flow:'SECURED_ACTION',maskedContactPoint:['PASSWORD','TOTP'].includes(method.method)?null:masked,method:method.method,next_uri:null,shared_prefs_data:null,trust_this_device:false});if(valid.data?.xfb_two_factor_login_validate_code?.is_code_valid!==true)stop('AUTHENTICATOR_VERIFICATION_REQUIRED','Instagram did not accept the confirmation');
 }
 async status({reauth=false}={}){const r=await this.query('settings',this.vars(),{allowChallenge:reauth}),node=r.data?.fxcal_settings?.node,value=node?.two_factor_data_v2?.is_totp_enabled;if(typeof value!=='boolean')stop('PROTOCOL_CHANGED','Instagram authenticator status was not available');return {enabled:value,node};}
 async recoveryCodes(){
  const extract=p=>{const codes=p?.recovery_codes?.map(c=>typeof c==='string'?c.replace(/\s/g,''):c);if(p?.success!==true||!Array.isArray(codes)||!codes.length||codes.some(c=>typeof c!=='string'||!/^\d{8}$/.test(c)))stop('RECOVERY_UNAVAILABLE','Instagram did not return valid recovery codes');return codes};
  // The native dialog also fetches codes separately when the page query has no list.
  // Existing codes are fetched, never rotated merely because the page query failed.
  let data;try{const r=await this.query('recovery',this.vars(),{allowChallenge:true});data=r.data?.fxcal_settings?.node?.two_factor_data_v2;}catch(error){if(error.code!=='INSTAGRAM_REJECTED'||!error.remoteErrorCodes?.length||!error.remoteErrorCodes.every(c=>c===2993121))throw error}
  if(Array.isArray(data?.recovery_codes_v2)&&data.recovery_codes_v2.length)return extract({success:true,recovery_codes:data.recovery_codes_v2});
  const kind=data?.are_recovery_codes_enabled===false?'createRecovery':'fetchRecovery',out=await this.query(kind,this.input({}),{allowChallenge:kind==='fetchRecovery'});return extract(out.data?.[kind==='fetchRecovery'?'xfb_two_factor_fetch_recovery_codes':'xfb_two_factor_regenerate_recovery_codes']);
 }

 async enable(submitted=()=>{}){
  await this.init();let local=this.store.read();const before=await this.status({reauth:true});
  if(before.enabled){if(local?.state!=='enabled'||!local.secret){if(!local?.secret)this.store.save({state:'external',remoteAccountId:this.id});stop('EXISTING_AUTHENTICATOR','An authenticator is already enabled; its key must not be replaced automatically')}let recoverySaved=true;if(!local.recoveryCodes?.length)try{this.store.save({recoveryCodes:await this.recoveryCodes()})}catch{recoverySaved=false}return {enabled:true,verified:true,changed:false,recoverySaved,...this.store.metadata()};}
  if(['enabling','uncertain'].includes(local?.state))stop('AUTHENTICATOR_UNCERTAIN','Check the previous authenticator operation before another enrollment');
  if(!local?.secret){this.store.save({state:'generating',remoteAccountId:this.id});let generated;try{generated=await this.query('generate',this.input({device_id:this.device}))}catch(error){this.store.save({state:'needs-action',errorCode:error.code||'GENERATE_FAILED'});throw error}const p=generated.data?.xfb_two_factor_generate_totp_key;if(p?.success!==true||!p.totp_key?.key_text)stop('AUTHENTICATOR_KEY_UNAVAILABLE','Instagram did not return an authenticator setup key');this.store.prepare(p.totp_key.key_text,this.id);this.store.save({remoteKeyId:p.totp_key.key_id});local=this.store.read();}
  // Save the key before the security change. The public action journal gets metadata only.
  this.store.save({state:'enabling'});submitted();let result;try{result=await this.query('enable',this.input({device_id:this.device,verification_code:totp(local.secret,this.now())}));if(result.data?.xfb_two_factor_enable_totp?.success!==true)stop('AUTHENTICATOR_ENABLE_FAILED','Instagram did not confirm authenticator activation');const after=await this.status();if(!after.enabled)stop('AUTHENTICATOR_UNCERTAIN','Instagram did not verify authenticator activation');}catch(error){this.store.save({state:'uncertain',errorCode:error.code||'ENABLE_UNCONFIRMED'});throw error}
  this.store.save({state:'enabled',verifiedAt:new Date(this.now()).toISOString(),errorCode:null});let recoverySaved=true;try{this.store.save({recoveryCodes:await this.recoveryCodes()})}catch{recoverySaved=false}await require('./session.cjs').saveSession(this.driver);return {enabled:true,changed:true,verified:true,recoverySaved,...this.store.metadata(),backend:'http'};
 }
}
module.exports={TwoFactorManager,securityCode,maskedEmailMatches,QUERIES,findData};
