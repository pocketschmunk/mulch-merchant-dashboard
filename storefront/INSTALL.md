# Install the Mulch shopper checkout connector

This package contains a Liquid snippet and JavaScript asset for the merchant’s Shopify theme. Shopify continues hosting the storefront; the public shopper page is hosted on the existing Render merchant dashboard. It is separate from Mulch’s merchant Standard/Premium subscription checkout.

## Files

Copy `snippets/mulch-shopper-checkout.liquid` and `assets/mulch-shopper-checkout.js` into a duplicate, unpublished copy of the actual customer store theme. This is a connector package, not a complete Shopify theme and not a replacement for the existing Mulch homepage ZIP.

Locate the theme’s cart-page and cart-drawer ordinary checkout controls. Replace the reviewed controls with the snippet, using the actual cart form ID:

```liquid
{% render 'mulch-shopper-checkout',
  mulch_app_origin: 'https://mulch-merchant-dashboard.onrender.com',
  mulch_store_id: 'YOUR-DURABLE-MULCH-STORE-UUID',
  cart_form_id: 'cart'
%}
```

For the existing integration store only, the durable store UUID is `f6fffe8a-c003-43da-a14b-970bcae57664`. Do not copy that UUID into another customer’s theme. Each customer uses the store UUID shown in Mulch Settings → Payments → Storefront checkout connection.

The Render origin must be a fixed HTTPS origin without a path or trailing slash. Confirm the real cart form ID; drawer/page forms may differ. The button begins disabled and is `type=button`, so missing JavaScript cannot natively submit it. The JavaScript reads only same-origin `/cart.js`; it does not mutate cart attributes or trust browser totals for payment pricing.

## Supported initial cart

The source supports USD one-time physical, taxable, nonbundle variants. Only explicitly reviewed variants can pay. Maximum ten distinct variants and twenty units each. Selling plans, bundle components, custom line properties, discount allocations/codes, non-USD currency and unsupported shipping/tax arrangements fail closed. Prices, shipping and tax are verified server-side before payment. Inventory is not reserved; production Shopify order write-back/fulfillment is not implemented by this package.

Before publishing, complete the store’s Shopify read-only connection, durable Whop merchant-account onboarding/verification and exact native product/tax/catalog/shipping review. Configure the separate dedicated shopper payment credentials and explicit payment gates. An enabled button or redirect is not proof of working payments. If the backend is not ready, the page blocks payment and does not send the shopper to another checkout.

## No Shop Pay or fallback

Remove/review accelerated payment controls, dynamic checkout buttons, direct `/checkout` links, alternate cart forms and app-generated checkout paths outside the snippet. Its CSS hides accelerated controls only inside its wrapper. It does not globally intercept all theme/app traffic and does not change Shopify payment-provider settings. Do not declare exclusive Mulch routing until every purchase entry point is reviewed. No native Shopify or Shop Pay fallback is provided.

## Payment acceptance

Use an explicitly approved controlled card purchase only after native setup and review. Confirm authoritative item/quantity/shipping/tax totals, real token/account match, required 3DS, exactly one native payment and the collected Mulch application fee. Confirm ledger success through the scoped status page, not a redirect/SDK callback. Production Shopify paid-order/inventory/fulfillment integration is a separate unfinished requirement.

This package has not been installed or published to any theme by the source release. Do not publish it onto a live customer store merely to test a disabled backend.
