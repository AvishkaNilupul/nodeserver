function validateName(value) {
  if (!value || Object.keys(value).length!==1 || typeof value.name!=='string' || !value.name.trim() || value.name.length>64 || /[\x00-\x1f\x7f]/.test(value.name))
    throw Error('Supply a name of 1–64 characters');
  return {name:value.name.trim()};
}
async function nameEditor(driver, run) {
  await driver.ready();
  const page=await driver.context.newPage();
  try {
    await page.goto('https://accountscenter.instagram.com/',{waitUntil:'domcontentloaded',timeout:60000});
    await page.locator('a[href="/account_overview/"]').click({timeout:30000});
    await page.getByRole('link',{name:driver.account.username+' Instagram',exact:true}).click({timeout:30000});
    await page.getByRole('link',{name:'Name',exact:true}).click({timeout:30000});
    const field=page.locator('input[type="text"]:visible');
    await field.first().waitFor({state:'visible',timeout:30000});
    if (await field.count()!==1) throw Error('Cannot identify a unique display-name editor');
    return await run(page,field);
  }finally{await page.close();}
}
async function readName(driver) {
  return nameEditor(driver,async(_page,field)=>({name:await field.inputValue(),editable:true,changeLimit:'Twice within 14 days'}));
}
async function updateName(driver,input,submitted) {
  const {name}=validateName(input);
  const result=await nameEditor(driver,async(page,field)=>{
    if (await field.inputValue()===name) return {name,changed:false};
    await field.fill(name);
    const done=page.getByRole('button',{name:'Done',exact:true});
    await done.waitFor({state:'visible'});
    if (!await done.isEnabled()) throw Error('Instagram does not currently allow this name change');
    submitted();await done.click();
    // Let the server save complete before reopening a fresh editor below.
    await field.waitFor({state:'hidden',timeout:20000});
    return {name,changed:true};
  });
  const persisted=await readName(driver);
  if(persisted.name!==name) throw Error('Name was submitted but the fresh editor does not confirm it');
  return {...result,verified:true,changeLimit:persisted.changeLimit};
}
module.exports={validateName,nameEditor,readName,updateName};
