const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function requestCodeResend(page, sleep = pause) {
  const location = new URL(page.url());
  if (location.protocol !== 'https:' || location.hostname !== 'www.instagram.com' || location.pathname !== '/accounts/emailsignup/')
    return {entryClicked:false,reason:'page-changed'};
  async function click(pattern, dialogOnly = false) {
    const handle = await page.evaluateHandle(({pattern,dialogOnly}) => {
      const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
      const scope = dialogOnly ? [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],[role="menu"]')].find(visible) : document;
      if (!scope) return null;
      return [...scope.querySelectorAll('button,[role="button"],a')].find(el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true' &&
        new RegExp(pattern,'i').test((el.innerText || el.getAttribute('aria-label') || '').trim())) || null;
    }, {pattern,dialogOnly});
    try {
      const element = handle.asElement();
      if (!element) return null;
      const label = await element.evaluate(el => (el.innerText || el.getAttribute('aria-label') || '').trim());
      await element.scrollIntoViewIfNeeded({timeout:3000});
      // Do not retry an uncertain click: it may already have sent the request.
      await element.click({timeout:5000,delay:70});
      return label;
    } finally {await handle.dispose();}
  }
  const entry = await click("^(?:I (?:didn['’]t|did not) (?:get|receive) (?:the )?code|resend(?: (?:the )?code)?|send (?:a |another )?code(?: again)?)$");
  if (!entry) return {entryClicked:false,reason:'control-unavailable'};
  await sleep(1200);
  let confirmation = null;
  if (/^I /i.test(entry)) {
    // Some versions open a menu first. Only a visible menu/dialog can justify
    // a second click; a renamed button on the original form is not retried.
    for (let check=0;check<5 && !confirmation;check++) {
      confirmation = await click('^(?:resend(?: (?:the )?(?:(?:confirmation|verification|security) )?(?:email|code))?|send (?:a |another )?(?:(?:confirmation|verification|security) )?(?:email|code)(?: again)?)$',true);
      if (!confirmation && check<4) await sleep(600);
    }
    if (confirmation) await sleep(1200);
  }
  return {entryClicked:true,confirmationClicked:!!confirmation,reason:'clicked'};
}

async function pollWithOneResend({mail,identity,page,resend=requestCodeResend,onResend=async()=>{}}) {
  const first = await mail.pollCode(identity,{timeout:30000});
  if (first) return {code:first,resendAttempted:false};
  // The attempt is persisted before interacting, even if the click later fails.
  await onResend({attempted:true});
  const evidence = await resend(page);
  await onResend({attempted:true,...evidence});
  if (!evidence.entryClicked) return {code:null,resendAttempted:true,evidence};
  const code = await mail.pollCode(identity,{timeout:120000});
  return {code:code||null,resendAttempted:true,evidence};
}

module.exports = {requestCodeResend,pollWithOneResend};
