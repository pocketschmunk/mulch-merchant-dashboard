# Shopper paid-order writeback

This module targets Shopify Admin GraphQL `2026-10`. Implementation verification uses synthetic native providers and disposable PostgreSQL. The owner authorized deployment, additive installation on the exact existing dashboard database, and paid-order scope setup for the existing dedicated Shopify app. No real order, charge, inventory operation, fulfillment or financial activation is authorized by that setup.

## Verified API contract

`orderCreate` accepts `order: OrderCreateOrderInput!` and `options: OrderCreateOptionsInput`. It requires `write_orders` and an offline access token. `inventoryBehaviour` defaults to `BYPASS`; this implementation must explicitly pass `DECREMENT_OBEYING_POLICY`, `sendReceipt: false`, and `sendFulfillmentReceipt: false`. No fulfillment or fulfillment status is supplied. Shopify's default unfulfilled state is not proof of fulfillment. [1] [2] [3]

Frozen variant prices use `lineItems[].variantId`, `quantity`, and `priceSet.shopMoney`, with `requiresShipping: true` explicitly because that field does not inherit from the variant. Frozen shipping uses `shippingLines[].priceSet`. `taxesIncluded` controls inclusive versus exclusive treatment. Order-level `taxLines` are supported instead of line-level tax lines. A tax line requires `rate: Decimal!` and `title: String!`; its explicit `priceSet` is the captured aggregate tax. No invented jurisdiction breakdown is appropriate. [4] [5] [6] [7]

External captured payment evidence is represented by a `SALE`/`SUCCESS` transaction with exact `amountSet`, gateway name and external payment reference in `authorizationCode`. That input is supported in 2026-10; its corresponding read field remains available but deprecated. Native read-back must prove the transaction as well as the paid order total; `financialStatus` alone is not capture proof. [8] [9]

Buyer name comes exclusively from the encrypted frozen checkout input. The entire original name is placed in the address's `firstName`, with an empty `lastName`; the module does not infer a family name or reuse a retained customer's name. There is no customer lookup/upsert, marketing opt-in, note, or shopper-facing fee line. Address input uses `countryCode` and `provinceCode`. [10]

## Composition contract

`createShopperOrderWriteback({pool, models, shopify, env})` in `server/src/shopper-orders.js` returns `complete(checkoutId)`, `status(checkoutId)`, `ready()`, and `forAttempts(storeId, attemptIds)`. Construction has no I/O. `ready()` is an asynchronous boolean. `status()` is read-only and returns a safe blocked result when schema 7 is absent. `forAttempts()` accepts at most 100 attempt UUIDs, restricts every returned row to the exact store UUID, and returns an object keyed by attempt ID; invalid input, missing migration, or read failure returns `{}`. It performs one bounded status select after the schema check, rather than one query per order.

The supplied Shopify interface is `withPaidOrderOwnership(binding, work)`, where binding has exactly `checkoutId`, `attemptId`, `paymentId`, `storeId`, `ownerId`, `shopDomain`, `shopId`, and `accountId`. The callback receives `{shop, shopId, deadline, read(query, variables), createOrder({order, options})}`. `read` returns GraphQL data, not the raw GraphQL envelope. `createOrder` returns the fixed mutation payload `{order, userErrors}` and must make at most one native mutation attempt. The controller rechecks exact native shop IDs and uses its own complete read-back query even if the mutation returns only an order ID. Tokens are never supplied to the controller.

The parent must call `complete()` only after the existing common fee engine has reconciled the original native payment, including after verified signed-webhook reconciliation. This module never accepts browser/event amounts, calls a payment provider, refreshes a cart or quote, creates a replacement charge, or modifies the fee ledger. It accepts `models` for composition but independently reads the durable checkout, attempt and fee-store facts on its locked database connection. The supplied ownership boundary additionally checks the permanent app-store/account/grant facts. A missing or failed Shopify grant is reported as unavailable; this controller never initiates reconnect or fabricates scopes.

Native order reads need order-read capability; native creation needs `write_orders` and offline authorization. Shopify documents that `write_orders` includes `read_orders`, so an absent redundant read handle is not a missing permission. Access to the requested protected buyer email/address data must also actually be available, otherwise the read-back cannot pass. Missing/redacted contact fields are not replaced or guessed. The separate reviewed app scope release and owner OAuth consent must establish this grant; neither grants nor this controller activate payments. [1] [9] [13]

## Capture, money and privacy

Creation requires `MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED === 'true'`, the existing transaction-fee/Whop-production configuration, the fixed platform account, a dedicated shopper key distinct from billing/onboarding keys, a valid existing encryption key, and all four financial production-approval gates. No flag or environment file is changed by the module.

