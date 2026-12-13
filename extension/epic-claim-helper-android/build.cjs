#!/usr/bin/env node
// Builds the Firefox for Android copy of the Epic Claim Helper from the Chrome
// helper's source, so both run the same claim logic:
//  - every `chrome.` API call becomes `ext.` (compat.js points `ext` at
//    Firefox's `browser` API and stands in for browsingData),
//  - the manifest gets a background page instead of a service worker, a gecko
//    id, and the cookies permission with *.epicgames.com access (for clearing
//    Epic's cookies before each claim).
//  - Android-only phone-visible.js tells the phone bridge while a helper page
//    is on screen (see phone/phone-bridge.cjs).
// The version is the Chrome helper's plus ".<ANDROID_REV>"; bump ANDROID_REV
// when only the Android parts change, so Firefox accepts the update.
// Usage: node build.cjs [chrome-helper-dir]   (default ../epic-claim-helper)
// Output: dist/ and epic-claim-helper-android-<version>.xpi, unsigned: install
// it in Firefox Nightly with xpinstall.signatures.required=false.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ANDROID_REV = 8;
const here = __dirname;
const src = path.resolve(process.argv[2] || path.join(here, '..', 'epic-claim-helper'));
const dist = path.join(here, 'dist');

const manifest = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'));
fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist);

const scripts = new Set([manifest.background.service_worker]);
for (const cs of manifest.content_scripts) cs.js.forEach(f => scripts.add(f));
for (const file of scripts) {
  const code = fs.readFileSync(path.join(src, file), 'utf8');
  let out = code.replace(/\bchrome\.(?=[a-z])/g, 'ext.');
  // Firefox's background page can poll promptly while the phone is awake.
  // The shared in-flight guard still guarantees one poll/job at a time.
  if (file === manifest.background.service_worker) {
    // Some residential routes load checkout after the desktop's two-minute
    // deadline. The phone bridge allows 210 s after pickup, and the server
    // allows 300 s including pickup. Keep every lease bounded and ordered.
    const budgets = 'CHECKOUT_MS=120000,STUCK_MS=130000';
    if (!out.includes(budgets)) throw Error('Android checkout budget patch no longer matches source');
    out = out.replace(budgets, 'CHECKOUT_MS=180000,STUCK_MS=190000');
    const cookies = "await ext.browsingData.removeCookies({origins:['https://www.epicgames.com']});";
    if (!out.includes(cookies)) throw Error('Android cookie/route ordering patch no longer matches source');
    out = out.replace(cookies, cookies + `
  if(job.proxyRoute){
   const route=await claimFetch(c,'/extension/route',{id:job.id,lease:job.lease});
   if(!route.ok){if(route.finished)return;throw Error('Account proxy route was not verified');}
  }`);
    out = out.replace("path==='/extension/otp'?26000:8000", "path==='/extension/otp'?26000:path==='/extension/route'?15000:8000");
    const authorization = "headers:{Authorization:'Bearer '+connection.token,";
    if (!out.includes(authorization)) throw Error('Android route capability patch no longer matches source');
    out = out.replace(authorization, authorization + "'X-Epic-Proxy-Routes':'1',");
    const clearJob = 'finally{await ext.storage.session.remove(CLAIM_JOB);}';
    if (!out.includes(clearJob)) throw Error('Android completed-route patch no longer matches source');
    out = out.replace(clearJob, clearJob + "\n   if(msg.status==='rate_limited')await ext.tabs.update(active.tabId,{url:c.origin+'/connect'}).catch(()=>{});");
    out += '\nsetInterval(pollBrowserClaims, 5000);\n';
    // Once a lease is accepted, setup errors must answer it instead of
    // leaving the bridge waiting for three minutes with no assigned tab.
    const silentCatch = '}catch{}finally{claimPolling=false;}';
    if (!out.includes(silentCatch)) throw Error('Android poll error patch no longer matches source');
    out = out.replace('if(claimPolling)return;claimPolling=true;',
      'if(claimPolling)return;claimPolling=true;let acceptedJob,connection;');
    out = out.replace('const c=data[CLAIM_STATE];', 'const c=data[CLAIM_STATE];connection=c;');
    out = out.replace('if(!job)return;', 'if(!job)return;acceptedJob=job;');
    out = out.replace(silentCatch, `}catch{
      if(acceptedJob&&connection){
        await claimFetch(connection,'/extension/result',{id:acceptedJob.id,lease:acceptedJob.lease,status:'error',error:'Phone could not open the visible claim tab; reopen Epic Claims and continue'}).catch(()=>{});
        await ext.storage.session.remove(CLAIM_JOB).catch(()=>{});
      }
    }finally{claimPolling=false;}`);
  }
  // Keep the assigned job alive while the person completes a visible check.
  // Ending it immediately loses the context needed to click the free checkout.
  if (file === 'epic-claim-checkout.js') {
    out = out.replace('problemSince=0;', 'problemSince=0,challengeSeen=false,withdrawalAccepted=false;');
    const immediate = "if(/one more step|please complete a security check/i.test(text))return report('needs_captcha','Complete the visible security check in the claim tab');";
    if (!out.includes(immediate)) throw Error('Android security-check patch no longer matches source');
    out = out.replace(immediate, "if(/one more step|please complete a security check/i.test(text)){challengeSeen=true;return;}");
    out = out.replace("report('error',(clicked?", "report(challengeSeen?'needs_captcha':'error',(clicked?");
    // EU free orders show a separate statutory withdrawal notice after the
    // already-verified Add to library click. Keep the same job/account/offer
    // checks and require an explicitly zero total before accepting it.
    const clickedBlock = '  if(clicked){';
    if (!out.includes(clickedBlock)) throw Error('Android withdrawal patch no longer matches source');
    out = out.replace(clickedBlock, clickedBlock + `
   if(!withdrawalAccepted&&/right of withdrawal information/i.test(text)){
    const amounts=[...text.matchAll(/(?:[$€£¥₽₹₩₺₴₫]|\\b[A-Z]{3})\\s*(\\d+(?:[.,]\\d+)?)/g)].map(m=>Number(m[1].replace(',','.')));
    const accept=[...document.querySelectorAll('button')].find(b=>/^I accept$/i.test(b.innerText.trim())&&visible(b)&&!b.disabled);
    if(text.includes(job.displayName)&&/this is free/i.test(text)&&amounts.length&&amounts.every(n=>n===0)&&accept){
     withdrawalAccepted=true;accept.click();return;
    }
   }
`);

  }
  if (/\bchrome\.[a-z]/.test(out)) throw Error(file + ': chrome. call left after rewrite');
  fs.writeFileSync(path.join(dist, file), out);
}
for (const file of ['compat.js', 'phone-visible.js']) fs.copyFileSync(path.join(here, file), path.join(dist, file));
fs.copyFileSync(path.join(here, 'phone/phone-awake.js'), path.join(dist, 'phone-awake.js'));

