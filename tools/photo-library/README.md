# Place Photo Library

Separate local app: http://127.0.0.1:4130/ . Start/install on this Mac:

    node tools/photo-library/install-local.cjs

Or run `node tools/photo-library/server.cjs` directly. Uses the repository's
existing Express, Axios and Sharp dependencies. No paid proxy or API key is used.

Search Wikimedia Commons, preview photographs, save favourites, download a
normalized JPEG, and optionally select one existing Instagram Studio account for
manual publication. Files and metadata live privately in
`~/Library/Application Support/PlacePhotoLibrary/`. The app's local LaunchAgent is
`com.avishka.place-photo-library`; Instagram Studio remains a separate service.
A sidebar link in Studio opens the library in another tab.

Search accepts JPEG bitmap images large enough for a useful preview and filters
for public-domain, CC0, CC BY and CC BY-SA license labels. This filter cannot
independently guarantee that every file is a photograph or that uploader-supplied
rights metadata is correct. Every detail view links the original Commons file.
Source, photographer and license are retained; published captions append credit,
license link and resizing disclosure. Review a photo's source before publishing.
Commons license requirements: https://commons.wikimedia.org/wiki/Commons:Reusing_content_outside_Wikimedia

Remote image retrieval is restricted to Wikimedia image hosts, with no redirects
or arbitrary client-supplied URLs. Cookies/Instagram credentials are never sent to
Wikimedia or stored in the photo library. Local APIs check host, origin and a
session token; saved images are fetched as authenticated blobs. Root HTML contains
the local token so the UI can use these APIs, as in the existing local Studio.

Publication goes through the existing authenticated Studio action route, requiring
a saved created HTTP account. Manual publication requires a deliberate click. Automatic publication runs only when
the owner enables Auto posting. The durable local
operation key and content hash prevent duplicate submissions; unresolved writes
block further publications for that account until checked in Instagram Studio.
Identical completed content returns its existing result. No automatic retry is made
after an ambiguous publish result. Restarted in-flight writes become uncertain.

Live verification used Commons search, one real image save/download, and the
read-only Studio account picker. Publication contract/attribution/deduplication and
uncertain responses were tested against a stub Studio, without a new live post.

## Backup and restore

Keep this tool directory and root npm dependencies for code recovery. Preserve the
private library data folder separately for saved photos and operation history.
Before replacing code, stop only `com.avishka.place-photo-library`; restart it with
the installer after restoring. Do not overwrite the current operation ledger with
an older snapshot after posts have been sent. Earlier Instagram-only frozen
snapshots predate this separate app and do not include it.

## Automatic posting

Owner-selected cadence: one post per account every48–72 hours, with independent
random times. All current and future created HTTP-cookie accounts are included.
The **Auto posting** tab lists next times, last post links, per-account pause and
global pause controls. Enabling schedules first posts48–72 hours ahead; it does
not immediately post to all accounts. The first live enablement covered19 accounts.

The persistent library process checks every minute while this Mac is awake and
Instagram Studio is available. `autopost.json` stores settings, next times and
publication jobs before submission. After long offline/sleep periods, overdue
slots are spread across1–6 hours rather than published as a catch-up batch. Pausing
while a photo is being prepared prevents submission; an already submitted publish
may still finish. Future accounts receive a new48–72-hour first slot on discovery.

Each job picks an unused saved photo or searches Commons for a country/topic
photo, saves it, creates a scene-based English caption from curated variations,
and passes it to the existing credited manual publish route. This does not use a
paid caption model. Captions avoid inventing personal visits. Photographs are not
repeated across recorded library publication operations. Image/source/credit
filters are identical to the manual library.

Unknown or interrupted publication results pause that account without retrying.
**Check result** reconciles the original Studio operation key; verified completion
resumes its next slot, a confirmed failure can be manually resumed, and unresolved
results remain paused. Keep the current `autopost.json` AND `library.json` ledgers
together when backing up. Never restore an old schedule over newer publication
history. Autonomous jobs were tested with a fake clock and mock publisher;
enablement was verified live without forcing an immediate Instagram publication.

## Profile pictures

The Auto posting tab also shows a separate missing-picture queue. Enabling it
checks current created HTTP-cookie accounts and keeps any existing avatar. Only
accounts verified to have no picture receive a different CC0/public-domain place
or nature image; bios are unchanged. A second fresh check immediately before
upload preserves a picture added since the first check. Future-account inclusion
is a separate setting, off by default. This feature has its own pause control.

`profile-pictures.json` stores per-account checks, selected photo, operation key
and verified outcomes. An interrupted or ambiguous update becomes uncertain,
with no automatic second upload. Read/preparation failures remain visible as
needs-attention. Preserve this ledger with the library and Studio journals during
backup/recovery. The underlying HTTP image verification checks the saved avatar.
