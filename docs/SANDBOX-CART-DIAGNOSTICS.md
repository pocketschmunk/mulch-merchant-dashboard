# Sandbox cart request diagnostics

This correction reports blockers honestly; it does not establish merchant-child payment, fee collection, TEST-order or refund acceptance.

## Fixed diagnostic loss

The buyer transport previously replaced every non-authentication rejection except missing draft-order scope with one generic message. It now maps a fixed allowlist of server error codes to authored instructions and includes the native HTTP status and known code. Unknown error codes, raw messages, details, SQL, stack traces and arbitrary provider responses are never displayed. Authentication failures retain the original capability-protection message.

Fee-policy consent is separate from active sandbox card capability. A paid/capability-protected view of an unstarted merchant-child draft reads the actual current store consent and reports its absence. The existing merchant action is **Settings → Payments → Mulch per-sale policy → Record fee-policy consent**, after selecting the agreement checkbox. The diagnostic never accepts terms or grants consent itself.

## Authoritative unstarted-draft recovery

The existing server view reports `paymentPreparationStarted` from durable state, request/start markers and checkout/payment/order pointers. Only a successful explicit read-only view with exact checkout identity, state `draft`, explicit boolean `false`, and no purchase/payment/order may clear the client's uncertain-payment editing lock. A missing proof, a started state, contradictory pointers, malformed response, failed read or automatic polling does not unlock it.

Status reads do not rotate the in-memory payment request ID. A confirmed unstarted draft can obtain a fresh native quote in the same cart after expiry; no replacement buyer session or uncertain provider request is created. Once payment preparation has started, the original quote, stored request ID, child account, application fee and native idempotency key remain frozen.

All existing paid ownership, capability, policy-consent, native card freshness, account binding, quote hashing, fee serialization, webhook and TEST-order guards remain enforced. No migration, provider-account preferences, hook, key, environment setting, resource plan or production source change is required.
