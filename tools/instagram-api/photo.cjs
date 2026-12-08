const fs = require('fs');
const {imageDifference} = require('./image.cjs');
async function editorPhoto(driver) {
  const image = driver.page.getByRole('main').locator('img');
  await image.first().waitFor({state:'visible',timeout:30000});
  if (await image.count() !== 1) throw Error('Cannot identify one profile editor photo');
  const alt = await image.getAttribute('alt'), src = await image.getAttribute('src');
  if (!alt || !src) throw Error('Cannot identify the current profile photo');
  return {isDefault:/^Add a profile photo$/i.test(alt),src};
}
async function photoBytes(driver, info) {
  const response = await driver.context.request.get(info.src, {timeout:30000});
  if (!response.ok()) throw Error('Could not read the current profile photo');
  return response.body();
}
async function updatePhoto(driver, file, submitted) {
  await driver.profile();
  const before = await editorPhoto(driver);
  const expected = fs.readFileSync(file);
  if (!before.isDefault && await imageDifference(expected, await photoBytes(driver,before)) < 8)
    return {changed:false,removed:false,verified:true};
  const choose = () => driver.page.waitForEvent('filechooser',{timeout:5000}).catch(()=>null);
  let waiting = choose();
  await driver.page.getByRole('button',{name:/^Change photo$/i}).click();
  let chooser = await waiting;
  if (!chooser) {
    const upload = driver.page.getByRole('button',{name:/^Upload photo$/i});
    await upload.waitFor({state:'visible'});
    waiting = choose(); await upload.click(); chooser = await waiting;
  }
  if (!chooser) throw Error('Instagram did not open the profile photo picker');
  // Selecting a file submits the native editor immediately.
  const saved = driver.page.waitForResponse(response => {
    if (response.request().method()!=='POST') return false;
    return new URLSearchParams(response.request().postData()||'').get('fb_api_req_friendly_name')==='PolarisUserActionSetProfilePicMutation';
  },{timeout:60000});
  // Keep a rejection handler attached while native file processing is pending.
  saved.catch(()=>{});
  submitted(); await chooser.setFiles(file);
  const response=await saved;
  const result=await response.json();
  if(!response.ok() || result.errors?.length || !result.data?.xig_web_set_profile_picture)
    throw Error('Instagram did not confirm the profile photo save');
  for (let attempt=0;attempt<4;attempt++) {
    await driver.page.reload({waitUntil:'domcontentloaded',timeout:60000});
    await driver.check();
    const after = await editorPhoto(driver);
    if (!after.isDefault && await imageDifference(expected, await photoBytes(driver,after)) < 16)
      return {changed:true,removed:false,verified:true};
    if (attempt<3) await driver.page.waitForTimeout(2000);
  }
  throw Error('Profile photo was submitted but a reloaded editor does not confirm the image');
}
async function removePhoto(driver, submitted) {
  await driver.profile();
  const before = await editorPhoto(driver);
  if (before.isDefault) return {changed:false,removed:true,verified:true};
  await driver.page.getByRole('button',{name:/^Change photo$/i}).click();
  const remove = driver.page.getByRole('button',{name:/^Remove current photo$/i});
  await remove.waitFor({state:'visible'});
  submitted(); await remove.click();
  await driver.page.getByRole('main').locator('img[alt="Add a profile photo"]').waitFor({state:'visible',timeout:60000});
  for(let attempt=0;attempt<4;attempt++) {
    await driver.page.waitForTimeout(1500);
    await driver.page.reload({waitUntil:'domcontentloaded',timeout:60000});
    await driver.check();
    if ((await editorPhoto(driver)).isDefault) return {changed:true,removed:true,verified:true};
  }
  throw Error('Photo removal was submitted but the reloaded editor does not confirm it');
}
module.exports={editorPhoto,photoBytes,updatePhoto,removePhoto};
