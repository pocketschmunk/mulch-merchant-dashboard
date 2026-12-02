# Mulch real-cart sandbox

This build is for the existing isolated Mulch Render sandbox and `mulch-integration-test.myshopify.com`, not production. Shopify still hosts the homepage; Render hosts the merchant dashboard and Mulch customer page. There is no Manus hosting, Shop Pay fallback, live payment activation or merchant usage-fee collection. Standard/Premium subscription billing and the previously verified fixed USD10 test order remain separate and unchanged.

## Owner setup

Open https://mulch-merchant-dashboard-sandbox.onrender.com/dashboard/settings/shopify using the existing sandbox account. The exact test store's native `write_draft_orders` grant was independently confirmed on December 2, 2026 at 00:48:52 UTC. Do not approve it again or purchase a plan on the production return screen; return to the sandbox and press **Reconnect Shopify** after the scope-normalization correction is deployed.

For a new installation that lacks the grant, **Native cart sandbox · fake payment only** offers the additional optional `write_draft_orders` permission. This is Shopify’s native calculation permission; the app uses `draftOrderCalculate`, which does not create or save a draft order. The required app scopes remain `read_orders` and `read_products`; `write_orders` remains the existing optional test-order grant. Shopify may return the included `read_draft_orders` handle too. The server accepts that included handle only alongside `write_draft_orders` with both sandbox switches enabled, then saves the existing canonical scope list; standalone read permission and production scope broadening remain rejected.

The direct permission link is https://admin.shopify.com/store/mulch-integration-test/oauth/install?client_id=5698be458c8eb8f8e30fe2b4cb493fdb&optional_scopes=write_draft_orders. It opens a separate tab. After approving, return to the original sandbox tab and press **Reconnect Shopify**. The existing app return URL is the production dashboard, so do not use that screen to continue sandbox testing. No new API key or password is required by this feature. Readiness is confirmed by current server/store evidence, not by merely opening the permission link.

## Customer flow

Select actual Shopify variants and quantities in the paid merchant builder. Request a native quote, choose a native shipping rate when required, and request the final quote again. Discounts, shipping and tax are calculated by Shopify; browser prices are never accepted. A ready quote creates an opaque private customer link, not a Whop checkout or charge. The buyer opens that link without a Mulch merchant account, then explicitly prepares the fake Whop payment. A genuine signed `payment.succeeded` notification and a fresh verified payment record trigger automatic Shopify TEST-order creation. Merely returning from Whop is not proof.

The optional `shopify-sandbox/snippets/mulch-sandbox-cart-handoff.liquid` provides an additive test-store cart button. It reads native cart variant IDs and quantities, sends no prices, and opens the same buyer-only draft page so the buyer can finish the native quote. It is disabled unless an actual Mulch store ID is supplied. It has not been installed in a Shopify theme. See the adjacent README before using it; it must not be installed on the production homepage or used to route live customers.

## Initial native support and limits

USD0.50–USD500 total, at most 10 distinct variants and quantity 1–20 per variant are supported. Gift cards, selling plans, subscriptions, bundles, custom properties and unsupported currencies are rejected. Shipping uses only the fictional address `123 Sandbox Test Street`, Beverly Hills, CA, US, `90210`; actual customer addresses, names, emails and phone numbers are not accepted.

Native calculated draft lines do not expose line tax breakdowns. The initial writer therefore accepts nonempty native tax breakdowns only when there is at most one taxable product line after shipping taxes are separated. Item-code discounts are supported on one product line, and a native full shipping-free code is supported. Combined, automatic, BXGY, multi-line discount allocations, partial shipping discounts and ambiguous native results stop explicitly rather than inventing taxes, discounts or free shipping. This is a bounded acceptance build, not general production-cart coverage.

## Durability and privacy

Quotes are immutable encrypted native snapshots with a 10-minute validity window. The customer’s two-hour capability is hashed in the database, captured from the URL fragment into per-checkout browser session storage and stripped from the URL; it never goes to Whop or grants dashboard access. Preparing payment permanently freezes the quote/account/request body and provider idempotency key. Native payment verification rejects extra Whop tax, buyer fees, refunds, wrong account/amount/metadata and payment after the quoted validity window.

The first order-write intent is committed before provider mutation. Duplicate notifications, concurrent requests and restart processing never repeat an uncertain mutation; they only reconcile the deterministic source reference and canonical tag. Missing or ambiguous proof stays uncertain. Orders are TEST-only with a fake external transaction, no receipt, fulfillment, inventory claim or collected fee. Schema005 is additive and applies only through the protected sandbox bootstrap with existing explicit `APPLY_MULCH_SCHEMA=yes`; ordinary production startup remains migration-free.

The first payment reservation checks quote validity at database wall-clock time after the final paid-access check. A signed shop-redaction request erases encrypted cart payloads, purchase URLs and order-proof content, revokes buyer access and leaves irreversible opaque payment/order-write tombstones. Redaction cannot reset a consumed write intent or make a replacement attempt eligible for replay.

Whop payment-mode checkout configurations can return `currency: null` at the checkout level. The cart validator accepts that optional null value while still requiring the one-time variant to report exact `usd` and the immutable quoted amount; any non-null conflicting checkout currency is rejected. Native payment currency verification is unchanged. This corrects an actual USD32.95 checkout response rejected by the old presence-only guard. If an existing attempt remains `creating`, preserve its original request and retry only that same attempt after this correction is deployed. Do not pay an expired quote or extend its frozen validity window. Reference: https://docs.whop.com/api-reference/checkout-configurations/retrieve-a-checkout-configuration.md.

## Evidence boundary

The new provider adapters, PostgreSQL durability fixtures, route guards and UI helpers passed focused local/mock checks, and the sandbox bundle compiled. The exact native quote permission is now confirmed, including Shopify's included read handle. This does not yet prove refreshed runtime token/scope evidence, an actual native cart quote, fresh fake purchase, signed delivery or matching variant/shipping/tax/discount TEST order. The earlier fixed USD10 acceptance proves only that fixed contract. Runtime reconnect and a fresh bounded cart purchase remain the next native acceptance steps. Production merchant distribution/protected customer data, connected merchant payment routing, usage fees, refunds, subscriptions/renewals and live launch remain separate work.

## Sources

Shopify calculator and native input/proof references are in `SANDBOX-CART-NATIVE-CONTRACT.md`. Optional permission behavior: https://shopify.dev/docs/apps/build/authentication-authorization/manage-access-scopes. Whop current amount/fee/refund semantics: https://docs.whop.com/api-reference/payments/retrieve-payment.
