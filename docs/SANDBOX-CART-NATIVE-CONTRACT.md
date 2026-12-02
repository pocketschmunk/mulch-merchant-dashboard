# Native sandbox cart contract

`createSandboxCartShopify({transportFactory})` uses the installed official `@shopify/admin-api-client` 2.0.1 with Admin API `2026-10`. It is separate from the fixed USD10 adapter. The only shop is `mulch-integration-test.myshopify.com`, `gid://shopify/Shop/84411351291`, USD. No credentials, native calls, deployment or mutations were used in implementation/testing.

## Parent integration

The interface is `catalog(context)`, `quote(context, cart)`, `create(context, {checkoutId, quote})`, and `reconcile(context, {checkoutId, quote})`, with context exactly `{shop, shopId, token, deadline}`. The parent owns encrypted token retrieval, authenticated paid binding, immutable encrypted quote storage, quote ID/expiry, serialized durable write-start and uncertain-write recovery. Do not send caller-controlled quotes to create. Charge exactly `quote.total` in Whop and set Whop tax to zero; Shopify gross already includes native tax. `ready:false` is never payable.

Cart is exactly `{lines:[{variantId,quantity}], discountCodes:[], destination:null|{address1,city,provinceCode,countryCode,zip}, shippingRateHandle:null|string}`. Limits are 10 distinct variants, quantity 1–20 each, at most five distinct codes, USD500 undiscounted line gross and USD500 final total. No customer/contact, gift card, selling plan or bundle input is accepted. Active products must have a current native Online Store publication. Availability is freshly checked against native online-sellable inventory, policy and tracking; calculation warnings/alerts are blockers.

A sanitized `quote._native:{apiVersion:'2026-10',discount:null|{kind:'items-fixed'|'shipping-free',code,amount}}` snapshot records only the native discount mapping. The parent must encrypt this with the quote, omit it from the public response, and pass the unchanged adapter quote back to create/reconcile; quote ID/expiry belong outside this adapter object. The complete quote is bounded to 64 KiB. No payment ID is needed for native proof. Public quote fields retain the requested version-1 shape. Shipping-required carts first calculate without a shipping line; no selected rate returns `ready:false`, even if Shopify reports provisional zero shipping. A selected handle is checked against fresh native rates for the same input, then calculated again using only that native handle. Missing/ambiguous/native-changed shipping is rejected, not fabricated as free.

## Faithful native mapping limits

`draftOrderCalculate` requires `write_draft_orders` but calculates only: no draft is created or completed. `DraftOrderInput.discountCodes` silently skips ineligible codes, so returned applied codes must match the requested codes. Automatic discounts are explicitly disabled. The result supplies native shop/presentment money bags, aggregate tax lines, calculated lines and native shipping rates. [1] [2] [3]

Calculated draft lines expose **no `taxLines` field**. Native aggregate tax can be uniquely attributed only when at most one taxable product line remains after subtracting the shipping line's native taxes. Multiple taxable lines with nonempty tax breakdown are explicitly unsupported rather than guessed. Native shipping taxes remain explicit shipping-line inputs. Native rates, tax titles, exact cents and channel liability are preserved. [3] [4] [5]

`OrderCreateLineItemInput` accepts original `priceSet`, `variantId`, `taxLines`, quantity and shipping/tax flags; it has **no appliedDiscount or discountAllocations input**. `OrderCreateOrderInput.discountCode` accepts exactly one discount kind. This adapter supports no discounts, one code with a positive native item discount on a single product line, or one full native shipping discount. It rejects combined/multiple/automatic/BXGY/custom discounts, multi-line allocations, partial shipping discounts and any native subtotal/line disagreement. Fixed item discount uses `itemFixedDiscountCode:{code,amountSet}`; full shipping discount uses `freeShippingDiscountCode:{code}`. It never lowers original prices to hide a discount or silently discards one. [6] [7] [8] [9]

