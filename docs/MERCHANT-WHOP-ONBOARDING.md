# Merchant Whop onboarding

Mulch follows CrispCheckout’s current store-specific onboarding model: after a paid merchant verifies their Shopify store, Connect payments provisions a separate Whop child account for that store using their verified Mulch login email. Each store has its own stable account binding and balance; several stores may share a Whop login. The merchant cannot paste an existing standalone business ID/API key, reassign an account or disconnect it themselves. This source work does not create or verify an actual account. [1] [2]

## Merchant steps

In Settings → Payments, select the actual registered country of the person or company that will verify with Whop. This is a declaration, not evidence of approved country or a guarantee that Whop supports the region. Connect payments opens the bound store’s Whop-hosted identity, business and bank setup in the same tab. Identity documents and bank details are entered at Whop, not in a Mulch form.

A return to Mulch acknowledges navigation only. Refresh verification explicitly reads current provider evidence; Continue verification opens the same account’s hosted onboarding rather than creating another account. A pending or expired verification cannot be represented as a live payment connection. Manage payouts opens the verified bound account’s hosted portal; Mulch does not issue withdrawals or transfers. Account/country corrections require support, not a self-service reset.

## Server requirements and rollout

The source remains disabled by default for unconfigured installations. The confirmed production merchant dashboard deployed the reviewed onboarding source on December 3, 2026, explicitly installed and verified additive schemas 4 and 5, installed the dedicated parent-bound key and enabled both merchant modes. Normal startup was restored to `node server/src/start.js`; the temporary migration approval was revoked. No merchant account, hosted link, KYC submission, charge or payout was created during that rollout.

Merchant use still requires genuine paid-store records and fresh native Shopify ownership. The schema-5 installer is `node tools/migrate-merchant-whop.mjs`, requiring the approved protected database environment and `APPLY_MULCH_MERCHANT_WHOP_SCHEMA=yes`. It verifies the existing dashboard and Shopify schema 3 first; it is not a normal startup command. Do not repeat the completed production migration merely to connect a merchant. Merchant-created Shopify app schema 4 and configuration are documented in [Merchant-created Shopify apps](MERCHANT-CREATED-SHOPIFY-APPS.md).

Reviewed runtime variables are:

```text
APP_ORIGIN=https://mulch-merchant-dashboard.onrender.com
MULCH_MERCHANT_WHOP_ONBOARDING_ENABLED=yes
MULCH_MERCHANT_WHOP_PARENT_ACCOUNT_ID=biz_9mMz04b8KEJcd7
MULCH_MERCHANT_WHOP_API_KEY=<new dedicated server-only Account API key>
```

The key must belong to the confirmed Mulch parent account. Create a new custom Account API key with `company:create_child`, `company:basic:read`, `company:balance:read` and `identity:read`, not an Admin key, seller-subscription read key, unrelated account, sandbox key or existing customer checkout credential. Balance read is required for the account capabilities, payment controls and required actions used by readiness checks; it does not authorize moving funds. Hosted links require an API key whose company owns the submerchant. The supported Legacy account-link reference lists no separate named link scope, so this guide does not invent one or claim every permission was natively checked. No API key is present in this package. [3] [4] [5] [7]

The production API origin is fixed to `https://api.whop.com/api/v1`. Account creation/retrieval use `Api-Version-Date: 2026-12-01`; verifications use `2026-11-30`; hosted links use `2026-11-25`. Account links are the documented supported Legacy-only resource, with exactly `account_onboarding` or `payouts_portal`; account and verification operations use the Current API. Hosted redirect URLs must be unexpired and on exact `https://whop.com`, with no sandbox or arbitrary-host fallback. [3] [4] [5] [6]

## Durable ownership and verification

Before account creation, the server saves an immutable request and stable idempotency key bound to the purchased store, verified initial email, chosen country, owning user, actual Shopify domain/GID, Mulch origin and confirmed parent. A timeout or lost response retains that intent; resuming uses the same external ID, email and request, never automatic account reassignment. Mapping and native account identity remain durable even when a paid lease expires. Refresh never provisions an account. [2]

Provider operations run only after fresh native Shopify identity and current durable verified paid ownership, with bounded locks/deadlines and a final paid/session recheck. Verification records and owners are read completely within bounded pagination. Actual relevant verification country, rather than the configured account country alone, supports country approval. Unknown or missing payment capabilities/actions remain unavailable; no raw profiles, documents, bank data, credentials or provider errors are exposed in the dashboard. Hashed, expiring, single-use return state binds the store, owner, session and purpose; returning cannot mark KYC approved.

Live customer collection remains separately disabled: every public onboarding result has `readyForPayments:false`. Identity verification, account capability, store review, fee-policy consent and owner-approved live checkout are distinct. This package does not install the storefront interception script, port the production shopper order writer, renew shopper subscriptions, publish a theme or change the separate Mulch subscription checkout. It does not alter Mulch’s prices, cascading fees, no-Shop-Pay policy or cancellation-only/refund-contact policy.

Settings → Setup check reports saved local infrastructure, account and verification evidence separately from blocked customer collection. Refresh checks performs no native onboarding action; use Refresh verification explicitly in Payments settings. A successful parent-key identity read proves the exact parent, not every child-account or hosted-link permission.

## References

[1]: https://www.crispcheckout.com/dashboard/help/connect-payments-verify-whop "CrispCheckout authenticated current merchant payment onboarding, verified December 3, 2026"
[2]: https://docs.whop.com/developer/platforms/enroll-subaccounts "Whop platform-owned subaccounts, stable external IDs and per-store onboarding"
[3]: https://docs.whop.com/api-reference/accounts/create-account "Current Whop account creation and company-create-child permission"
[4]: https://docs.whop.com/api-reference/verifications/list-verifications "Current Whop verification pagination and identity-read permission"
[5]: https://docs.whop.com/api-reference/legacy/account-links/create-account-link "Supported hosted onboarding and payouts account links"
[6]: https://docs.whop.com/api-reference/stability "Whop Current and supported Legacy-only API resources"
[7]: https://docs.whop.com/api-reference/accounts/retrieve-account "Account capability, payment control and required-action visibility requires company-balance-read"
