const http = require('http'), fs = require('fs'), path = require('path');
const files = {
  '/': path.join(__dirname, 'instagram-signup-driver.html'),
  '/driver-test.js': path.join(__dirname, 'instagram-signup-driver.js'),
  '/flow.js': path.resolve(__dirname, '../../extension/instagram-signup/flow.js'),
};
http.createServer((req, res) => {
  const file = files[req.url];
  if (!file) {res.writeHead(404); res.end(); return;}
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', file.endsWith('.html') ? 'text/html' : 'text/javascript');
  res.end(fs.readFileSync(file));
}).listen(4194, '127.0.0.1', () => console.log('Open http://127.0.0.1:4194/ for native DOM fixture checks. No external signup or mailbox calls.'));
