(() => {
  const sandbox=document.getElementById('sandbox'),results=document.getElementById('checks');
  let passed=0;
  const identity={email:'fixture@example.test',password:'fixture-only-password',fullName:'Fixture Studio',username:'fixture.studio_123',birthDate:'2001-04-05',autoSubmit:true};
  const check=(name,condition)=>{if(!condition)throw Error(name);const li=document.createElement('li');li.textContent=name;results.append(li);passed++;};
  function form(custom=false){
    sandbox.innerHTML='<input aria-label="Mobile number or email"><input type="password"><input aria-label="Full name"><input aria-label="Username">'+
      (custom?'': '<select aria-label="Select Month"><option>Month</option><option value="4">April</option></select><select aria-label="Select Day"><option>Day</option><option value="5">5</option></select><select aria-label="Select Year"><option>Year</option><option value="2001">2001</option></select>')+'<button id="submit">Submit</button>';
    if(custom){for(const [label,value]of [['Month','April'],['Day','5'],['Year','2001']]){
      const combo=document.createElement('div');combo.setAttribute('role','combobox');combo.setAttribute('aria-label','Select '+label);combo.textContent=label;
      combo.onclick=()=>{if([...document.querySelectorAll('[role="listbox"]')].some(el=>el.getClientRects().length))return;const list=document.createElement('div');list.setAttribute('role','listbox');const option=document.createElement('div');option.setAttribute('role','option');option.textContent=value;option.onclick=()=>{combo.textContent=label+value;list.remove();};list.append(option);sandbox.append(list);};sandbox.append(combo);
    }}
  }
  try{
    form();let clicks=0;document.getElementById('submit').onclick=()=>clicks++;
    let flow=InstagramSignupFlow.create({document,identity}),step=flow.step(null);
    check('Native fields receive the saved identity and birthday',document.querySelector('input').value===identity.email&&document.querySelector('input[type=password]').value===identity.password&&document.querySelector('select').value==='4');
    check('Signup can retry if the caller could not persist the submitted stage',typeof step.act==='function'&&typeof flow.step(null).act==='function');
    step.act();for(let i=0;i<4;i++)flow.step(null).act?.();check('Repeated ticks submit the signup exactly once',clicks===1);
    form();flow=InstagramSignupFlow.create({document,identity:{...identity,autoSubmit:false}});step=flow.step(null);check('Manual mode fills details without submitting',step.stage==='ready'&&!step.act);
    form();const linkedEmail=sandbox.querySelector('input');linkedEmail.removeAttribute('aria-label');linkedEmail.id='associated-email';const linkedLabel=document.createElement('label');linkedLabel.htmlFor=linkedEmail.id;linkedLabel.textContent='Email address';sandbox.prepend(linkedLabel);flow=InstagramSignupFlow.create({document,identity:{...identity,autoSubmit:false}});flow.step(null);check('Associated HTML labels identify the email field',linkedEmail.value===identity.email);
    form();const ariaEmail=sandbox.querySelector('input');ariaEmail.removeAttribute('aria-label');ariaEmail.setAttribute('aria-labelledby','email-label');const ariaLabel=document.createElement('span');ariaLabel.id='email-label';ariaLabel.textContent='Mobile number or email';sandbox.prepend(ariaLabel);flow=InstagramSignupFlow.create({document,identity:{...identity,autoSubmit:false}});flow.step(null);check('ARIA-labelledby controls receive the same saved identity',ariaEmail.value===identity.email);
    form(true);flow=InstagramSignupFlow.create({document,identity});for(let i=0;i<12;i++){step=flow.step(null);if(step.act)break;}
    check('Custom comboboxes handle joined floating labels and selected values',typeof step.act==='function'&&[...document.querySelectorAll('[role=combobox]')].map(el=>el.textContent).join('|')==='MonthApril|Day5|Year2001');
    form(true);const hiddenList=document.createElement('div');hiddenList.setAttribute('role','listbox');hiddenList.style.display='none';hiddenList.textContent='JanuaryFebruaryMarch';sandbox.append(hiddenList);flow=InstagramSignupFlow.create({document,identity});for(let i=0;i<12;i++){step=flow.step(null);if(step.act)break;}check('Hidden pre-mounted lists do not block birthday selection',typeof step.act==='function');
    sandbox.innerHTML='<h2>Enter the confirmation code</h2><input aria-label="Confirmation code"><button>Continue</button>';let confirmations=0;sandbox.querySelector('button').onclick=()=>confirmations++;
    flow=InstagramSignupFlow.create({document,identity});check('Confirmation waits for mail before advancing',flow.step(null).poll===true);
    step=flow.step('002971');check('Leading-zero confirmation code is preserved',sandbox.querySelector('input').value==='002971');
    check('A failed stage-save does not consume the confirmation click',typeof flow.step('002971').act==='function');
    step.act();for(let i=0;i<3;i++)flow.step('002971').act?.();check('The same mail code is submitted only once',confirmations===1);
    history.replaceState(null,'','/fixture.studio_123/');sandbox.innerHTML='<a href="/fixture.studio_123/">My profile</a><a href="/accounts/edit/">Edit profile</a>';
    check('A matching own profile after confirmation is completion evidence',flow.step(null).stage==='created');
    flow=InstagramSignupFlow.create({document,identity});check('A matching profile without a verified signup is not sufficient',flow.step(null).stage!=='created');
    sandbox.innerHTML='<p>Confirm you’re a real person with a video selfie</p>';history.replaceState(null,'','/challenge/');check('Identity checks pause the driver',flow.step(null).stage==='challenge');
    history.replaceState(null,'','/');document.getElementById('result').textContent=passed+' native DOM checks passed';
    sandbox.innerHTML='<p>Fixture checks complete. No account created and no mailbox reserved.</p>';
  }catch(error){document.getElementById('result').textContent='FAILED: '+error.message;document.getElementById('result').style.color='#ff879b';}
})();
