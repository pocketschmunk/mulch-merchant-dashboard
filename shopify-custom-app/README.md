# Merchant-bound theme app embed source

> **Product route: the merchant deploys into their own app.** Each store's connector ZIP (downloaded from the dashboard's Shopify page) already contains a prepared `extensions/mulch-checkout/` folder bound to that store's public Client ID and shop domain. The merchant links their own Dev Dashboard app (`shopify app config link --client-id ...`) and runs `shopify app deploy` themselves. Mulch never needs a developer account or access to the merchant's app. The operator procedure below is a fallback only and must not be used to deploy into a merchant's app without the merchant's explicit authorization.

This is source for **one merchant's existing Dev Dashboard custom app**. It is not a central Mulch app, a Manus-hosted app, an installed extension, or a ZIP deliverable. The generic extension contains blocked placeholders. Prepare it locally against the configuration pulled from that merchant's existing app; never deploy the generic template.

## Operator steps

Use the authorized Shopify developer account that can manage the existing app. The public client ID identifies it; a client secret or Admin API token cannot authorize Shopify CLI extension deployment. Keep that app's already-selected custom distribution. Do not create another app or select a new distribution to attach this extension.

1. In a dedicated local working directory for the **existing** app, preserve its other extensions and configuration. Review the selected developer organization/account and the exact app's public client ID. Pull/link that existing app with `shopify app config link --client-id PUBLIC_CLIENT_ID`. Do not select “create app,” use `--force`, or replace an existing pulled configuration with a generated example. If the CLI writes a named configuration, use that exact file and select it for subsequent commands.
2. Verify the pulled configuration has the exact application URL `https://mulch-merchant-dashboard.onrender.com`, `embedded = false`, the sole callback `https://mulch-merchant-dashboard.onrender.com/api/shopify/callback`, scopes `read_products,read_orders,write_orders,read_all_orders`, no optional scopes, and webhook API version `2026-10`. Existing apps with only the first three scopes remain supported; their Shopify order access stays limited to 60 days until the updated scope is released and actually authorized. `read_all_orders` extends order access and cannot replace `read_orders` or `write_orders`. Preserve all other existing settings, including subscriptions. Correct a mismatch only through a separately authorized app-configuration review; this helper refuses it rather than rewriting it. Create the app's `extensions/` parent if absent, then run the source helper below with the merchant's actual paid store UUID and canonical `shop.myshopify.com` domain.
3. Inspect the generated public constants and source. With separate authorization to release an app version, the developer can run `shopify app deploy` from that existing app directory (or `shopify app deploy --config NAME` for its named linked configuration). This command deploys configuration and extensions and normally releases a version; it does **not** deploy the dashboard web server. `shopify app deploy --no-release` creates an unreleased version if that is the authorized stage. Preserve all other app extensions; review any proposed deletions instead of accepting them automatically.
4. After the authorized app-version and installation steps, audit the enabled embed on an **unpublished theme preview** at every checkout location. Theme editor `Shopify.designMode` / `request.design_mode` shows disabled, nontransactional controls; test an ordinary unpublished storefront preview separately for the read-only cart handoff. Enabling an embed is not payment activation. A live theme publication, financial/provider change, real shopper checkout or charge requires separate authorization.

### Data access is separate from the scope list

For paid-order write-back and verification, open the same app in the Shopify Dev Dashboard: **Settings → Access requests → Protected customer data access → Manage**. Request **Customer data**, **Name**, **Address**, and **Email**, then select **Request access**. **Phone** is not needed. Merely selecting a field or configuring an API scope does not prove access; verify Shopify's granted access and the native connection.

Apps created in a merchant organization for stores in that organization do not require separate Shopify approval for `read_all_orders`; other app distributions may. After releasing the changed scope configuration, re-authorize the existing Mulch connection. Historical order access does not activate payments or prove that every historical order has been imported: explicit imports remain bounded to 1,000 orders.

Example local source preparation (replace every uppercase placeholder; the output must not exist):

```sh
node /absolute/repository/tools/prepare-merchant-embed.mjs \
  --app-config /absolute/existing-app/shopify.app.toml \
  --client-id PUBLIC_CLIENT_ID \
  --store-id CANONICAL_STORE_UUID \
  --app-origin https://mulch-merchant-dashboard.onrender.com \
  --shop shop.myshopify.com \
  --output /absolute/existing-app/extensions/mulch-checkout
```

