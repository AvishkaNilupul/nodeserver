const axios = require('axios');

function confirmationCode(messages, since, now = Date.now()) {
  const cutoff = Math.max(Date.parse(since), now - 20 * 60 * 1000);
  if (!Number.isFinite(cutoff)) return null;
  const fresh = [...(messages || [])].filter(message => {
    const sender = message.from?.emailAddress?.address || '';
    const received = Date.parse(message.receivedDateTime);
    return /^[^@]+@(?:mail\.)?instagram\.com$/i.test(sender) && received >= cutoff && received <= now + 60000 &&
      !/reset|password|log.?in|suspicious|two.factor/i.test(message.subject || '') &&
      /confirm|verif|instagram code/i.test(message.subject || '');
  }).sort((a, b) => Date.parse(b.receivedDateTime) - Date.parse(a.receivedDateTime));
  for (const message of fresh) {
    const body = typeof message.body === 'string' ? message.body : message.body?.content || '';
    const text = [message.subject, message.bodyPreview, body.replace(/<[^>]*>/g, ' ')].join(' ');
    const match = text.match(/\b(\d{6})\b/);
    if (match) return {code: match[1], receivedAt: message.receivedDateTime};
  }
  return null;
}

function createMail(base = 'http://127.0.0.1:3999') {
  const http = axios.create({baseURL: base, timeout: 25000, proxy: false});
  async function authority() {
    const {data} = await http.get('/api/pool/capabilities');
    if (data.authority !== 'cloud') throw Error('Connect the cloud Outlook pool first');
    return data;
  }
  return {
    async status() {
      const capabilities = await authority();
      const {data} = await http.get('/api/accounts');
      return {authority: 'cloud', proxyConfigured: capabilities.proxyConfigured === true,
        inboxes: data.length, eligible: data.filter(account => !account.uses?.instagram &&
          !Object.values(account.uses || {}).some(use => use?.exclusive)).length};
    },
    async reserve() {
      await authority();
      const {data} = await http.post('/api/pool/pick', {for: 'instagram'});
      if (!data.ok || !/^[^@\s]+@[^@\s]+$/.test(data.email || '')) throw Error('No eligible Outlook inbox');
      return data.email;
    },
    async verify(session) {
      const {data} = await http.post('/api/accounts/' + encodeURIComponent(session.email) + '/read?top=15', {});
      if (!data.ok) throw Error('Cloud Outlook could not read the reserved inbox');
      return confirmationCode(data.messages, session.createdAt);
    },
    async complete(session) {
      const {data} = await http.post('/api/pool/release', {email: session.email, for: 'instagram', status: 'ok',
        detail: 'Instagram local creator: email confirmed and matching signed-in profile observed',
        extra: {username: session.username, emailVerified: true}});
      if (!data.ok) throw Error('Cloud mail finalization pending');
    },
  };
}

module.exports = {createMail, confirmationCode};
