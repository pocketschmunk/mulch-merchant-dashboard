# Transaction-fee payment wiring

The dashboard source includes an internal one-time payment bridge in `server/src/merchant-transaction-fees.js`. It reuses the existing exact-cent fee service and durable ledger. This is payment orchestration code, not another calculator. It is not yet a completed public shopper-checkout engine, and customer collection remains disabled.

## Shared engine and payment adapters

The reusable core is `fee-service/src/engine.js`. It works with normalized quotes, captured/refunded payment state and collected-fee amounts, not Whop request fields or native ID prefixes. The shared `policy.js` and `repository.js` still own the fee rules, one per-store lifetime ledger, command/order deduplication, unresolved-payment serialization and reconciliation holds.

`fee-service/src/whop-payment-adapter.js` is the first adapter. It wraps the existing guarded Whop transport, owns native payloads and their validation, and converts native amounts/statuses into the common engine contract. `service.js` preserves the existing Whop-only API so the merchant bridge and standalone fee HTTP service use the extracted core without changing request hashes, encrypted submission payloads, native idempotency keys or current quote/POST freshness checks. No alternate provider, routing switch or fallback is enabled.

The intended storefront flow is **merchant's Shopify cart → Mulch shopper checkout → shared fee engine → Whop adapter → verified payment/fee ledger → separately verified Shopify order processing**. The existing `pay.mulchcheckout.com` source serves Mulch's merchant Standard/Premium subscriptions; it is not this merchandise checkout and must not reuse those billing plans for shoppers.

This is provider-independent source organization, not proof of safe production provider switching. The current schema is Whop-only and does not record an immutable provider/environment/account/contract snapshot on each attempt. Before another provider is admitted, add reviewed durable route context and provider-scoped account/payment/event identities, preserve store-wide command/order uniqueness and pending slots, and resolve retries/reconciliation from the saved route rather than today's settings. An uncertain Whop payment must never become a new payment on another route. Adding a provider must not reset store volume or earned rates. Only USD/two-decimal one-time payments are currently supported; multi-currency and shopper renewals are separate work.

## Approved fee policy

Mulch takes 2.8% below $50,000, 1.5% from $50,000 and 0.5% from $250,000 lifetime Mulch-processed gross per store. Gross includes tax before processor deductions. The complete payment that crosses a threshold earns the lower rate. Previously earned rates never increase. Integer cents and half-up fee rounding are used; tiny payments unable to support a positive collectible fee are rejected.

The software fee is sent to the parent account through Whop's `application_fee_amount`, deducted from merchant proceeds. It is not an additional shopper surcharge. The first and final provider quote must both match the authoritative checkout gross and tax exactly. Payment completion requires the native paid payment and actual collected application fee to match the ledger. Missing fee evidence remains pending; mismatches remain on review. No automatic top-up or fee invoice fallback is implemented.

## Internal adapters and account identity

The bridge accepts only a checkout UUID and a one-time `ctok_` confirmation token. The paid-owned API seam is `/api/stores/:storeId/transaction-fees/charge`; it is a merchant-authorized integration seam, not a public shopper route. Origin/CSRF, verified login and a current active paid store are enforced. Browser-provided totals, tax, fee, percentage, lifetime volume, product/account identity and readiness flags are rejected.

A concrete server-only `transactionCheckout.resolve(session, store, checkoutId)` adapter must resolve an immutable checkout containing exact store/owner, canonical Shopify domain/native shop ID, permanent Whop child account, fixed parent, USD product/price/gross/tax, inclusive or exclusive tax treatment, verified native product/tax/location evidence, buyer location and expiry. Price includes discounted goods and shipping. Exclusive gross equals price plus tax; inclusive gross equals price. No default adapter fabricates these facts.

A server-only `storeReview.verify(store, checkout, binding)` adapter must return current approved evidence bound to the exact owner, store, native shop, child account and product, with a durable review reference and expiry. Both adapters are absent in normal startup. The production shopper engine must separately resolve shopper authorization and durable merchant consent/entitlement without assuming the owner is interactively signed in for every shopper purchase. This bridge does not claim that public engine is complete.

Private `merchantOnboarding.paymentBinding` checks the existing immutable account intent, current durable verified session/paid ownership, current native Shopify scope, fresh identity/registered-country verification, active card capability, known nonrestricting controls, known merchant-of-record status and no blocking required action. Older stored evidence without the actual merchant-of-record value requires an explicit refresh before charging. It creates no account, hosted link or provider refresh.

The ledger reuses that exact child account. Lifetime totals, earned tier, review holds and pending slots are never reset to make a store ready. The stable checkout UUID supplies the command and order identity. Current checkout/review/consent/account facts are rechecked before each quote and payment submission. Existing encrypted retry payloads and provider idempotency preserve uncertain commands.

## Same-attempt recovery

`POST /api/stores/:storeId/transaction-fees/reconcile` accepts only `attemptId`, with paid ownership and CSRF. The attempt's store and existing fee-account mapping must match the permanent child-account binding. This invokes only the existing reconciliation path: no quote, account creation, confirmation token, replacement command or payment POST. An expired checkout or lost review/KYC freshness does not require a replacement payment. If no native payment ID is known, read-only reconciliation cannot discover an accepted payment by inventing another charge; existing bounded recovery/operator handling remains necessary.

Provider production guards still apply to this recovery path. Turning those existing provider gates off also blocks native reconciliation until approved read access is restored. Do not toggle live gates casually to work around an uncertain payment.

`GET /api/stores/:storeId/transaction-fees` returns the fee policy and saved ledger summary behind the paywall. It always reports `readyForPayments: false`; implementation/configuration status is not native payment proof or activation.

## Configuration and unfinished launch work

No configuration is enabled by this source release. `MULCH_TRANSACTION_FEES_ENABLED` is disabled by default. The bridge additionally requires production mode, exact parent `biz_9mMz04b8KEJcd7`, a dedicated charge key distinct from onboarding/billing keys, valid private retry encryption and all four existing production gates. Missing adapters, credentials or encryption fail before new binding/payment actions. The onboarding Account API key cannot authorize charges and must not be reused.

Still outstanding: the authoritative public customer-checkout and native product/tax/location runtime, exact store-review implementation, dedicated payment configuration, controlled native end-to-end collection proof and production paid-order processing. The accepted no-money sandbox is not transplanted into production evidence. Customer recurring subscriptions/renewals and refunds remain outside this one-time fee change.

The source uses existing fee tables and requires no new migration. The release targets only the existing Free Render merchant dashboard through its normal automatic main-commit deployment. No homepage, separate checkout service, accepted sandbox, provider account/configuration, plan or payment gate is changed.

## Provider references

- [Payment quotes and application fee](https://docs.whop.com/api-reference/payment-quotes/create-payment-quote.md)
- [Create payment from exact quote](https://docs.whop.com/api-reference/payments/create-payment.md)
- [Read actual collected payment fees](https://docs.whop.com/api-reference/payments/list-payment-fees.md)

The existing fee provider API pin remains `2026-11-23-3`; this change does not silently adopt the newer documentation version. Source fixtures use synthetic providers and local loopback only, not production payment or tax proof.
