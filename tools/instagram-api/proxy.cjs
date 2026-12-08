const fs=require('fs'),path=require('path');
const {LocalVault}=require('../epic-signup/local-vault.cjs');
const {prepareProxy}=require('../steam-signup/regions.cjs');
function savedProxy(dataDir) {
  const dir=path.join(dataDir,'proxy-settings');
  if(!fs.existsSync(path.join(dir,'accounts.vault')))return null;
  if(!fs.existsSync(path.join(dir,'vault.key')))throw Error('Local proxy encryption key is missing');
  const proxy=new LocalVault(dir).data.proxy;
  if(!proxy||proxy.host!=='rp.scrapegw.com'||proxy.scheme!=='http'||proxy.port!==6060||typeof proxy.username!=='string'||!proxy.username||typeof proxy.password!=='string'||!proxy.password)
    throw Error('Invalid local proxy settings');
  return {scheme:proxy.scheme,host:proxy.host,port:proxy.port,username:proxy.username,password:proxy.password};
}
async function prepareAccountProxy(country,dataDir,prepare=prepareProxy) {
  const local=savedProxy(dataDir);
  const result=await (local?prepare(country,{read:async()=>local}):prepare(country));
  return {...result,configurationSource:local?'account-local-encrypted':'cloud'};
}
async function prepareDirectConnection() {
  const {data}=await require('axios').get('https://ipwho.is/',{proxy:false,timeout:20000,maxRedirects:0});
  if(!data.success||!require('net').isIP(data.ip)||!data.country_code)throw Error('Direct exit verification failed');
  return {networkMode:'direct',configurationSource:'direct-local-network',location:{ip:data.ip,country:data.country_code},expiresAt:new Date(Date.now()+25*60000).toISOString()};
}
module.exports={savedProxy,prepareAccountProxy,prepareDirectConnection};