Order creation is TEST-only, external TEST SUCCESS SALE, gateway `mulch_whop_sandbox_external`, `inventoryBehaviour:BYPASS`, no receipts, fulfillment or customer writes. The only permitted non-null destination for order creation is the exported explicitly fictional `SANDBOX_CART_TEST_DESTINATION = {address1:'123 Sandbox Test Street',city:'Beverly Hills',provinceCode:'CA',countryCode:'US',zip:'90210'}`; the parent must obtain approval for that fixture before using it. Native address/rate rejection is a genuine blocker, not permission to replace it with a real address or free shipping. Quote-only destinations are sanitized and never appear in diagnostics. [6] [10]

Before any order-create call the adapter reads exact native identity/scopes and searches full deterministic `sourceIdentifier` OR canonical short tag. `sandboxCartCheckoutReference(checkoutId)` returns `mulch-sandbox-cart-` plus a full SHA256 digest; `sandboxCartCheckoutOrderTag(checkoutId)` returns `mulch-sbx-cart-` plus the first 40 hex characters of that digest, exactly 55 characters. The cart-specific SHA256 namespace and marker/tag differ from the fixed adapter. One existing order must pass full exact monetary, item, shipping, tax, discount and TEST transaction proof. Multiple results, paging, tag collision, read failure or proof mismatch stop. A malformed or failed mutation is uncertain; the adapter never retries. Only a valid null-order native userErrors response is a known no-creation rejection. Address-bearing validation messages are suppressed; otherwise bounded messages use existing credential/PII scrubbing.

### Native fictional-recipient correction — December 2, 2026

The existing paid TEST order #1003 was created once with the correct item and USD32.95 total, but Shopify saved no shipping address. Its hash-verified quote contained the approved five-field fictional destination; the order mapper omitted `lastName`. Shopify's directly matching developer case explains that `orderCreate` can silently drop addresses without `lastName`, with no userErrors. `MailingAddressInput` supports that field. [17] [18]

Only native order mapping adds the exported fixed `SANDBOX_CART_TEST_RECIPIENT_LAST_NAME = 'Sandbox Test'`. The quote, hash, input form, customer data and Whop metadata do not gain a name field. Caller-supplied names remain rejected. Proof now requires the exact fictional lastName and all five destination fields; firstName, address2, company and phone must remain null/empty. Missing or different addresses/names still fail closed. No billing address or customer record is created. This source correction never authorizes orderCreate replay or automatically repairs #1003; that existing order needs a separately approved address-only `orderUpdate`, followed by unchanged monetary/item/TEST proof.

## Sources

### Native catalog correction — December 2, 2026

The exact test-store native read at 00:59:57 UTC returned zero variants for `product_status:ACTIVE`, but 22 for `published_status:published`. The initial combined status/channel search also returned zero. Catalog discovery now uses only `published_status:published`, with the unchanged 50-variant bound and truncated indication. Native per-node `ACTIVE` status, Online Store publication, inventory, gift-card, selling-plan and bundle eligibility checks remain mandatory; quoting still rereads the selected native IDs and rejects unsupported totals. No product, inventory or publication was modified. Shopify's documented filters are at https://shopify.dev/docs/api/admin-graphql/2026-10/queries/productVariants. This read-only catalog correction does not prove a native quote, payment or TEST order.

Official exact-version references reviewed 2026-12-01. No Storefront estimated CartCost or deprecated estimated tax is used.