The helper requires exact absolute, nonsymlink paths and an existing `extensions/` parent. It writes only the four extension files under the new output directory. It does not generate or overwrite app TOML, read environment credentials, authenticate, spawn Shopify CLI, make provider/API calls, deploy, install, or change a theme. Its intentionally narrow reader accepts ordinary plain-key Shopify CLI TOML, single/basic strings and multiline arrays; unsupported multiline strings or quoted/dotted keys are refused. No secret belongs in this public source or its command arguments.

## Checkout guard and preview audit

Liquid renders the guard only when the prepared shop matches `shop.permanent_domain` exactly. Assets use the block schema and Shopify CDN. The public preset includes only the client ID, store UUID, exact dashboard origin and permanent shop domain. JavaScript independently checks the binding and any available `Shopify.shop`; conflicting presets/singletons fail closed.

The supported surfaces are ordinary cart forms with exact same-origin `/cart` or localized cart actions, the standard `cart` and `CartDrawer-Form` forms, `#main-cart-footer`, `#CartDrawer` / `cart-drawer`, and `#cart-notification` / `cart-notification`. Supported sources are native `button` / `input` controls named `checkout`, the standard `#checkout` / `#CartDrawer-Checkout` controls, and same-origin standard checkout links within those surfaces. Dedicated adjacent replacement buttons are `type="button"`, start disabled, and remain disabled on error. Section replacement is handled by an idempotent MutationObserver and one page-wide checkout lock. Cart add/update/remove controls remain untouched; ambiguous implicit submissions on a checkout-bearing cart form are blocked rather than forced.

Shop-bound CSS hides those ordinary checkout controls and accelerated controls **inside the supported cart surfaces**, even if JavaScript fails to load. It does not hide whole carts, product purchase forms or add-to-cart controls. The Liquid `<noscript>` notice asks the shopper to contact the merchant. Modern CSS `:has()` support must be confirmed in the preview audit. Script failures do not restore native checkout or Shop Pay as an alternate route.

The handler performs only a localized same-origin `GET cart.js`, using a validated `Shopify.routes.root` or `/`, a 15-second abort and bounded JSON parsing. It reuses the existing storefront cart validator exactly: only the existing accepted undiscounted USD one-time cart shape is serialized. Discounts, bundles, selling plans, properties, duplicate variants, unsafe identifiers and other unsupported carts fail closed. The fragment contains only a cryptographic request UUID and `{ variantId, quantity }` items. Prices, PII, credentials, cart tokens and provider IDs are excluded. No cart mutation, cross-origin API call or payment API is made by the embed.

The dashboard server must independently validate the store, current cart/catalog, fees, eligibility and provider configuration before any checkout/payment operation. Public presets and browser validation are not authority. Existing server checkout logic is intentionally unchanged by this scaffold.

There is **no universal coverage claim** for third-party/custom controls, direct checkout URLs, product-page “buy now,” custom accelerated checkout outside these cart surfaces, permalinks, or unrelated apps. The unpublished preview audit must inspect cart page, drawer, notification, mobile/desktop, empty and unsupported carts, keyboard submit, section updates, localized routes, accelerated checkout and missing JavaScript. Any unguarded route is a release blocker requiring a separately reviewed theme-specific change. Do not publish on the assumption that the embed blocks every Shopify checkout path.

## Local checks

```sh
node --check tools/prepare-merchant-embed.mjs
node --check shopify-custom-app/extensions/mulch-checkout/assets/mulch-checkout-embed.js
node --test tools/tests/merchant-embed.test.mjs storefront/tests/connector.test.mjs
```

The tests execute the real embed in a Node VM with a DOM fake and disposable filesystem fixtures. They do not install an app or prove real theme compatibility.

Official operator references: [existing-app config link](https://shopify.dev/docs/api/shopify-cli/app/app-config-link), [theme app extension configuration and CDN assets](https://shopify.dev/docs/apps/build/online-store/theme-app-extensions/configuration), and [app deploy/version release behavior](https://shopify.dev/docs/api/shopify-cli/app/app-deploy).
