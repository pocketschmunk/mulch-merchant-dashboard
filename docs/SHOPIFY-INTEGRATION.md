# Shopify Store Sync integration

This phase is a nonembedded, read-only adapter for the existing paid-only merchant app. Source tests do not prove a native installation. Configuration alone must never show a store as connected, and imported Shopify orders must never enter Mulch's fee ledger or be presented as Mulch-captured payments, verified fulfillment, customer checkout, payment activation, or recurring engine evidence.

## Server interface and route wiring

Import `createShopify` from `server/src/shopify.js` and construct it with `{pool, env, models}` using the existing PostgreSQL pool and actual `Models` instance. Do not inject `transport` in production; that optional object exists only for native mocked tests. The official runtime GraphQL client is exactly `@shopify/admin-api-client@2.0.1`. Install this dependency through the existing pinned package manager and update its lockfile separately. Normal server startup must not apply migrations.

The returned frozen interface is `configured`, `begin(session,row,input?)`, `validateCallback(url)`, `callback(req,url,session)`, `status(row)`, `sync(session,row)`, `products(row)`, `orders(row)`, `sales(row)`, `refreshSales(session,row)`, `webhook(req)` and `withVerifiedOwnership(session,row,work)`. All store rows are genuine paid-owned rows from `models.storeRow`, not browser declarations. `session` must be the existing `auth.session(req)` result. Authentication alone does not grant Shopify access. The ownership helper invokes bounded work with only `{shop,shopId,deadline}` after a fresh exact identity and paid-session check, outside a database transaction and without exposing access tokens.

Paid-owned `GET /api/stores/:id/shopify/sales` exposes the current published order snapshot and exact per-currency Shopify-reported sales totals. CSRF-protected `POST /api/stores/:id/shopify/sales-refresh` accepts only `{}` and returns normal Shopify status after the existing bounded import or recent-success coalescing. Neither route accepts query parameters. Successful imports younger than 60 seconds are reused only after durable session/paid-store checks under the same shop lock; explicit Settings sync remains unconditional. Home/Analytics sales views refresh while visible, not through an unattended worker. Their rolling 60-day/1,000-order coverage, test exclusions, legacy missing-field handling, separate Mulch fee evidence and native installation boundary are documented in [Merchant Shopify sales](SHOPIFY-SALES.md).

For the connect mutation, the parent first performs the existing real-session, exact-origin/CSRF and active-paid checks, rejects extra body fields, verifies any supplied `shopDomain` equals the owned row's domain, then calls `begin(session,row)`. It returns `{url,state:'authorization_pending'}`. The URL uses only the trusted configured origin for `/api/shopify/callback`, the exact shop allowlist, offline mode, and the two permitted scopes. The adapter also rechecks the durable verified session and paid store under transaction locks.

Handle `GET /api/shopify/callback` before the normal paid store route matcher. **First await `validateCallback(url)`**, before loading a browser session or making a provider request. Legacy mode verifies its configured global-app HMAC here; merchant mode checks structure and obtains the correct secret later only from the opaque initiating-session-bound pending state. Then load the genuine `auth.session(req)`, reject absent sessions, call `entitlements.refresh(session.user)`, require `hasAccess===true`, and call `callback(req,url,session)`. The callback verifies the app-correct HMAC and paid initiating ownership before atomic state consumption and exchange; it rechecks paid ownership before committing the actual app credentials. Pending replacement failures preserve the prior active app and snapshots. On success it returns only `{storeId}`. Redirect only to fixed `/dashboard/settings/shopify`, never a query-supplied destination. Send no-store and no-referrer headers; do not log callback query strings.

Route paid-owned status/products/orders through `status(row)`, `products(row)`, and `orders(row)`. Route the explicit sync mutation through the existing origin/CSRF guard before `sync(session,row)`. A completed or bounded partial sync returns the status shape. Expected provider failures also return that shape with `sync.state:'error'` and a fixed sanitized message; authentication, paid-store, missing-connection, and busy errors remain application errors. Check `sync.state`, not merely HTTP success. No dashboard route becomes public, and no Standard/Premium or purchased single-store binding changes.

