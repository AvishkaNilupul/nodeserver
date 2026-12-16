# Nord capture bridge

Private local build for NordVPN Chrome extension **6.6.0**. The builder accepts
the official signed public CRX3, verifies its developer signature and extension
ID, pins the original worker SHA-256, and adds a narrowly scoped message bridge.
Vendor source and the generated bundle must stay outside this public repository.

The bridge permits only the configured Twitch Capture companion to query
connection metadata or switch to CA, FR, DE, JP, NL, SG, GB, or US. It calls
Nord's existing connection action; Nord continues managing authentication and
proxy settings. No credentials, Redux state, or arbitrary actions are exposed.
Request IDs prevent retries after an uncertain switch. A server-observed changed
exit IP is still required before another account login.

```sh
python3 tools/nord-capture-bridge/build.py \
  --crx /private/path/nord.crx \
  --output /private/path/nord-local-bridge \
  --companion-id YOUR_COMPANION_EXTENSION_ID
```

The output preserves the official extension ID through its public manifest key.
Loading it replaces the installed worker with reviewed local code. It is an
unpacked build: store updates do not update this bridge. Rebuild only after
reviewing and pinning a new upstream version. To roll back, remove the local
build and reinstall the official Nord extension; that may require signing in
again. Never uninstall the signed extension just to resolve a duplicate-ID error
without first checking the browser's replacement behavior.
