const {waitForMutation}=require('./mutation.cjs');
async function follow(driver,target,enabled,submitted) {
  const page=driver.page;
  await driver.ready();
  await page.goto(`https://www.instagram.com/${target}/`,{waitUntil:'domcontentloaded',timeout:60000});
  await driver.check();
  const following=page.getByRole('button',{name:/^(Following|Requested)(?:\s.*)?$/i}).first();
  const available=page.getByRole('button',{name:/^Follow(?: back)?$/i}).first();
  // The header loads asynchronously; absence during loading is not unfollowed.
  await following.or(available).first().waitFor({state:'visible',timeout:30000});
  const wasFollowing=await following.isVisible();
  if(enabled&&!wasFollowing) {
    const confirmed=waitForMutation(page,'follow');submitted();await available.click();await confirmed;
    await following.waitFor({state:'visible'});
  }
  if(!enabled&&wasFollowing) {
    await following.click();
    const button=page.getByRole('button',{name:/^Unfollow$/i});await button.waitFor({state:'visible'});
    const confirmed=waitForMutation(page,'unfollow');submitted();await button.click();await confirmed;
    await available.waitFor({state:'visible'});
  }
  await driver.check();
  await page.reload({waitUntil:'domcontentloaded',timeout:60000});
  await driver.check();
  await (enabled?following:available).waitFor({state:'visible',timeout:30000});
  return {username:target,following:enabled,verified:true,changed:enabled!==wasFollowing,
    requested:enabled&&/Requested/i.test(await following.innerText())};
}
module.exports={follow};
