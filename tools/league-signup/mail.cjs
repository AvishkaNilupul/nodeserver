const axios = require('axios');
const {createMail: createRiotMail} = require('../valorant-signup/mail.cjs');

function createMail(base = 'http://127.0.0.1:3999') {
  const mail = createRiotMail(base);
  return {
    ...mail,
    async complete(session) {
      const {data} = await axios.post(base + '/api/pool/release', {
        email: session.email,
        for: 'riot',
        status: 'ok',
        detail: 'Created by local League signup extension',
        extra: {
          exclusive: true,
          username: session.username,
          requestedCountry: session.requestedCountry,
          requestedServer: session.requestedServer,
        },
      }, {proxy: false, timeout: 20000});
      if (!data.ok) throw Error('Could not finalize Outlook usage');
    },
  };
}

module.exports = {createMail};
