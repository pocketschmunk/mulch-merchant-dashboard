# Transaction-fee checkout connection

The dashboard now constructs a concrete public shopper checkout by default. Shopify supplies authoritative native variant pricing; a durable store-bound Mulch checkout collects a Whop Elements card confirmation token; the shared fee engine creates the quoted Whop payment and application fee. Buyer-scoped status reads reconcile the original payment and collected fee. This is real source wiring, not an adapter placeholder. Native activation and collection proof are separate and are not implied by source tests or deployment.

## Public shopper route

`/checkout/store/:storeUUID#cart=…` receives only a request UUID and Shopify Variant GIDs/quantities. It is outside the merchant login/paywall. The portable Liquid/JavaScript connector reads the store’s same-origin `/cart.js` and hands off to this URL; no browser prices, account IDs, fee rates or tax assertions are trusted. `/checkout/shopper/:checkoutUUID#token=…` identifies an existing durable buyer checkout. The fragment capability is sent in `X-Mulch-Checkout-Token`, never a query parameter or a merchant session. Mutations require exact application Origin and JSON; active public operations have durable bounded rate limits.

The server obtains the durable verified store owner, current leased entitlement and policy consent without fabricating a merchant session. The exact owner-admin identity pair is held in private server configuration. Its exception bypasses only subscription billing, not store ownership, Shopify authority, merchant account/KYC or checkout review. Shopify read-only app scopes remain unchanged.

Supported carts contain one to ten distinct reviewed ACTIVE, taxable, physical, nonbundle, nonrecurring variants with quantities from one to twenty. Native Shopify USD prices, tax-inclusive/exclusive treatment and reviewed Mulch shipping resource/version/zones determine the basket. Browser discounts, unsupported currencies, selling plans and tax-exempt charged shipping are rejected explicitly. Inventory is not reserved and no production Shopify order/fulfillment is fabricated.

The native Whop product must belong to the exact durable merchant child account, collect shipping and retain the reviewed tax classification. Whop calculates authoritative tax from the actual shipping/billing address. A single product tax classification covers this reviewed basket; heterogeneous tax treatments require a separate implementation, not guessed allocation. The initial tax quote establishes gross; subsequent engine quotes must match gross and tax exactly.

## Shared fee policy and payment

`fee-service/src/engine.js`, `policy.js` and `repository.js` own the fee policy and single lifetime ledger per store. The fee is 2.8% below $50,000, 1.5% from $50,000 and 0.5% from $250,000 lifetime Mulch-processed tax-inclusive gross before processor deductions. The complete threshold-crossing payment earns the lower rate; earned rates never increase. Integer cents and half-up rounding are used. No additional buyer fee is charged.

Whop `application_fee_amount` sends Mulch’s software fee to the parent account, deducted from merchant proceeds. Native card collection uses `@whop/elements`1.10.0 with mandatory Whop branding, only card enabled and Shop Pay explicitly disabled. The dedicated server reads the confirmation token using the exact account query; it must be pending, unexpired and a card token with matching full billing country/state/postal code. Neither a server API key nor identity/bank data reaches the browser.

A fixed server-owned return URL and buyer-scoped encrypted client secret support `handleNextAction` for 3DS. A redirect, SDK callback or paid-looking browser state never proves success. Success requires shared ledger evidence of the exact captured payment, matching tax-inclusive gross/tax and collected application fee. Missing fee evidence stays pending; mismatches require review. No automatic top-up, refund, fee invoice or alternate payment fallback exists.

The stable checkout UUID supplies both command and order identity. Repeated identical creates return the existing checkout/capability; changed payloads under the same request ID are rejected. Original encrypted commands and native idempotency survive uncertain outcomes. Store lifetime totals, earned rate, holds and pending slot are never reset to make a checkout ready.

## Durable review, privacy and recovery

Explicit schema6 adds immutable checkout route/cart/review records, reviews and rate counters. Buyer contact/address data, confirmation token commands and action client secrets are Vault-encrypted with contextual authenticated encryption. Public summaries contain no buyer PII. Capabilities and rate identifiers are hashed/domain separated. Route records pin Whop production, fixed parent, permanent child account/product/native shop and payment API/payload version.

The Settings → Payments connection panel exposes the storefront URL and saved review. Only the exact durable verified Mulch owner administrator can approve/revoke an explicit store/product/tax/variant/shipping review; native account/catalog/product checks precede approval. Review is not payment activation and does not create a product or install a theme. Revocation does not create a refund or replacement payment.

Status recovery uses only the original payment/account and native payment/fee GETs. It needs no new card token or merchant browser login, and does not requote or POST a replacement. Unknown outcomes without a known native payment ID stay unresolved for the existing guarded recovery/operator flow. Provider configuration guards still apply; disabling gates is not a recovery workaround.

## Configuration and deployment

Normal startup remains migration-free. Use the explicit `tools/migrate-shopper-checkout.mjs` installer with `APPLY_MULCH_SHOPPER_SCHEMA=yes` against the approved existing dashboard database. The migration adds records without changing prior fee totals or account mappings.

`MULCH_SHOPPER_CHECKOUT_ENABLED` and `MULCH_TRANSACTION_FEES_ENABLED` default off. Production also requires the exact parent account, a dedicated shopper charge key distinct from subscription-billing/onboarding keys, the private Vault key and the existing explicit payment approval/tax/buyer-fee/exclusive-routing gates. No source release silently enables these values. The dedicated product/token reads use their documented version pins2026-12-03-3/2026-11-25; existing quote/payment/fee transport stays pinned2026-11-23-3.

The existing `pay.mulchcheckout.com` service serves Mulch’s Standard/Premium merchant subscriptions and remains separate. This merchandise checkout does not reuse those plan IDs. The Shopify homepage, accepted sandbox and subscription-checkout service are not modified.

Remaining native launch requirements are the exact store’s durable verified merchant child account, dedicated charge credentials, actual product/tax/shipping review and storefront installation, followed by an explicitly approved controlled card/3DS/tax/application-fee proof. Production Shopify paid-order write-back/inventory/fulfillment and shopper recurring subscriptions remain separately unimplemented. Installing a cart connector does not automatically cover direct checkout, express buttons or other theme/app routes; every customer payment entry point must be reviewed before declaring exclusive Mulch routing.

## Future payment providers

The shared fee core is normalized and transferable, while this executable route is Whop-only. Immutable checkout route snapshots preserve recovery identity. A new provider still requires reviewed provider-scoped account/payment/event identities and its own adapter/authority/native proof; it must preserve global store command/order uniqueness and shared volume/earned tier. An uncertain Whop attempt cannot switch routes or become a replacement payment.

## Official references

- [Whop Elements payment collection](https://docs.whop.com/elements/latest/payments/overview)
- [Confirmation-token retrieval](https://docs.whop.com/api-reference/confirmation-tokens/retrieve-confirmation-token)
- [Native product account and tax classification](https://docs.whop.com/api-reference/products/retrieve-product)
- [Payment quotes](https://docs.whop.com/api-reference/payment-quotes/create-payment-quote)
- [Payment creation](https://docs.whop.com/api-reference/payments/create-payment)
- [Collected payment fees](https://docs.whop.com/api-reference/payments/list-payment-fees)
- [Shopify native variant pricing](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/ProductVariant)

Source fixtures and builds are synthetic/local proof only, never a native payment, tax or fee receipt.