Route `POST /api/shopify/webhooks` before session/CSRF/payment middleware and pass the **unconsumed raw Node request stream** to `webhook(req)`. Do not call the ordinary JSON reader first. Return a 2xx JSON acknowledgement only after its database transaction commits. Invalid HMAC returns 401; invalid/oversized input rejects; a concurrent operation returns retryable 503 without storing a receipt. Do not turn failures into acknowledgements. Shopify will retry; a committed uninstall/redaction tombstone cannot be resurrected by an older callback or sync.

The status shape is:

```js
{
  configured: Boolean,
  connected: Boolean,
  status: 'not_configured' | 'unconnected' | 'authorization_pending' |
          'connected' | 'reauthorization_required' | 'uninstalled' | 'redacted',
  shopDomain: String,
  shopId: String, // optional actual gid://shopify/Shop/... identity
  apiVersion: '2026-10',
  scopes: ['read_products', 'read_orders'],
  orderWindowDays: 60,
  sync: {
    state: 'never' | 'running' | 'completed' | 'partial' | 'error',
    lastSyncedAt: String | null,
    products: Number,
    orders: Number,
    truncated: Boolean,
    message: String // optional fixed sanitized text
  }
}
```

Before connection, scopes describe the requested permissions; after connection they are provider-validated granted permissions. Products/orders return this same metadata plus `{items:[...]}`. They remain paid-owned even when empty. When disabled, both list methods fail with explicit `shopify_not_configured` 503 before any model or additive-table query; existing application authentication/paid-owned route guards remain required. A failed sync preserves the prior snapshot and its last successful timestamp/counts. `lastSyncedAt` records both completed and explicitly marked bounded partial snapshot publications. A crashed `running` operation becomes an honest interrupted/error status after 30 seconds without inventing provider success.

Products contain only `id,title,handle,status,updatedAt,source:'shopify-read-only'`. Orders contain `id,name,createdAt,updatedAt,currencyCode,displayFinancialStatus,displayFulfillmentStatus,currentTotalPrice,currentSubtotalPrice,currentTotalTax,source:'shopify-read-only',mulchPaymentVerified:false,shopifyFulfillmentVerified:false`, plus the December 4 sales fields `test,cancelledAt,totalReceived,totalRefunded,currentShippingPrice,currentTotalDiscounts`. New money/test fields missing in older snapshots remain nullable/unknown until refreshed. Each money object is `{amount:'12.34',currencyCode:'USD'}`; decimal amounts and currency codes remain strings, never binary floats or fee `grossMinor` evidence. Private exports retain the added fields while preserving old exports. Display statuses are provider-reported informational fields, not proof of payment capture or fulfillment by Mulch.

## Fail-closed environment

The settings below describe preserved legacy global TEST-app mode. The opt-in merchant-created model is documented in [Merchant-created apps](MERCHANT-CREATED-SHOPIFY-APPS.md): `SHOPIFY_MERCHANT_APPS_ENABLED=yes`, existing `SHOPIFY_SYNC_ENABLED=yes`, trusted `APP_ORIGIN`, the existing independent encryption key, and explicitly applied schema 4. Its default allowed shop remains the TEST domain; only explicit `SHOPIFY_ALLOWED_SHOPS=paid-owned` accepts canonical purchased merchant domains. Credentials then come from encrypted app/generation-bound server records, not global app variables. Enabled merchant mode uses the same bounded OAuth exchange and official runtime Admin SDK, while all source tests inject synthetic responses. Enabling source flags is not a live installation or payment approval.

All six settings must be valid together:

