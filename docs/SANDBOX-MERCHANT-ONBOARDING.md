# Merchant-owned Whop sandbox onboarding and cart fees

This release adds merchant-owned Whop child-account onboarding and direct child-account fake checkout to the existing isolated Mulch sandbox. Shopify exclusively hosts the homepage. Render hosts the dashboard and the Whop-based customer handoff. No Manus hosting, Shop Pay fallback, real payment activation or production migration is part of this release.

## Exact sandbox scope

The only accepted merchant owner is the email-verified, currently paid Mulch user `main@mulchcheckout.com`. The only native Shopify shop is `mulch-integration-test.myshopify.com`, ID `gid://shopify/Shop/84411351291`. The platform root is `biz_ErfFBxmtTYn871`. The exact Free Render service is `srv-dc5ook17lnhs73cpc5t0`, in the separate `mulch-sandbox` workspace, at `https://mulch-merchant-dashboard-sandbox.onrender.com`.

`MULCH_SANDBOX_MERCHANT_ONBOARDING_ENABLED=yes` opts in to onboarding. `MULCH_SANDBOX_MERCHANT_CART_ENABLED=yes` requests the new cart flow and fails closed when onboarding or its separate webhook secret is unavailable. `MULCH_SANDBOX_MERCHANT_WEBHOOK_SECRET` must be a native `ws_` secret different from the existing root webhook secret. Existing sandbox guards, exact origins, account bindings and service identity must all match. All four live/readiness flags remain exactly `false`; `WHOP_ENVIRONMENT` remains `disabled`.

The existing customer sandbox API key is server-only. It is not replaced with the seller billing key. Default-off construction and status make no new schema, provider, Shopify or billing calls. Public readiness never means live activation: `readyForPayments` is always `false`; sandbox payouts are unavailable.

## Permanent onboarding and safe retries

`createSandboxMerchantOnboarding({pool, env, models, shopify, entitlements, provider?})` exports the frozen service methods `status`, `connection`, `callback`, `binding`, `paymentTestBinding`, `verifiedBinding` and internal `provisionOnce`, with its `configured` flag.

`status(row)` is database-only and uses the current paid-owned store lease. It does not trigger a billing cache miss or poll Shopify/Whop. Public fields report account-created, verification, card, country-match, checked time and required-action status. They omit child/profile IDs, email, owner/store IDs, raw provider messages, identity information and tokens. Account country matching is a configuration fact, not verified legal country, incorporation, store review or KYC approval.

`connection(row, 'connect')` checks current paid ownership, obtains fresh exact native Shopify identity and validates the exact active root. It persists the immutable create body and key before `POST /accounts`. The top-level `external_id` is `mulch-store:<store UUID>`; verified email, declared lowercase country, title, metadata and `send_customer_emails:false` are frozen. The stable key is `mulch-sandbox-merchant-v1:<store UUID>`. A lost response retains that same intent; only an explicit paid-owner Connect resumes it. A conflict or foreign account mapping cannot be replaced or reassigned.

`connection(row, 'refresh')` requires an already bound child and performs explicit native account/scoped-verification reads. It never creates an account or a hosted link. Payouts always reject with `sandbox_merchant_payouts_unavailable`. Per-store advisory locks serialize service work across processes. Provider I/O is bounded and outside short row-lock transactions; paid lease and immutable identity are rechecked before publication.

`provisionOnce(row)` is an internal finite setup path, not an HTTP action or authentication bypass. It checks for any existing intent under the same merchant service advisory lock and skips it before merchant-provider I/O. The private startup helper is opt-in through `MULCH_SANDBOX_MERCHANT_PROVISION_ONCE=yes` and targets only the already authorized store `4d34a430-95c6-4ca2-9612-bbc841597cb4`. It refreshes genuine paid membership and then calls this internal path. A public Connect racing that billing refresh cannot cause automatic recovery. Restart never replays an uncertain create. Startup logs only a fixed sanitized outcome and discard the hosted URL.

