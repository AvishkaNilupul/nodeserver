# Alienware Steam worker

Runs bounded Steam sessions for explicitly held personal Alienware bindings.
The phone enrolls native quests and verifies rewards; this worker reports only
Steam ownership and actual minutes. It never submits quest completion results.

Build on the farm with its existing `steam-booster:7834ba7` image:

```sh
docker build -t alienware-steam:current workers/alienware-steam
docker run -d --name alienware-steam --restart=unless-stopped \
  --network=host --memory=384m --cpus=0.5 \
  --env-file /private/path/alienware-steam.env alienware-steam:current
```

Reuse the established loopback SSH API URL and worker token (`BOOST_API_URL`,
`STEAM_BOOST_WORKER_TOKEN`); do not expose its listener publicly. The worker
refuses non-loopback URLs. Mongo stores encrypted tokens and bounded command
journals. A new worker ID cannot replay a session interrupted by a restart.

Bindings start disabled. Before enabling one, reserve its exact unsold Steam
account with a personal hold, obtain the old boost worker's logout acknowledgment,
connect it through normal Steam OpenID, and make profile/game details/playtime
public. The phone's private `steam-automation.json` is `{ "account": "ACCOUNT",
"enabled": true }`; it also uses the existing scoped `server-sync.json`.

Stop only this container to pause sessions. Disable the binding to revoke its
lease. Preserve the personal account hold and command history during rollback.