```text
APP_ORIGIN=https://<exact existing dashboard origin>
MULCH_SHOPIFY_CLIENT_ID=<existing app client ID>
MULCH_SHOPIFY_CLIENT_SECRET=<existing app client secret>
MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY=<dedicated 32-byte canonical padded base64 key>
SHOPIFY_SYNC_ENABLED=yes
SHOPIFY_ALLOWED_SHOPS=mulch-integration-test.myshopify.com
```

`APP_ORIGIN` must equal its URL origin exactly: HTTPS only, no trailing slash, path, query, fragment or embedded credentials. Neither Host/forwarded headers, NODE_ENV nor a development/public bypass supplies it. The callback and webhook are exactly `${APP_ORIGIN}/api/shopify/callback` and `${APP_ORIGIN}/api/shopify/webhooks`. The shop allowlist is intentionally **one exact test hostname**, with no comma-separated additional shops or implicit normalization. General merchant distribution needs a separately authorized implementation/configuration change.

Generate the token key privately using a cryptographically secure random 32-byte source. Keep it separate from the Shopify secret and any other application secret. Do not publish it, commit an environment file, print it in logs, or return it through public readiness. Losing/replacing this key requires reauthorization; there is no plaintext/nonexpiring/Admin-connector fallback. Existing `APP_ORIGIN`, auth, email, billing, database settings, public checkout and disabled customer payment flags stay unchanged.

The same independent key also protects privacy exports and domain-separated keyed suppression/request/receipt hashes. **Retain it across uninstall/reconnect. Do not replace it merely to reconnect or rotate tokens:** existing suppression must remain effective and pending exports decryptable. Loss of this key blocks a safe restart of order sync; keep sync disabled until an authorized privacy-preserving recovery/rekey procedure is established. This source fix does not implement a key-rotation procedure.

## OAuth, identity and refresh behavior

The callback rejects every duplicate decoded parameter name, legacy `signature`, unexpected parameter, malformed encoding/control character, ambiguous HMAC and malformed provider field. Permitted unique fields are `shop,code,state,timestamp,hmac` plus optional well-formed `host`. HMAC is constant-time SHA-256 over sorted decoded fields serialized using Shopify's official Node query convention, excluding `hmac`. Hex signature, shop grammar/exact allowlist, a canonical random 43-character state and an integer timestamp within five minutes are mandatory. `host` is never an outbound request target or redirect origin.

Only SHA-256 state and SHA-256 of the initiating session CSRF token are stored, with user/store/shop, connection generation, ten-minute expiry and single-use consumption. There is no auth-source edit or second session cookie. The existing durable verified session is rechecked from `mulch_auth_sessions`/`mulch_users`. Expired/revoked/unpaid sessions, superseded states, changed domains and canceled per-store entitlements fail before credentials can commit.

Initial token exchange is a server-side form POST to the exact allowlisted shop's `/admin/oauth/access_token` with `client_id,client_secret,code,expiring=1`. The adapter requires access token, refresh token, numeric access/refresh expiry durations, and **exactly** `read_products,read_orders`; online associated-user responses and nonexpiring responses are rejected. An actual GraphQL `Shop.id`/`Shop.myshopifyDomain` and `currentAppInstallation.accessScopes` verify identity and grants. Unique shop-domain and Shop GID constraints persist through uninstall/redaction; a provider identity cannot move across stores or owners.

Tokens are encrypted independently with AES-256-GCM, random 12-byte IVs, authentication tags and versioned AAD binding the exact shop, store UUID and access/refresh use. Token rotation is serialized by a PostgreSQL session advisory lock across exchange/refresh/sync/webhooks. Access is refreshed when less than 45 seconds remain, with form fields `client_id,client_secret,grant_type=refresh_token,refresh_token`. Require and atomically replace the entire returned expiring pair after identity/scope and current paid-session checks. Do not add `expiring` to the refresh grant or fall back to a nonexpiring token. Known 401/403 revocation clears both credentials and requires reauthorization. Runtime performs no unattended background scheduling; an idle connection whose refresh token expires must reconnect.