## Provider-hosted onboarding and evidence

The onboarding adapter uses `https://sandbox-api.whop.com/api/v1`, pinned `2026-11-30`, with `GET /accounts/me`, `POST /accounts`, `GET /accounts/<child>` and bounded complete `GET /verifications?account_id=<child>&first=25` pagination. Every verification profile must be scoped to the exact child; parent approval is not inherited. Persisted evidence is normalized and minimized, excluding names, birthdates, documents, addresses, session URLs and arbitrary private fields.

Hosted onboarding remains Legacy-only `POST /account_links`, `use_case:account_onboarding`, with the exact child and server return/refresh endpoints:

```text
/api/stores/<store UUID>/merchant-onboarding/return?state=<nonce>
/api/stores/<store UUID>/merchant-onboarding/refresh?state=<nonce>
```

Both URLs use the exact sandbox Render origin. Only a returned absolute HTTPS URL on `sandbox.whop.com`, without credentials, explicit port or fragment, is accepted. Its legitimate provider path/query and actual future expiry are used, never constructed or guessed. The random nonce is stored only as a hash, bound to owner/store/use case, with a maximum 15-minute lifetime shortened to provider expiry. No hosted URL or plaintext nonce is persisted. Authenticated paid-owner callbacks acknowledge an unexpired state and navigate to Payments; return navigation never approves KYC or payment. The frontend validates hosted URLs and rejects stale asynchronous responses after store/session changes. It does not automatically open or persist a provider URL.

`paymentTestBinding` requires bound version-one evidence no older than five minutes, not from the future, active observed card acceptance, matching account country and exact native shop evidence. Provider-normalized eligibility additionally requires complete account controls/actions, no unresolved card-blocking action, pending merchant-of-record or card restriction. It obtains fresh native Shopify proof and rechecks paid lease/evidence. KYC is not fabricated or treated as universally required for a bounded fake card test when the actual rail is active. Optional `verifiedBinding` additionally requires approved complete child-scoped KYC and current consent.

Call native-backed eligibility outside another Shopify advisory callback. The separate fee transaction reuses the same pure card/freshness/evidence predicate on its locked current merchant row before the first payment marker and again at final publication. A stale pre-lock binding is not irrevocable charge authorization. Started retries preserve their original fee, request key and start time; they never recalculate a new charge after quote expiry.

## New cart payment and exact fee flow

Only new requested merchant-mode attempts use `merchant-v1` and provider metadata flow `mulch-sandbox-merchant-cart-v1`. Existing accepted parent-account carts and their TEST orders remain historical and are never replayed. Migration 007 adds the immutable flow discriminator with legacy `parent-v1` default; legacy provider request bodies and keys remain unchanged.

New checkout is a direct charge on the bound child, with the platform application fee on its inline variant. No platform charge followed by a transfer is used. The frozen native Shopify total already contains its shipping, discounts and tax. Mulch does not claim Whop remits Shopify-calculated tax. Bounded USD0.50–500, one-time product/quantity and fictional address rules remain unchanged.

The isolated fake-only fee ledger uses 2.8% below $50,000, 1.5% from $50,000, and 0.5% from $250,000 lifetime per-store Mulch gross. The whole crossing payment gets the lower rate; earned rates never rise. Fees are calculated on the entire captured gross including tax, using exact integer minor units and the existing policy. Reservation atomically persists an immutable fee, exclusive pending slot and first cart creating/request/start marker. Paid lease, consent, quote or card-evidence expiry rolls the whole transaction back before a provider creation marker is committed.

Native `GET /payments/<id>/fees` must return a complete bounded page. Only exact USD application-fee settlement and an actual valid ISO `collected_at` can release the pending slot. The documented PaymentFee schema does not require an ID; omitted IDs are allowed, while provided IDs must be valid and unique. Malformed entries/timestamps, partial pagination, missing collection or a mismatched amount never prove collection. Fake gross is counted once even while collection is pending, and a TEST order is gated on exact collected-fee readiness.

