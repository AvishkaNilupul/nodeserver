# Nexon account sales

One Eldorado MapleStory Global PC offer in North America (game 120, region 0), USD 1.79 per account. The operator selects up to two existing US accounts per batch. No account creation, gameplay, other marketplaces, new game sessions or automatic price changes. Email verification, a successful fresh Nexon login and exclusive readable mail are required. The listing states that gameplay is untested. Do not infer in-game access from the launcher.

The offer discloses a seven-day Nexon-only mail viewer, with original email set to false. This is limited access. [Eldorado's account guidelines](https://support.eldorado.gg/en/articles/13859407-account-seller-guidelines) require transferable email access. Keep the draft separate from any publication decision. Never expose Microsoft passwords or tokens.

## Delivery contract

- Eldorado delivers the two different passwords on its order page. No chat, duplicate delivery or public credentials. The viewer only accepts matched sold sessions, and only shows post-purchase messages from the exact Nexon sender. Recheck the original exclusive reservation on each read. Canceled sales stay out of inventory.
- Only the main app worker writes to Eldorado. Local Studio uses the same authenticated inventory and queues explicit batches. Never rebuild a partially sold vault. Refill the original offer only after exact sales and an empty remote vault agree. A manual pause stays paused.
- Reserve before sending. Recover an uncertain remote write only by matching the offer and complete stock or exact order details. Never free a missing account or re-send an ambiguous operation. If held, inspect the named seller offer, order entries and session ownership. Do not reset a hold on the basis of quantity alone.
- Dashboard responses exclude passwords, hashes, session IDs and raw upstream errors. Never place a real order to test this code.

Apply tools/outlook-cloud/nexon-delivery.patch to the existing cloud mail dashboard after nexon-pool.patch. This preserves exclusive Nexon reservations even during generic pool resets, releases or Instagram picks. A dedicated job must finalize its own inbox.

On the Listing & sales tab, check selected inboxes before queuing. The one-minute worker checks mailbox access every 15 minutes while listed, pauses if it loses access, renews only verified active offers near expiry, and reconciles matched orders after a pause. A manual resume rechecks access. A sale or cancellation permanently consumes a unit. A buyer arriving before confirmation can retry after the order check.

Run the focused suite with `node --test tests/nexon*.test.js tests/buyerMailViewer.test.js tests/eldorado*.test.js`. It requires the project's MongoDB memory server test dependency. No production settings or marketplace requests are needed.