## Snapshot and resource bounds

Runtime reads use the official lightweight Shopify Admin GraphQL SDK, pinned to `2026-10`; there are no raw Admin API calls, mutations, webhook-registration writes or additional scopes. Success responses must report the exact API version, preventing silent version fall-forward. Each dataset has at most five cursor pages of 200 records, hence at most 1,000 products and 1,000 orders. Orders query only the explicit trailing 60-day creation window ending at sync start. The whole sync has a 24-second provider/publication budget; OAuth callback has a 22-second exchange budget. Each network call has a seven-second maximum, OAuth bodies are limited to 64 KiB, and GraphQL response bodies to 2 MiB. GraphQL throttling has at most two bounded retries, inspected cost, and bounded low-budget backoff. Refresh may retry one transient network/429/5xx failure; code exchange is not retried automatically.

All queries omit customers, email, phone, billing/shipping addresses, payment transactions, gateway details, custom attributes, notes and tags. Provider objects are projected into whitelisted records; raw bodies/tokens/errors are never persisted, returned or logged. Unexpected GraphQL errors do not become successful empty snapshots. Both datasets finish in memory before one transaction publishes their pointer/counts/timestamp and removes the old snapshot. Any provider/validation/authorization/deadline failure preserves old completed data. A cap-limited successful read publishes `partial/truncated:true` honestly.

Configure the parent's PostgreSQL pool with a finite connection-acquisition timeout, and keep server/request timeout above the bounded sync budget. SQL transactions use three-second lock and five-second statement timeouts; no network request runs inside a database transaction. The advisory lock covers the finite provider operation. It fails fast on contention, including webhook deliveries, which must retry without being prematurely acknowledged.

## Additive schema and privacy/lifecycle

Apply the complete `server/migrations/003_shopify.sql` explicitly after the existing migrations/fee ledger. It adds `mulch_shopify_connections`, `mulch_shopify_oauth_states`, `mulch_shopify_products`, `mulch_shopify_orders`, `mulch_shopify_webhook_receipts`, `mulch_shopify_order_suppressions`, and `mulch_shopify_privacy_requests`, and records migration version 3. Existing reserved `mulch_app_products`, fee tables and auth schemas are untouched. This is the complete initial additive schema, not an automatic upgrade to a previously installed partial version 3; normal startup remains migration-free.

`tools/migrate-shopify.mjs` requires the existing dashboard prerequisite tables and explicit `APPLY_MULCH_SHOPIFY_SCHEMA=yes`. For the controlled Free Render installation, temporarily use the **Node-only** Docker override `node tools/start-with-shopify-migration.mjs`; this deliberately invokes only that additive installer and starts the app after success. Restore `node server/src/start.js` immediately after schema verification. Never leave the migration entry point as the normal startup or use a shell-quoted override: this service's Docker-command parsing treated the quoted shell body as a literal executable and rejected it before any schema action. The isolated migration-process fixture verifies all seven tables/version 3, real HTTP health and unchanged anonymous access denial.

The connection is keyed by paid store UUID and permanently bound owner/domain/Shop GID. Tokens and expiries are server-only; public status builds a fixed whitelist. Snapshot tables are separate from all Mulch payment/fee evidence and have a shared published snapshot UUID. Webhook receipts contain webhook ID, exact domain, expected topic, received time and a domain-separated keyed fingerprint of normalized obligation IDs, never payloads or customer identities. A reused delivery ID with different normalized obligation metadata is rejected.