The new `/api/sandbox-merchant/webhooks` receiver has a separate secret and requires child-resource events, native child ID, checkout configuration ID, exact metadata/fee/gross/policy/account mapping and a valid signature. Signed intake correlates immutable saved bindings even after a paid lease expires, so historical receipts are not discarded. Buyer access, payment creation and order processing still require fresh paid/native access. It never routes a child event through the root hook.

## Installation and proof status

Migrations 006 and 007 are additive and explicitly installed by the isolated sandbox bootstrap. They do not activate production fee analytics, attestations, review, payment flags or payouts. Normal production startup remains migration-free. Immutable mapping, first child, fee, flow and request fields are trigger-protected.

Focused offline fixtures use the existing disposable localhost PostgreSQL harness, run sequentially:

```sh
bash tools/test-isolated.sh \
  server/tests/sandbox-merchant-whop.test.mjs \
  server/tests/sandbox-merchant-onboarding.postgres.test.mjs \
  server/tests/sandbox-cart-fees.postgres.test.mjs \
  server/tests/sandbox-merchant-provision.test.mjs \
  server/tests/sandbox-merchant-cart-checkout.postgres.test.mjs
pnpm check
pnpm build
```

Other focused provider/webhook, legacy cart/API and client tests cover direct-charge bodies, receipt correlation, optional fee IDs, timestamps, no-root-fallback, separate secrets and store-safe UI. Synthetic native transports and evidence are fixture-only; test passes are not native account, collection, order or refund proof.

On December 2 the exact sandbox root was natively read, and `GET /permissions` pinned `2026-11-30` returned all six requested grants true: `company:create_child`, `company:balance:read`, `identity:read`, `developer:manage_webhook`, `payment:basic:read`, `payment:manage`. No additional key/scope request is needed on that evidence. A real hosted-link-specific rejection, pending card rail or indispensable owner input must still be reported honestly. No documented fake-KYC force approval is assumed.

Native child creation, new child webhook setup, direct-child fake checkout, actual collected fee, signed payment, TEST order, refund and reconciliation are separate outcomes until genuine evidence exists. Positive native tax/discount acceptance, sandbox payouts, production merchant distribution and live activation remain unproven/outside this stage. Refund/reconciliation is not implemented by this release and historic accepted orders must never be refunded or replayed to make a fixture pass.

Official references: [Enrollment](https://docs.whop.com/developer/platforms/enroll-subaccounts), [Accounts](https://docs.whop.com/api-reference/accounts/create-account.md), [Child payment collection](https://docs.whop.com/developer/platforms/collect-payments-for-subaccounts), [Account links](https://docs.whop.com/api-reference/legacy/account-links/create-account-link.md), [Permissions](https://docs.whop.com/api-reference/permissions/check-permissions.md), [Payment fees](https://docs.whop.com/api-reference/payments/list-payment-fees.md), [Webhooks](https://docs.whop.com/api-reference/webhooks/webhook), [Sandbox](https://docs.whop.com/developer/guides/sandbox.md).

## Native account contract correction

The December 2 native child read exposed a fixture assumption: `merchant_of_record` belongs directly to Account, not `payment_controls`. The corrected adapter reads only that documented top-level field. Explicit `null` means Whop remains merchant of record and the account cannot switch; `whop` and `account` are documented non-pending values. Missing, unknown or `pending` values still prevent fake-card eligibility. A fabricated nested field never supplies missing top-level evidence. Payment controls separately require actual `restricted_payment_methods` evidence, and blocked actions/card methods still deny eligibility. No account preferences, tax remitter, KYC, payout or live-payment setting is changed. Existing stored evidence must be explicitly refreshed before a new checkout can use the corrected native interpretation. See [Retrieve Account](https://docs.whop.com/api-reference/accounts/retrieve-account.md).
