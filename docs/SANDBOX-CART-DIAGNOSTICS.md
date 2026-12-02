# Sandbox cart request diagnostics

This correction reports blockers honestly; it does not establish merchant-child payment, fee collection, TEST-order or refund acceptance.

## Fixed diagnostic loss

The buyer transport previously replaced every non-authentication rejection except missing draft-order scope with one generic message. It now maps a fixed allowlist of server error codes to authored instructions and includes the native HTTP status and known code. Unknown error codes, raw messages, details, SQL, stack traces and arbitrary provider responses are never displayed. Authentication failures retain the original capability-protection message.

Fee-policy consent is separate from active sandbox card capability. A paid/capability-protected view of an unstarted merchant-child draft reads the actual current store consent and reports its absence. The existing merchant action is **Settings → Payments → Mulch per-sale policy → Record fee-policy consent**, after selecting the agreement checkbox. The diagnostic never accepts terms or grants consent itself.

## Authoritative unstarted-draft recovery

The existing server view reports `paymentPreparationStarted` from durable state, request/start markers and checkout/payment/order pointers. Only a successful explicit read-only view with exact checkout identity, state `draft`, explicit boolean `false`, and no purchase/payment/order may clear the client's uncertain-payment editing lock. A missing proof, a started state, contradictory pointers, malformed response, failed read or automatic polling does not unlock it.

Status reads do not rotate the in-memory payment request ID. A confirmed unstarted draft can obtain a fresh native quote in the same cart after expiry; no replacement buyer session or uncertain provider request is created. Once payment preparation has started, the original quote, stored request ID, child account, application fee and native idempotency key remain frozen.

All existing paid ownership, capability, policy-consent, native card freshness, account binding, quote hashing, fee serialization, webhook and TEST-order guards remain enforced. No migration, provider-account preferences, hook, key, environment setting, resource plan or production source change is required.

## Native checkout summary correction and explicit recovery

Whop created the current merchant-child checkout, but the old parser required `variant.application_fee_amount` in the response. The current documented `VariantSummary` omits that create-input field. Omission is now accepted; an explicitly supplied null, malformed or conflicting amount is still rejected. Requested application-fee metadata is not collection evidence. A signed matching native payment and authoritative native payment-fee settlement remain required before any Shopify TEST order.

Official contracts: [Create a checkout configuration](https://docs.whop.com/api-reference/checkout-configurations/create-a-checkout-configuration.md), [List checkout configurations](https://docs.whop.com/api-reference/checkout-configurations/list-checkout-configurations.md), and [Retrieve a variant](https://docs.whop.com/api-reference/variants/retrieve-variant.md).

**Recover existing Whop link** is explicit. It sends the existing protected buyer `reconcile` action, then the server performs one bounded exact-child GET listing since the original payment-start marker with a small clock-skew margin. A complete page and exactly one full-metadata match are mandatory before strict offer validation. Truncation, conflicting metadata, duplicate IDs, multiple matches or unverifiable reads stop recovery. Zero matches preserve the original creating state. There is no provider POST fallback, fee re-reservation, payment attempt, TEST-order processing or automatic recovery on page load. PostgreSQL timestamp text preserves the original start marker's microsecond precision for the linking CAS.

## Expired started quote: exact same-cart native revalidation

Recovering an existing link does not silently extend its original quote. When the original quote expires, **Revalidate same cart quote** is a separate explicit action. Only the original encrypted cart input is accepted: no changes to items, quantity, destination, discounts or selected shipping. The server requires current paid ownership, permanent child binding, consent and eligible native sandbox card evidence, then recalculates with Shopify. The full native quote hash, including private mapping, must exactly match the frozen original. Changed prices or any uncertain check remain blocked; there is no replacement checkout or alternate amount.

A successful revalidation records a separate bounded server-created ten-minute validity interval within the original buyer capability. It does not modify the original quote ID, hash, ciphertext or expiry, Whop checkout/variant, account, fee, payment-start/request marker or idempotency key. Both native payment processing and the independent fee-capture service must validate the same database-bound interval. A paid timestamp in the expired gap before the fresh check is not retroactively accepted. The revalidation record is never exposed as order proof, and the actual collected application-fee gate stays enforced.

Current merchant-child native payment, collected fee, TEST-order and subsequent refund/reconciliation acceptance remain open until genuine provider evidence exists. Historical accepted carts and consumed recovery/address approvals must not be replayed. Production, main-store themes, keys, hooks, resource plans, live-payment activation and Manus hosting remain unchanged.

The revalidation interval is write-once for this attempt. Repeating the action during its valid window is read-only/idempotent; an expired or malformed recorded interval is not overwritten. This preserves a legitimate paid timestamp if its signed webhook arrives later. Revalidation itself uses the existing merchant `refresh` action to read fresh native account/verification evidence, never `connect`, account creation, hosted-link creation or approval changes. If fresh card evidence is not eligible, the quote remains blocked.