Only `app/uninstalled`, `customers/data_request`, `customers/redact`, and `shop/redact` are supported. HMAC is base64 SHA-256 over raw bytes, verified constant-time before minimal JSON identity inspection; signed bodies are limited to 64 KiB and never retained. Because Shopify signs the body rather than delivery headers, handlers corroborate payload shop ID/domain and topic-specific shape against the permanent binding. Shop/order/request resource IDs accept positive safe-integer numbers or canonical positive decimal strings of at most 32 digits; ambiguous/unsafe numbers, leading zeroes, GID-shaped input and malformed IDs reject. Privacy order arrays have a 1,000-entry cap before deduplication. Customer IDs, email, phone, first/last names and profiles are neither retained nor echoed. Order `name` is the already-whitelisted order reference, not a customer name.

`customers/redact` transactionally removes the requested Order GIDs from **all** snapshot versions, recomputes the current published order count without changing the last sync timestamp/state, and scrubs those records and raw order IDs from every queued encrypted export for the exact signed shop. `mulch_shopify_order_suppressions` retains only `(store_id,order_hash,created_at)`, where HMAC-SHA256 binds a dedicated privacy use, exact shop/store/Order GID. Filtering occurs inside the publication transaction before any order can be exposed, under the advisory lock shared by begin, exchange, refresh, sync and webhooks. A later sync cannot reimport the erased orders; provider cap/truncation still produces an honest partial state. Erasure, export replacement, suppression and receipt commit together or roll back. Busy/failed/unbound erasure deliveries return retryable 503 without a receipt, never false success. Export scrubbing is batch-bounded and checks a finite work deadline; failure cannot leave an acknowledged partial erasure.

`customers/data_request` **queues an actual captured export**, not a fulfilled request. `mulch_shopify_privacy_requests` has a unique `(shop_domain,shop_id,request_id)` binding; records the first receipt, fixed `shopify-read-only` source, exact store (or NULL if unbound), normalized requested Order GIDs, keyed original-request fingerprint, received time, 30-day deadline, `pending_operator_action` status and actual export order count. The export contains only matching records from the currently published snapshot, its snapshot UUID/state/truncation, and exact source/shop/store/request binding. It does not make new provider reads or fabricate unavailable/older orders. AES-256-GCM with random IVs and dedicated `mulch-shopify:privacy-export:v1` AAD authenticates the source, shop domain, Shop GID, store UUID and request ID. Both encryption and decryption independently enforce a **1 MiB** plaintext/ciphertext bound; the token decryptor's separate 4,096-byte limit is unchanged. Requests deduplicate by both delivery ID and validated request ID. Retries after erasure/fulfillment never regenerate an old export. Acknowledgement means only durable receipt/queue commit and returns `privacyState:'pending_operator_action'`; no merchant status/API contract is expanded.

For a valid request received before the shop has a verified bound identity, an empty encrypted export is queued with NULL store and an explicit pending operator obligation. It never reads another store, binds ownership, grants dashboard access, or claims fulfillment. After terminal shop redaction, new data requests remain pending with no retained export. Operators must review unbound/purged requests and respond appropriately using the validated request ID and Shopify/merchant's authorized privacy process; this app deliberately does not retain a customer contact address.

Uninstall clears tokens, snapshots and OAuth state, increments generation and retains identity **plus suppression and pending privacy exports/obligations**. Reconnection is permitted only for the same identity and continues suppression. `shop/redact` terminally purges snapshots, tokens, OAuth state, suppression, all queued exports and requested Order GIDs for that exact shop. It retains only the permanent tenant tombstone, minimal receipts and request/deadline/status tombstones; pending requests are **not** relabeled fulfilled merely because their export was purged. The terminal connection cannot reconnect.

**Minimal order reads are still Shopify level-1 protected customer data.** Omitting direct-identifying fields does not remove Shopify's app-category/distribution/access-declaration/review requirements. Resolve the actual app organization and appropriate protected-data access before native order testing/public use; do not choose irreversible custom distribution merely to bypass this gate. This source implements bounded order-only erasure/exports and a manual operator path, not broader customer-profile ingestion, fully automated privacy fulfillment, or Shopify review approval. [1] [8]

### Internal operator fulfillment (not a dashboard or owner API)

