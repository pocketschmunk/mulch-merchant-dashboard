# Merchant-created Shopify apps

Mulch's selected Shopify connection model follows the onboarding verified in CrispCheckout's authorized research account on December 3, 2026: each paid merchant creates a Shopify app for their own store, supplies that app's Client ID and Client Secret, and approves its installation. The service remains a standalone Render dashboard. Shopify continues hosting the storefront. This model does not require a shared public Mulch App Store listing. It does not establish that Shopify has approved external customer checkout or waive applicable API, protected-data or payment requirements. [1] [2]

## Merchant setup

From the merchant's Shopify admin, open Settings → Apps and sales channels → Develop apps → Develop apps in the Dev Dashboard. Create a new dedicated app using **Start from the Dev Dashboard**, name it **Mulch Dashboard Sync**, confirm it belongs to this store's organization, and create a version. Set its application URL to the exact Mulch dashboard origin displayed in Store & Shopify and turn **Embed app in Shopify admin** off.

Do not reuse a checkout, sandbox or shared app, or credentials from another store. Existing sandbox apps can have order-writing grants that this strictly read-only connector rejects; leave those apps and their permissions unchanged. This onboarding is reusable for test and production stores, but each store needs its own app credentials and fresh owner authorization. Never copy a test connection, tokens or store binding to a different store.

For the current read-only connector, request only `read_products,read_orders` with no optional scopes, pin webhook/API configuration to `2026-10`, and allow the exact `/api/shopify/callback` URL displayed by Mulch. Release the version before approving an installation. The initial production origin is `https://mulch-merchant-dashboard.onrender.com`; its callback is `https://mulch-merchant-dashboard.onrender.com/api/shopify/callback`. Configure the signed uninstall/privacy webhook subscriptions described in [Shopify integration](SHOPIFY-INTEGRATION.md). Do not substitute a customer's storefront domain as the application URL or callback.

Copy the app's public Client ID and secret from Settings → Credentials. In paid Store & Shopify, the domain must match the selected purchased store. Enter the credentials and use Connect Shopify; approve the install for that exact store in the same tab. A successful return is not proof by itself: Mulch's server must verify the signed callback, initiating session, current paid ownership, granted permissions and Shopify shop identity. Never paste a real secret into a support chat, repository, Liquid file, public environment example or URL.

The original research guide requests additional checkout, customer, script-tag and report scopes. Those are not copied into this read-only adapter: they do not create an order-writing or storefront-installation engine just by being granted. The existing separate TEST theme handoff and sandbox proof are not transferred by this change.

## Server rollout is separate

The new source is opt-in. Existing global TEST-app credentials and default settings continue working unchanged. Do not replace `MULCH_SHOPIFY_CLIENT_ID`, `MULCH_SHOPIFY_CLIENT_SECRET` or the existing independent token encryption key with a merchant's credentials. Per-store app credentials belong only in encrypted server records.

The additive schema is `server/migrations/004_merchant_shopify_apps.sql`, applied only by an approved operator to the confirmed existing dashboard database after schema version 3. It was explicitly installed and verified on the confirmed production dashboard on December 3, 2026. The explicit installer is `node tools/migrate-merchant-shopify-apps.mjs` with the protected database environment and `APPLY_MULCH_MERCHANT_SHOPIFY_APPS_SCHEMA=yes`. Normal startup was restored and does not run this installer; do not repeat the production migration to connect a merchant. The isolated Render sandbox was not changed. An uncertain migration result must be reconciled before retrying.

Enable the merchant-app mode only after its source and schema are deployed and reviewed. `SHOPIFY_MERCHANT_APPS_ENABLED=yes` and the existing `SHOPIFY_SYNC_ENABLED=yes` are required. General paid-owned domains additionally require explicit `SHOPIFY_ALLOWED_SHOPS=paid-owned`; absent that choice, merchant mode remains restricted to the existing TEST hostname. These flags are enabled on the confirmed production dashboard following the reviewed rollout. Normal enabled runtime uses the existing bounded OAuth and official Admin SDK, not a fixture-only adapter. Missing infrastructure or schema remains visibly unavailable. Existing global test-app credentials, encryption key and customer-payment gates were preserved; genuine per-store merchant installation remains unperformed until its owner follows the paid connection flow.

The service permanently binds each public app ID to its owning store. Client Secrets and rotating tokens use separate tenant/app/generation-authenticated encrypted envelopes. Reconnecting with both credential fields blank reuses an existing active saved app; replacing credentials requires a new explicit pair and successful app-correct OAuth. A failed replacement keeps the active app, tokens and snapshots intact. Stored secrets are never returned to the browser. Native refresh and signed webhooks use the active app, not an unfinished replacement.

## What remains separate

This connector does not install a checkout-interception script, create live Shopify paid orders, activate shopper payments, renew customer subscriptions or publish a theme. The separate [Merchant Whop onboarding](MERCHANT-WHOP-ONBOARDING.md) source follows the next Crisp-style country/account/verification step but is not evidence that a real account was created or approved. The remaining checkout engines need their own implementation and provider proof. Mulch's verified seller billing and the previously accepted isolated sandbox purchase remain distinct outcomes.

The owner's chosen Mulch pricing, tax-inclusive cascading fees, pay-before-dashboard rule, cancellation-only customer policy and no-Shop-Pay/no-native-fallback requirement remain in force. The new central Partner app draft can remain unused; no distribution method needs to be selected for it to prepare this merchant-owned connector.

## References

[1]: https://www.crispcheckout.com/dashboard/help/connect-shopify "CrispCheckout authenticated merchant-created app setup, verified December 3, 2026"
[2]: https://shopify.dev/docs/apps/launch/distribution "Shopify custom and public app distribution capabilities and limits"
[3]: https://shopify.dev/docs/apps/build/dev-dashboard/create-apps-using-dev-dashboard "Shopify merchant Dev Dashboard app creation and installation"
