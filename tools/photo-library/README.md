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
a saved created HTTP account. Nothing posts automatically. The durable local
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