`tools/shopify-privacy.mjs` is a privileged server-only CLI. It requires the reviewed target `DATABASE_URL`, the **existing** `MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY`, and explicit `PROCESS_SHOPIFY_PRIVACY=yes`. It never uses Shopify credentials/provider APIs, sends data/email, or bypasses merchant authentication/payment gates. Load these settings through the server's authorized secret mechanism; do not paste credentials or keys into commands/logs. **None of these commands has been run against a live database.**

From the repository root in the authorized server operator environment, replace the quoted uppercase placeholders with the exact scope from pending metadata (`unbound` only for NULL store):

```sh
# List up to 100 earliest pending requests: binding/deadline/count metadata only.
PROCESS_SHOPIFY_PRIVACY=yes node tools/shopify-privacy.mjs pending

# Creates a new exclusive 0600 file. Sends nothing; leaves the request pending.
PROCESS_SHOPIFY_PRIVACY=yes node tools/shopify-privacy.mjs export \
  --id 'QUEUE_UUID' --shop mulch-integration-test.myshopify.com \
  --shop-id 'gid://shopify/Shop/SHOP_NUMBER' --store 'STORE_UUID_OR_unbound' \
  --output /secure/operator-directory/new-request-export.json

# Only AFTER the operator actually delivers the authorized response:
PROCESS_SHOPIFY_PRIVACY=yes node tools/shopify-privacy.mjs fulfill \
  --id 'QUEUE_UUID' --shop mulch-integration-test.myshopify.com \
  --shop-id 'gid://shopify/Shop/SHOP_NUMBER' --store 'STORE_UUID_OR_unbound' \
  --delivery-confirmed
```

Export uses the same exact source/shop/store binding and advisory lock, authenticates the encrypted export and writes only a **new**, exclusive file with mode `0600`. It leaves the request pending and sends nothing. `fulfill` requires explicit `--delivery-confirmed`, records the operator-confirmed fulfillment time, and removes the queued ciphertext/order IDs; it has no implicit success path. Purged requests cannot produce an export but still need an operator response; only explicit real delivery confirmation can close them. Existing files are never overwritten. Do not place exports in web/static directories, logs, source control or public storage. Securely delete operator-created files immediately after the authorized response, and coordinate later erasure requests to remove any remaining operator-held copies; database scrubbing cannot delete copies already taken out of the server by an operator.

The user's server operator must review pending requests regularly, establish the legitimate merchant/customer delivery route externally, accurately disclose the captured order-only/60-day/cap limits, and complete the response/actions **within 30 days**. There is no email outbox, scheduler, automatic reminder, external sending or new unpaid dashboard route. **The public-launch operator process/delivery arrangements are not configured or proven by these source changes**; name a responsible operator and test that process before public launch. Listing/creating an export or a 2xx webhook acknowledgement is not fulfillment.

With both `SHOPIFY_MERCHANT_APPS_ENABLED=yes` and `SHOPIFY_ALLOWED_SHOPS=paid-owned` explicitly present in the privileged operator environment, `pending` lists the earliest 100 obligations across merchant domains and export/fulfill accepts an exact canonical merchant domain. Replace the TEST example's `--shop` with that actual request's domain; retain its exact Shop GID, store UUID or `unbound`, source and request ID. Locking and AES-GCM decryption use that same domain and scope. Default or partial opt-in remains TEST-only. These operator commands have not been run against production; they expose no dashboard route and neither send data nor confer paid access.

## Configuration-only subscriptions

Set the existing app's released nonembedded configuration, not runtime Admin mutations. Keep Shopify-managed installation (`use_legacy_install_flow=false` or omitted), released scopes `read_products,read_orders`, webhook version `2026-10` and the exact callback allowlist. Do not combine app-specific uninstall subscriptions with the legacy-install flag. This is a configuration example, not a released app/version or proof of subscription:

