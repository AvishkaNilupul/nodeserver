function browserConnectionOptions(networkMode, proxy) {
  if (networkMode === 'direct') {
    if (proxy) throw Error('Direct signup cannot use a proxy');
    return {proxy:undefined,args:['--no-proxy-server']};
  }
  if (!proxy) throw Error('Proxy signup requires its verified proxy');
  return {proxy:{server:`${proxy.scheme}://${proxy.host}:${proxy.port}`,username:proxy.username,password:proxy.password,
    bypass:'localhost,127.0.0.1,::1'},args:[]};
}
async function verifyDirectBrowser(page, identity) {
  const response = await page.goto('https://ipwho.is/',{waitUntil:'domcontentloaded',timeout:30000});
  const observed = await response.json();
  if (!observed.success || observed.ip !== identity.creationLocation?.ip || observed.country_code !== identity.creationLocation?.country)
    throw Error('Direct browser exit did not match the normal connection; Instagram signup was not submitted');
  return {directConnectionVerified:true,browserCountry:observed.country_code};
}
module.exports = {browserConnectionOptions,verifyDirectBrowser};
