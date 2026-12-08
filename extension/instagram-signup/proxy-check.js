(async () => {
  try {
    const data = JSON.parse(document.querySelector('pre')?.textContent || document.body.innerText);
    if (data.success !== true || !data.ip || !data.country_code) return;
    await chrome.runtime.sendMessage({type: 'proxy-observed', location: {
      ip: data.ip, country: data.country_code, city: data.city, region: data.region,
    }});
  } catch { /* Unassigned IP-check tabs must not modify an active signup. */ }
})();