```toml
[access_scopes]
scopes = "read_products,read_orders"
use_legacy_install_flow = false

[auth]
redirect_urls = ["https://<exact existing dashboard origin>/api/shopify/callback"]

[webhooks]
api_version = "2026-10"

[[webhooks.subscriptions]]
topics = ["app/uninstalled"]
uri = "/api/shopify/webhooks"
include_fields = ["id"]

[[webhooks.subscriptions]]
compliance_topics = ["customers/data_request", "customers/redact", "shop/redact"]
uri = "/api/shopify/webhooks"
```

The app registration, appropriate organization/distribution, protected-data access, callback, released settings and genuine paid context must all be resolved before calling a store natively connected. No provider/credential/connector/account calls, release, browser work, production entitlement grants or deployment are part of the adapter source tests. [2] [3]

## Test commands

`node --test server/tests/shopify.test.mjs` runs native mocked security/provider tests without runtime SDK installation/provider calls. `node --check` validates each new JS/MJS file. `server/tests/shopify.postgres.test.mjs` is skipped unless **both** `TEST_ALLOW_ISOLATED_DATABASE=yes` and `TEST_DATABASE_URL` are supplied by the parent for a disposable isolated PostgreSQL database. It applies explicit migrations there, creates only random fixture users/session/store/entitlement records, uses native mocked transport, and deletes only its own fixture rows. It refuses to overwrite an existing test-shop fixture. Never aim it at Render, a live/managed database, or real provider credentials.

The native mocked unit suite covers fail-closed configuration, independent constant-time callback validation, duplicate/ambiguous query defenses, session hashes, authenticated token encryption, nonempty signed bounded privacy bodies and identifier validation, privacy export AAD/large bounds and independent token limits, keyed suppression filtering, explicit disabled/no-query lists, exact expiring pair/scope/Shop identity, non-PII projections, sanitized GraphQL errors, 1,000-record caps/cursor loops, exact order window, and honest configured-versus-connected status. The isolated database suite additionally covers real store/session locks, replay, real snapshot publication/preservation including nullable financial status, token rotation, deterministic advisory contention, nonempty actual order exports/30-day pending requests, duplicate/conflicting delivery and request IDs, all-version matching erasure, export-copy scrubbing, later-sync suppression with honest partial state, suppression/obligation survival across uninstall/reconnect, unbound pending requests, entitlement/session changes during exchange, revocation and terminal purge without false fulfillment. Cleanup deletes privacy request/suppression dependencies before connections and then fixture users. Passing fixture tests is source evidence, never native provider installation evidence.

## References

[1]: https://shopify.dev/docs/apps/launch/protected-customer-data "Shopify protected customer data levels and access requirements"
[2]: https://shopify.dev/docs/apps/build/cli-for-apps/app-configuration "Shopify released scopes, managed installation and app-specific subscriptions"
[3]: https://shopify.dev/docs/apps/build/webhooks/verify-deliveries "Shopify raw-byte webhook verification and delivery retries"
[4]: https://www.npmjs.com/package/@shopify/admin-api-client "Official lightweight Admin API client version 2.0.1 and request interface"
[5]: https://shopify.dev/docs/apps/build/authentication-authorization/migrate-to-expiring-offline-access-tokens "Official expiring authorization-code request and token-pair persistence"
[6]: https://shopify.dev/docs/apps/build/authentication-authorization/implement-token-exchange#refresh-an-expiring-offline-token "Official rotating refresh-token grant"

The exact grant/client choices above follow the official SDK and expiring-token contracts. [4] [5] [6]

The selected `2026-10` Order schema includes `currentTotalPriceSet`, `currentSubtotalPriceSet`, and `currentTotalTaxSet`; these are current edited/refunded order amounts, not original payment transactions or Mulch fee evidence. [7]

[7]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Order "Official 2026-10 Order monetary and status fields"
[8]: https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance "Signed order/request privacy payloads and 30-day obligations"
