# Install the Mulch shopper checkout connector

This package contains a Liquid snippet and JavaScript asset for the merchant’s Shopify theme. Shopify continues hosting the storefront; the public shopper page is hosted on the existing Render merchant dashboard. It is separate from Mulch’s merchant Standard/Premium subscription checkout.

## Download for the selected merchant store

In the paid Mulch dashboard, select the merchant store, open **Settings → Payments → Storefront checkout connection**, and choose **Download this store’s connector (.zip)**. The authenticated download uses that store’s durable UUID and the application’s trusted HTTPS origin. The archive contains the asset, a preconfigured snippet and store-specific installation instructions; it contains no private keys, merchant sessions or payment credentials. Each merchant downloads their own package. It is not a complete Shopify theme and must not be uploaded as one.

Downloads only prepare source files. They neither install a theme nor attest that installation, exclusive routing, a product review or live payments have been verified. No Shopify theme-write permission or new app is required to download it. The existing owner installs the files in their own duplicate unpublished theme.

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

The source supports USD one-time physical, taxable, nonbundle variants. Only explicitly reviewed variants can pay. Maximum ten distinct variants and twenty units each. Selling plans, bundle components, custom line properties, discount allocations/codes, non-USD currency and unsupported shipping/tax arrangements fail closed. Prices, shipping and tax are verified server-side before payment. Inventory is not reserved by this connector. The separate production paid-order controller records native-verified completed checkouts using Shopify inventory policy and deliberately rejects development stores; the portable theme package itself does not write orders or fulfill them.

Before publishing, complete the store’s Shopify read-only connection, durable Whop merchant-account onboarding/verification and exact native product/tax/catalog/shipping review. Configure the separate dedicated shopper payment credentials and explicit payment gates. An enabled button or redirect is not proof of working payments. If the backend is not ready, the page blocks payment and does not send the shopper to another checkout.

## No Shop Pay or fallback

Remove/review accelerated payment controls, dynamic checkout buttons, direct `/checkout` links, alternate cart forms and app-generated checkout paths outside the snippet. Its CSS hides accelerated controls only inside its wrapper. It does not globally intercept all theme/app traffic and does not change Shopify payment-provider settings. Do not declare exclusive Mulch routing until every purchase entry point is reviewed. No native Shopify or Shop Pay fallback is provided.

## Payment acceptance

Use an explicitly approved controlled card purchase only after native setup and review. Confirm authoritative item/quantity/shipping/tax totals, real token/account match, required 3DS, exactly one native payment and the collected Mulch application fee. Confirm ledger success through the scoped status page, not a redirect/SDK callback. Verify that the separate completion worker records the matching production Shopify order; order writing is not fulfillment. Genuine shared-engine sandbox acceptance is documented in `docs/SHOPPER-ORDER-WRITEBACK.md`, but it does not prove a production charge or first-merchant acceptance.

The existing integration store has this connector installed on the unpublished **Mulch Shopper Checkout - Draft** theme (ID `190085038331`). This does not install it on another merchant’s theme, publish a theme or enable payments. Do not publish it onto a live customer store merely to test a disabled backend.