The exact fee command is `mulch-checkout-${checkoutId}` and its order reference is `mulch-checkout:${checkoutId}`. The command hash, attempt, payment, quote, store, owner, account, product, captured gross and captured tax must match durable originals. `counted_at` must prove a finite, nonfuture captured payment. A later `provider_identity_mismatch` or `captured_gross_or_tax_mismatch` holds even if the old count remains. Any recorded refund holds for review before creation. Captured payments whose application-fee evidence is pending, or whose sole review issue is `application_fee_collection_mismatch`, may produce their paid order independently; this never changes fee status or asserts that a fee was collected.

The existing Vault opens only `mulch-shopper-snapshot:${checkoutId}` using the existing `PAYLOAD_ENCRYPTION_KEY`. The controller verifies the binding/review/catalog/config HMACs, frozen cart identities and amounts, exact item quantities, reviewed shipping calculation and original contact/address consistency before mapping the snapshot. It does not open the encrypted card-command or action payloads.

All currency arithmetic uses integer cents and exact decimal strings, including money beyond JavaScript's safe-integer range in pure helper tests. Exclusive tax maps as `goods + shipping + tax = captured gross`; inclusive tax maps as `goods + shipping = captured gross`, with tax already included. The required aggregate rate is computed from the captured tax divided by the corresponding pre-tax basket base, rounded with integer arithmetic to 18 decimal places. The explicit tax amount remains authoritative and native read-back must match it exactly. It is labeled only `Captured tax`, not a claimed tax jurisdiction. Mulch's merchant deduction is never a line item, discount, shipping surcharge, or second buyer tax.

Only safe identities, a keyed payload digest, timestamps, state and enumerated issue codes are stored in the new journal. Buyer contact, addresses, tokens, card data, native transaction bodies and raw provider errors are not persisted there or logged. Shopify order names are stored/exposed only when they match a numeric `#...` format; arbitrary merchant-controlled text is omitted. Safe status includes `inventoryPolicy: 'shopify'`, `fulfillmentSource: 'shopify'`, and `shopifyFulfillmentVerified: false`. Neither a recorded order nor Shopify's default unfulfilled status is represented as fulfillment proof.

## Durable state and uncertainty

`server/migrations/007_shopper_orders.sql` is additive and must be installed explicitly after schema 6; there is no startup migration. It creates only `mulch_shopper_orders` plus its immutable-binding trigger and records schema version 7. It never changes existing fee attempts, store totals, reviews or checkout rows. Checkout, attempt and payment identities are unique. Permanent shop/account/store ownership bindings, the payload digest and the first write-start marker cannot be rewritten or deleted. States are `pending`, `submitting`, `unknown`, `recorded`, `review`, and `blocked`.

A per-checkout PostgreSQL session advisory lock spans external I/O. Lock acquisition is nonblocking so duplicate deliveries cannot exhaust the pool while another provider operation needs a database connection. A concurrent loser returns a safe pending `writeback_busy` result. Before the single native POST, the controller performs an exact-tag lookup and re-resolves durable capture facts. It then commits `write_started_at` atomically in autocommit mode before calling `createOrder`. No database transaction spans the external mutation.

The deterministic tag is `mulch-checkout-${checkoutId}` and `sourceIdentifier` is the original order reference. Safe custom attributes bind checkout/attempt/payment/quote/store/account/shop identities. A candidate order must also prove exact variants, quantities, frozen unit/shipping prices, inclusive/exclusive treatment, original/current tax and total, no discount/refund/outstanding balance, original buyer contact, and one exact-count successful non-test `SALE` transaction with the expected Whop payment reference and captured gross. Partial/ambiguous/multiple results, missing transaction proof, changed values and foreign identities hold without creating another order.

Timeouts, malformed replies, transport failures and process crashes after the committed marker are not retryable mutations. All future completions perform read-only reconciliation for the original tag/reference, even if the lookup is empty. A fully verified original order is recorded; otherwise the unknown/review hold remains. A definite native rejection is safe `native_rejected` review and is also never automatically resubmitted. This is an at-most-once mutation design: safety can intentionally require operator reconciliation when an order was never created but the durable marker exists. Empty search results after uncertainty are not proof that retrying creation is safe. A positive database recording is not claimed until native proof succeeds.

## Development-store limitation and verification

Shopify dev stores cannot process real transactions and support only approved test payment paths. Production Whop captured evidence must not be relabeled as test evidence. The controller blocks the configured integration test shop and requires the native `shop.plan.partnerDevelopment` flag to be explicitly false; unknown plan evidence also blocks. Synthetic production-shop fixtures exercise the paid-order paths instead. This is not end-to-end live verification and is not authorization to run real payments against a dev store. [11] [12]

