// Current League signup configuration, checked 2026-11-29. These are intended
// destinations. The game client establishes the actual account's League server.
const SERVERS = [
  {code: 'NA1', name: 'North America', country: 'US'},
  {code: 'EUW1', name: 'Europe West', country: 'FR'},
  {code: 'EUN1', name: 'Europe Nordic & East', country: 'PL'},
  {code: 'JP1', name: 'Japan', country: 'JP'},
  {code: 'BR1', name: 'Brazil', country: 'BR'},
  {code: 'LA1', name: 'Latin America North', country: 'MX'},
  {code: 'LA2', name: 'Latin America South', country: 'AR'},
  {code: 'OC1', name: 'Oceania', country: 'AU'},
  {code: 'TR1', name: 'Turkey', country: 'TR'},
  {code: 'RU', name: 'Russia', country: 'RU'},
  {code: 'SG2', name: 'Southeast Asia', country: 'SG'},
  {code: 'TW2', name: 'Taiwan', country: 'TW'},
  {code: 'VN2', name: 'Vietnam', country: 'VN'},
  {code: 'ME1', name: 'Middle East & North Africa', country: 'AE'},
];
const countryCodes = [...new Set(SERVERS.map(server => server.country))];
const countryNames = new Intl.DisplayNames(['en'], {type: 'region'});
const countries = countryCodes.map(code => ({code, name: countryNames.of(code)}));

function serverOf(code) {
  const server = SERVERS.find(value => value.code === code);
  if (!server) throw Error('Choose a supported League server');
  return server;
}

function cleanCountry(code) {
  if (!countryCodes.includes(code)) throw Error('Choose a supported signup country');
  return code;
}

module.exports = {SERVERS, countries, serverOf, cleanCountry};
