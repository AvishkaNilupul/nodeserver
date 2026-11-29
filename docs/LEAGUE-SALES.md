# League account publishing

League accounts sell through Eldorado's own instant-delivery account vault. The server reconciles publications and sales every 60 seconds. It never creates Riot accounts or initializes the game client in the background.

## Inventory gates

Only free `stock` accounts may publish. Signup, native League initialization, actual Riot residence, actual League server, login and email verification must all be recorded. Intended server and proxy country never establish actual game region.

This publisher supports verified level-1, current/previous Unranked, non-ranked-ready starters with an unfinished tutorial. Tutorial-start status, exact champions, standard cosmetic skins, Blue Essence and Riot Points need an observed inventory check. Standard skin counts exclude free Classic-exclusive base appearances. Unknown numeric values block publication.

Only the 13 server codes represented by Eldorado's current game17 Account taxonomy can publish. RU, KR, PBE and obsolete SEA sections are unavailable here. The DTO contains exactly the 11 required attributes verified on 2026-11-29; there is no Level attribute. Blue Essence and Riot Points use Eldorado's required thousand-unit precision; the description retains the exact observed totals.

The original Outlook password is read privately from `OUTLOOK_POOL_ACCOUNT_FILE`. The inbox must be exclusively recorded for Riot by the central mail pool. Existing League, Valorant, Steam, Epic and buyer-delivery identities are checked for conflicting login, inbox or account ownership. No original mailbox password, refresh token or game password appears in a publication operation, sale row, admin status response or error. Credentials travel only in the encrypted-at-rest account record and Eldorado's account vault.

## Durable publication intent

`LeagueListing.productKey` uniquely identifies an actual server, residence and exact verified product. Additional accounts append to that offer. Untracked own offers for the same server, including empty offers, block a new create.

Every publication has a unique stable request key and operation ID. Each account is reserved by an atomic `stock -> listing` compare-and-set using its observed update version; the operation ID owns that reservation. A listing has one durable active operation. Unique indexes are initialized before publication.

States are `preparing -> prepared -> sending -> confirmed`. A definite rejection returns only that operation's unsubmitted accounts to stock. An interrupted old pre-submission preparation can be rejected by a state/version CAS. A sending or uncertain outcome becomes `unknown` and keeps its accounts reserved. No timeout automatically retries a create, releases credentials or creates a duplicate offer.

Reconciliation identifies an uncertain create through exact game identities in the seller's bounded offer/order reads. Title matching alone never establishes an offer. Every new vault unit must contain the expected game credentials, Outlook login, provider and original password before it becomes `listed`. Definite order details can establish a sold account even when it sold before publication readback. Missing stock or purchase quantity alone never establishes a sale.

Appending freezes an active offer, verifies the pause and reads fresh complete stock. It preserves existing entry IDs and current USD price, title, description and images. It never reinserts entries that have left the vault. Unknown or inconsistent stock blocks rewriting. An owner-paused offer remains paused. A known bad managed delivery entry stays paused for inspection. Non-USD append readback is refused instead of guessing a conversion or overwriting a manual price.

Reconciliation has an expiring operation claim and checks durable listing ownership before any resume. A confirmed operation that still owns its listing after a crash is finalized on the next sweep. An interrupted invalid-vault pause has its own recoverable guard.

## Sales

Sales require the order's exact delivered identities and complete quantity. `LeagueSale.orderId` and the account membership index prevent duplicate order/application and account reuse. A sale ledger write may be replayed to finish account updates after a crash. Sold accounts remain sold after refunds or disputes; those conditions stay visible for inspection. No automatic sold reversal exists.

The ordinary Twitch fulfiller skips tracked League offers because Eldorado delivered the vault entry. Original Outlook credentials are delivered directly; League does not mint temporary buyer-mail-viewer sessions or route Riot messages through the Epic viewer.

## Admin API

All `/api/league/*` routes require superadmin scope and the application's 2FA middleware. Writes use the existing same-origin checks.

- `GET /api/league/accounts`: public inventory metadata and verification blockers.
- `PATCH /api/league/accounts/:id`: scoped observed metadata; changing inventory clears its prior evidence unless a new check is supplied. Publishing, listed and sold identities are locked.
- `GET /api/league/sales`: listing, operation and sale status without credentials.
- `POST /api/league/sales/preview`: validate selected account IDs and a new-offer USD price.
- `POST /api/league/sales/publish`: same fields plus a stable `requestKey`.
- `POST /api/league/sales/sync`: reconcile existing intents and sales.
- `GET/POST /api/league/jobs`: inspect/enqueue bounded Mac-provider jobs. Claims and reports remain on the SSH-only worker protocol.

Focused verification: `node --test tests/leagueSales.test.js tests/leagueAccountRoutes.test.js`. These tests use an isolated MongoDB and fake marketplace, including accepted-but-lost replies, concurrent reservations and reconciliation, wrong mailbox data, manual price preservation, exact order mapping, partial writes and restart recovery. They do not buy a live account.