Executed `bash tools/test-isolated.sh server/tests/shopper-orders.test.mjs`: **18 passed, 0 failed, 0 skipped**. The suite creates its own unique disposable PostgreSQL Unix-socket cluster and does not read a live DSN or environment file. It covers duplicate delivery and concurrency, durable-before-POST markers, immutability, capture/fee separation, identity/gross/tax/refund gates, inclusive/exclusive cents, no buyer fee or double tax, lost responses and empty reconciliation, crash recovery, known rejection, changed quote identity, original-order read-only adoption, partial/multiple/foreign/missing transaction proofs, missing grants, development-store blocking, late refund evidence, per-store isolation and bounded batch status. Native `fetch` is prohibited in the PostgreSQL fixture. JavaScript syntax checks passed for both new source modules and the test file. No native orders, payments, fulfillment or inventory operations were performed.

## Completion and dashboard wiring

`server/src/shopper-completion.js` receives raw signed Standard Webhooks requests at `/api/webhooks/whop/shopper`, pinned to `2026-11-23-3`. It uses only `MULCH_SHOPPER_WHOP_WEBHOOK_SECRET`, never the subscription webhook secret. Intake durably queues minimal original identities before acknowledgment. The existing Render process owns bounded leased retries and crash recovery; no extra service, paid plan or Manus schedule is introduced. A Free Render instance can sleep, so prompt processing is not a 24/7 availability guarantee.

The trusted checkout completion processor re-reads the original payment through the existing fee engine, then invokes independent order proof. It needs no new confirmation token, charge, browser session or catalog quote. The Mulch order row links the original payment, expected versus actually collected fee, and Shopify order status; the linked order does not add a second sale to revenue. Inventory and fulfillment remain Shopify-owned, and recorded order status is not fulfillment proof.

`tools/migrate-shopper-orders.mjs` explicitly installs only migrations 7 and 8 after schema 6. Ordinary startup remains migration-free. `tools/release-shopper-orders.mjs --check` is an exact-existing-target credential-safe preflight, and `--apply` additionally applies those two schemas. It reads database credentials only into memory and requires the existing financial gates to remain disabled. These helpers never create orders, payments or new database resources.

Combined synthetic/disposable PostgreSQL regression: **932 passed, 0 failed, 0 skipped** across fee service 162, server 491 and client 279. Syntax checks, TypeScript and the Vite production build passed. Test-only corrections align older shared-fixture assertions with already-existing app credential tables and owner-admin access-source metadata.

The dedicated Shopify app version `mulch-paid-order-20261207` requests exactly `read_products`, `read_orders`, `write_orders`; existing saved credentials are reused. Owner OAuth consent, a separately installed shopper webhook signing secret and a separately approved end-to-end payment remain distinct evidence. This implementation is not proof that Mulch has collected an actual master-account application fee.

### Native granted-scope compatibility correction

Only explicit paid-order mode accepts exactly `read_products` plus `write_orders`, optionally with the redundant `read_orders`. Token exchange, guarded refresh, native installation identity and captured-order ownership use this same check. Returned handles remain truthful; no implied handle is inserted into stored or displayed grants. Extra scopes, duplicate handles and missing capabilities remain rejected. Default read-only mode still requires exactly its two read scopes. The trusted three-scope OAuth request and URL validation are unchanged. [13]

The focused correction passed **77 server and 49 client tests**, plus syntax, TypeScript and production build checks. These are separate from the preceding 932-test bridge release. The owner’s callback was consumed without promoting the new connection; the retained old token was expired and could not provide fresh native grant evidence. No refresh, callback replay, grant assertion, real order or financial activation was used to repair that state. A fresh owner reconnect after deployment is still required to verify and save Shopify’s actual grant.

## References

[1]: https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/orderCreate "Shopify 2026-10 orderCreate"
[2]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateOptionsInput "Shopify order creation options"
[3]: https://shopify.dev/docs/api/admin-graphql/2026-10/enums/OrderCreateInputsInventoryBehavior "Shopify inventory behavior enumeration"
[4]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateOrderInput "Shopify order input"
[5]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateLineItemInput "Shopify order line input"
[6]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateShippingLineInput "Shopify shipping line input"
[7]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateTaxLineInput "Shopify aggregate tax input"
[8]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateOrderTransactionInput "Shopify order transaction input"
[9]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/OrderTransaction "Shopify native transaction proof"
[10]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/MailingAddressInput "Shopify original buyer address input"
[11]: https://shopify.dev/docs/apps/build/stores/development-stores "Shopify development store limitations"
[12]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/ShopPlan "Shopify native development store indicator"
[13]: https://shopify.dev/docs/apps/build/authentication-authorization/manage-access-scopes "Shopify access scopes and implied read permissions"
