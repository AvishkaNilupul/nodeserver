const axios = require('axios');
const expiredGrant = value => /AADSTS(?:70000|700082|700084|50173)/i.test(String(value || '')) && /expired|revoked|sign in again/i.test(String(value || ''));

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
      const mayShare = Array.isArray(capabilities.sharedPurposes) && capabilities.sharedPurposes.includes('instagram');
      return {authority: 'cloud', proxyConfigured: capabilities.proxyConfigured === true,
        inboxes: data.length, eligible: data.filter(account => !account.uses?.instagram &&
          (mayShare || !Object.values(account.uses || {}).some(use => use?.exclusive))).length};
    },
    async reserve() {
      await authority();
      const rejected = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        const {data} = await http.post('/api/pool/pick', {for: 'instagram'});
        if (!data.ok || !/^[^@\s]+@[^@\s]+$/.test(data.email || '')) throw Error('No eligible Outlook inbox');
        let read;
        try {({data: read} = await http.post('/api/accounts/' + encodeURIComponent(data.email) + '/read?top=1', {}));}
        catch {throw Object.assign(Error('Reserved inbox preflight could not finish'), {reservedEmail: data.email, mailboxChecks: rejected});}
        if (read.ok) return {email: data.email, rejected};
        if (!expiredGrant(read.error)) throw Object.assign(Error('Cloud Outlook could not verify the reserved inbox'), {reservedEmail: data.email, mailboxChecks: rejected});
        let marked;
        try {({data: marked} = await http.post('/api/pool/release', {email: data.email, for: 'instagram', status: 'fail',
          detail: 'Mailbox preflight rejected an expired Microsoft mail grant before Instagram signup', extra: {mailUnreadable: true, reason: 'expired-mail-grant'}}));}
        catch {throw Object.assign(Error('Mailbox verdict could not be finalized'), {reservedEmail: data.email, mailboxChecks: rejected});}
        if (!marked.ok) throw Object.assign(Error('Could not retain the unavailable mailbox verdict'), {reservedEmail: data.email, mailboxChecks: rejected});
        rejected.push({email: data.email, reason: 'expired-mail-grant', checkedAt: new Date().toISOString()});
      }
      throw Object.assign(Error('Three Outlook inboxes failed mailbox preflight; stop and reconcile their mail grants'), {mailboxChecks: rejected});
    },
    async verify(session) {
      const {data} = await http.post('/api/accounts/' + encodeURIComponent(session.email) + '/read?top=15', {});
      if (!data.ok) {
        const error = Error('Cloud Outlook could not read the reserved inbox');
        if (expiredGrant(data.error)) error.code = 'EXPIRED_MAIL_GRANT';
        throw error;
      }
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

module.exports = {createMail, confirmationCode, expiredGrant};
