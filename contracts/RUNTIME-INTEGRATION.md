# Executable runtime integration contract

This implementation extends the existing external Render dashboard. A saved editor, passing mocked test or local build is not native verification. Customer payment recovery/dunning is excluded. The shopper financial gates remain unchanged until separately verified activation conditions are met.

## Controller boundary

Prefer `createFeature(options)` returning `handle(req, res, url, context): Promise<boolean>` plus a narrowly scoped `matchesPublic(pathname): boolean` when public/customer endpoints are necessary. Protected merchant routes are under `/api/stores/:storeId/<feature>`. The parent app authenticates the real merchant session, verifies CSRF/origin for every mutation, verifies current paid access, and loads the exact paid-owned store before calling the handler. `context` contains `{session, row}` and can include shared options. Public/customer routes do not inherit merchant authorization: each controller must verify its own durable customer capability, consent, immutable store/account/payment binding and rate limits. A public matcher must not match generic `/api/` or another feature's routes. Do not provide an arbitrary query/financial mutation endpoint.

Factories receive `{pool, env, models, shopify, merchantOnboarding, provider, shopperCheckout, shopperOrders, entitlements}` and optional feature-specific adapters. Missing schema/provider configuration must fail closed with a safe actionable status, without breaking existing health/login/shopper routes. Return precise exports, paths and additional adapter requirements for integration.

## Shared mutation and data rules

All financial operations use the existing fee engine and exact durable store-bound child Whop account. No static fee may replace the lifetime threshold policy. Provider truth, not browser status, proves payment. Ambiguous financial/order operations are not repeated. Preserve immutable payment completion and Shopify write-start markers. Customers can cancel future subscription renewals; refunds are contact-only and owner-issued. Pause is available only if genuinely supported by the provider contract. Never issue a real charge, refund, subscription, provider account change or external marketing send while implementing/testing.

Schema additions are additive, idempotent, uniquely named tables and indexes in each assigned migration. No runtime schema creation or deletion. Native installation is a separate release action. Persist only necessary operational fields; no raw card tokens, provider secrets or bank/identity objects. Public identifiers are not authority. Logs and error responses never contain secrets or customer addresses.

Feature completion is reported in three separate states: executable source implemented; isolated integration tests passed; native production behavior verified. Do not set readiness or advertise live capability solely from the first two.