manifest.name += ' (Android)';
manifest.version += '.' + ANDROID_REV;
manifest.background = { scripts: ['compat.js', manifest.background.service_worker] };
manifest.permissions = manifest.permissions.filter(p => p !== 'browsingData').concat('cookies');
manifest.host_permissions = [...new Set([...manifest.host_permissions, 'https://*.epicgames.com/*'])];
// Page-world scripts never see extension APIs, so they get no shim.
for (const cs of manifest.content_scripts) if (cs.world !== 'MAIN') cs.js = ['compat.js', ...cs.js];
manifest.content_scripts.push({
  matches: ['http://127.0.0.1/*', 'https://*.epicgames.com/*'],
  js: ['compat.js', 'phone-awake.js', 'phone-visible.js'],
  run_at: 'document_idle',
});
manifest.browser_specific_settings = {
  gecko: { id: 'epic-claim-helper-android@nodeserver.local', strict_min_version: '128.0' },
  gecko_android: { strict_min_version: '128.0' },
};
fs.writeFileSync(path.join(dist, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

const xpi = path.join(here, 'epic-claim-helper-android-' + manifest.version + '.xpi');
fs.rmSync(xpi, { force: true });
execFileSync('zip', ['-q', '-X', '-r', xpi, '.'], { cwd: dist });
console.log('built ' + path.basename(xpi) + ' from ' + src);
