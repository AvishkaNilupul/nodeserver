# Nexon Studio

Run `node tools/nexon-studio/server.cjs` and open `http://127.0.0.1:4133`.

This is the same library and job controller as `/nexon.html` on the admin site. The local server binds only to loopback, rejects foreign Host/Origin headers, and forwards a fixed set of Nexon operations through the existing private SSH connection configuration. It does not maintain a second Outlook ledger or account database.

Load `extension/nexon-studio` through Chrome Extensions → Load unpacked, enable **Allow in Incognito**, and reload the dashboard. The helper uses only its own dedicated private window and stops for manual reCAPTCHA. Complete the challenge and click Continue in the signup window. No CAPTCHA provider, solver, token interception or automatic challenge retry is used.

Required terms are approved explicitly for each prepared account. Account creation is single-flight on the server. Keep the dashboard open. If the browser is closed mid-attempt, resume the same job. After a registration submission, recovery starts with login rather than repeating signup. Stopping preserves the inbox and history.

The account list excludes passwords and birthdays. View credentials reveals the selected password only, in a dialog that clears on close and closes after 60 seconds. Email verification and fresh login are recorded separately. Game access stays untested until separately verified.

The standalone experiment at `~/projects/nexon-studio` retains its private vault/backup. Its verified account can be imported into this shared library without replaying registration.
