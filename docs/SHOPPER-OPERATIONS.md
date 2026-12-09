# Payment operations and recovery

Mulch’s existing Render dashboard process monitors saved fee, Shopify order and completion-job records. The merchant’s **Settings → Payments → Payment operations** panel shows the selected paid-owned store’s incidents. It uses database reads, not provider calls or payment actions. Each refresh rechecks the store’s active access before returning data.

## Monitoring and notification delivery

The dashboard refreshes once a minute while visible and preserves its previous snapshot if a refresh fails. A failed refresh is labeled stale. Missing tables, schema versions or database access produce an unavailable status rather than an empty healthy result.

The production application also checks saved records in its existing process and writes changed incident counts to Render application logs under `mulch_shopper_attention`. This does not require another paid service. These are log alerts, not email, SMS or a guaranteed external paging service. An outage of the application itself requires separate external uptime monitoring.

The background observer rotates through at most five stores each minute from the first 25 stores ordered by UUID. Stores outside that bounded set are not covered by log alerts; their own dashboard status still works. Extending background coverage is required before the merchant fleet exceeds this limit.

Counts cover fee review holds, unverified fee collection, Shopify order review, captured payments without a recorded order, terminal completion review and overdue completion jobs. A payment can appear in more than one category. The incident list is bounded; the panel reports truncation. Safe IDs and fixed explanations are displayed, not buyer data, card details, provider bodies or credentials. Read the selected store’s current snapshot before acting on a log entry.

Missing orders and absent collected-fee evidence appear after a capture is 15 minutes old. Pending jobs require both an update and due time more than five minutes old. Running jobs require an update more than five minutes old and an expired lease. Future retries and active leases are excluded.

The log observer’s deduplication is in memory. A process restart can repeat the same warning. Logging never marks an incident resolved, extends a paid entitlement, updates a ledger, submits a charge or bypasses an immutable journal.

## Captured payment without a Shopify order

1. Retain the original checkout ID, payment ID and order reference. Tell the buyer not to pay again while the result is uncertain.
2. Inspect the payment’s authoritative provider status and captured amount using the exact store-bound account. Do not infer capture from a redirect or card callback.
3. In Shopify, inspect the original `mulch-checkout-<checkoutUUID>` tag and `mulch-checkout:<checkoutUUID>` source reference. Confirm that any candidate order has the original payment reference, amounts and item quantities.
4. Let the existing completion controller reconcile the original outcome. After an order write-start marker exists, an empty search result does not authorize another write. Unknown, rejected or ambiguous outcomes need operator resolution.
5. Keep uncertain orders unfulfilled. The operations panel has no recreate-order, replay or clear-hold control.

The production paid-order controller rejects development stores. A recorded order is not evidence of fulfillment; fulfillment remains in Shopify.

## Unverified or mismatched fee collection

Inspect the original provider payment’s actual collected application fee and compare it with the durable expected fee. A requested application fee is not proof of collection. Missing collection evidence and an incorrect amount remain visible for review.

Do not collect a second buyer payment, create a top-up charge, transfer funds or manufacture a ledger adjustment to make the figures match. Keep any existing store review hold until the original evidence has been resolved through an approved procedure. A paid Shopify order can be recorded while fee collection remains separately under review.

## Overdue or terminal completion jobs

The existing signed-webhook completion worker uses durable leases, bounded retries and immutable original identities. Check the dedicated webhook’s delivery history and the original saved job. A provider failure, database outage or missing Shopify grant can delay completion.

A terminal review or retry-exhausted job is not automatically reset by this monitor. Investigate the original payment and order first. Do not change job identity, delete journals, resend unsigned events or create a new checkout as recovery. Any manual action that could create another order or move money requires a separate exact action and authorization.

## Incident response

If failures increase, pause affected storefront checkout while investigating. Do not send buyers to Shop Pay or native Shopify checkout. Preserve records and the current encryption key. Do not replace a merchant’s permanent Whop account or Shopify binding to bypass a failure.

Refund requests remain contact-only and owner-controlled. A refund must not be issued as a diagnostic test. Refund-to-Shopify reconciliation is separate unfinished work.

## Backup recovery and remaining acceptance

The production database has been upgraded to a paid plan. A backup restore exercise is still required. Restore into a separately approved isolated target, never over the live database. Check schema versions, tenant ownership, immutable payment/order journals and retained encryption-key access before using a restored application. Keep payment transport disabled during recovery testing.

The completed native sandbox test collected a simulated application fee and created a linked Shopify TEST order. Additional source regressions are synthetic tests, not native positive-tax, card/3DS, decline, duplicate-delivery or independently measured inventory acceptance. Do not mark the production verification flags passed from this monitoring release. Live shopper payments remain disabled until their separate activation and acceptance steps are completed.