[1]: https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/draftOrderCalculate "Calculate draft order without creating it"
[2]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/DraftOrderInput "Draft order native shipping and discount inputs"
[3]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/CalculatedDraftOrder "Calculated order totals taxes and shipping rates"
[4]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/CalculatedDraftOrderLineItem "Calculated draft line fields without tax lines"
[5]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/TaxLine "Native tax price rate and liability"
[6]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateOrderInput "Supported order creation inputs"
[7]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateLineItemInput "Supported line creation inputs"
[8]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateDiscountCodeInput "One supported order discount kind"
[9]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateFixedDiscountCodeAttributesInput "Explicit fixed discount money input"
[10]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateShippingLineInput "Explicit shipping price and tax inputs"
[11]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/ShippingLineInput "Native rate handle selection"
[12]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/ShippingRate "Available native shipping handle title and price"
[13]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/DraftOrderPlatformDiscount "Native discount metadata and allocations"
[14]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/ProductVariant "Native online inventory and product variants"
[15]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Product "Native active publication and selling plan restriction"
[16]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/InventoryItem "Native requiresShipping tracking and product read scope"
[17]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/MailingAddressInput "Native order shipping address and lastName input"
[18]: https://community.shopify.dev/t/shippingaddress-and-billingaddress-are-not-saving-to-order-via-ordercreate/5413 "Shopify developer case on silent address omission without lastName"

## Transport and offline acceptance

Every public operation guards the exact context before constructing a transport, freshly reads identity/scopes, and clamps the caller deadline to 30 seconds. Each request, including SDK construction and response-body consumption, is bounded to 7 seconds and 256 KiB. The official SDK receives `retries:0` at client and request levels. A custom fetch guard permits exactly one POST to the fixed HTTPS `2026-10` GraphQL endpoint with the passed token, rejects redirects, and requires the exact response API-version header and JSON content type. The injected factory is only a trusted server-side offline test seam.

On base `37f9cfed06f359c39da5da7b1033dac1165ecacc`, both owned syntax checks and `node --test --test-concurrency=1 server/tests/sandbox-cart-shopify.test.mjs` passed: **16 tests, 16 passed, zero failures/skips**, approximately 419 ms. Coverage includes strict cart/context bounds, native catalog exclusions, exact identity/scopes, fresh calculation, two-phase shipping, included tax, uniquely attributable native line/shipping taxes, single-code discounts, 10-line × quantity-20 × USD500 boundary, immutable snapshots, native preflight reuse, collision/duplicate/read failures, exact order proof, scrubbed known rejection, uncertainty/no retry, deadline aborts, official installed SDK with mocked fetch, version fall-forward and oversized/malformed/HTTP response guards. All token values and provider results are synthetic; no environment secrets, local server, browser, native API calls or deployment were used.

Live native cart acceptance is not claimed. The exact test store's `write_draft_orders` and `write_orders` grants are now confirmed; Shopify must also permit the selected native Order/LineItem proof fields. A native calculation must return USD exact-cent money, no unresolved warning/alert or bundle shape, usable native shipping rates where applicable, and faithfully mappable discount/tax allocations. Real destination orders are refused. The parent also enforces Whop's USD0.50 minimum and USD500 maximum, expiry/paid-at binding and durable single-write state; this adapter does not confer paid ownership or authorize recovery.

### Owner-confirmed edit on the existing acceptance order

At 2026-12-02T02:23:37Z the owner confirmed manually editing #1003's shipping address after the earlier missing-address screenshot. Fresh native reads showed `edited:true` and a non-fixture recipient/address, with unchanged monetary totals. This explains the later mismatch; it is not evidence of API masking or missing permission. The assistant had dispatched no order update at that point.

The already-approved address-only repair may therefore recognize `edited:true` **only** for `gid://shopify/Order/19079357989115`, its exact cart reference and frozen quote SHA256 `7db38b007e0ad731840324560bda928bbf64ab82a55af03a011b1e35217e1760`. All exact original/current money, item, quantity, shipping, tax, discount, fixed fictional address/lastName, TEST transaction and no-cancellation/refund/fulfillment checks remain mandatory. Every other edited order is rejected. This recognition grants no orderCreate or update permission and resets no write marker. Native repair uses one separately reserved owner-approved `orderUpdate`; post-update proof must inspect the unmodified native response. Source tests include the historical fictional quote and opaque native shipping handles, not credentials or customer data.
