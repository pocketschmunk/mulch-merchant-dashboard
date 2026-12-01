# Sandbox Shopify order contract

`server/src/sandbox-shopify-orders.js` is an isolated, server-only adapter for **one USD 10.00 no-money test order** on `mulch-integration-test.myshopify.com`, bound to `gid://shopify/Shop/84411351291`. It is not imported by production routes. It never looks up credentials, calls Whop, creates a cart or checkout, charges or captures money, changes inventory, or creates fulfillment. The parent owns authorization, a verified Whop sandbox event, checkout persistence, locking, and orchestration.

The Shopify Admin GraphQL version is hard-pinned to `2026-10`. Official documentation was fetched on 2026-11-29 using the versioned URLs below. Where Shopify-generated reference links point to `latest`, the fetched input/mutation documents explicitly identify `api_version: 2026-10`. No live shop API or browser was used for implementation or tests.

## Interface

```js
import {
  createSandboxShopifyOrders,
  sandboxCheckoutReference,
  SANDBOX_ORDER_CONTRACT,
} from '../src/sandbox-shopify-orders.js';

const adapter = createSandboxShopifyOrders();
const intent = {
  shop: 'mulch-integration-test.myshopify.com',
  shopId: 'gid://shopify/Shop/84411351291',
  token: offlineTokenPassedByTheParent,
  checkoutId: persistedServerAttemptUuid,
  deadline: Date.now() + 15000,
  paymentId: verifiedWhopSandboxPaymentId, // optional, not sent to Shopify
};

// Only for a new intent, serialized and persisted by the parent.
const orderData = await adapter.create(intent); // orderData.test === true

// Explicit retry of a previous/ambiguous attempt: READ ONLY.
const reconciledOrderData = await adapter.reconcile(intent); // order or null
```

The five core intent fields are required. The only optional field is `paymentId`, a bounded `pay_` identifier followed by ASCII letters/digits, accepted solely for compatibility with the parent's already verified sandbox event. It is neither sent to Shopify nor included in the normalized order, and the adapter does not verify that payment. Unknown fields, arbitrary money/currency/order/line-item options, alternate shop/domain/GID, invalid tokens, and invalid deadlines fail before constructing a transport. `checkoutId` must be a canonical lowercase UUID with a valid version and variant; the parent generates and persists this attempt UUID, rather than using a customer name/email or accepting a browser-provided reference. Money and item details are server constants, not caller inputs.

`sandboxCheckoutReference(checkoutId)` produces `mulch-sandbox-checkout-` followed by the SHA-256 digest of `mulch:sandbox-shopify-order:v1:gid://shopify/Shop/84411351291:${checkoutId}`. This full 87-character value remains unchanged as `sourceIdentifier`; the raw UUID is not sent to Shopify. After the captured December 1 native rejection `Order Order tags is invalid.`, new inputs use `sandboxCheckoutOrderTag(checkoutId)`: `mulch-sbx-` followed by the first 24 digest characters, a 34-character tag. Shopify's current [official tag guidance](https://help.shopify.com/en/manual/shopify-admin/productivity-tools/using-tags) limits order/draft-order tags to 55 characters. The fixed `mulch-whop-sandbox` tag supplies an additional contract marker. Neither the short tag nor `sourceIdentifier` is a uniqueness constraint or native idempotency key; normalized proof still requires the full exact source reference. Legacy full-tag lookup remains for conflict detection. No `sourceName` is invented because the pinned input describes that as an attribution handle configured for a sales channel. [2]

`create` returns the normalized order directly, with top-level `test: true`, suitable for the parent's JSON `order_data`. It also returns a pre-existing exact preflight match directly without a mutation. `reconcile` returns the same normalized order or `null` if no match is visible; it never mutates. The parent uses `shopify.withSandboxOrderAccess(row, work)` to provide these trusted options while holding the existing per-shop advisory lock and verifying owner/store/model access. The adapter does not implement that authorization layer.

The optional test seam is `createSandboxShopifyOrders({transportFactory})`. The trusted, server-only factory receives `(sdkOptions, {signal, deadline})`, returning a client with `request(operation, {variables, retries})`. `sdkOptions` contains the fixed `storeDomain`, `apiVersion`, passed `accessToken`, `retries: 0`, a no-op `logger`, and the adapter's bounded `customFetchApi`. A production factory must not implement hidden retries or bypass the supplied fetch wrapper. The default factory imports the installed official `@shopify/admin-api-client` dependency, currently pinned by this repository to `2.0.1`. [11]

## Confirmed mutation contract

`orderCreate` takes `order: OrderCreateOrderInput!` and optional `options: OrderCreateOptionsInput`. The adapter always provides both and selects `order` and `userErrors {code field message}`. The mutation requires **`write_orders` and an offline access token**. A trial/development store is limited to five new orders per minute; throttling is never a reason for this adapter to retry the mutation. [1] [16]

The order input sets `test: true`, `currency: 'USD'`, `presentmentCurrency: 'USD'`, `financialStatus: 'PAID'`, and `taxesIncluded: false`. It sets exactly one custom line item, `Mulch Whop sandbox test`, quantity 1, with `priceSet.shopMoney` and `priceSet.presentmentMoney` each `{amount: '10.00', currencyCode: 'USD'}`. That line explicitly sets `requiresShipping: false`, `taxable: false`, and `giftCard: false`. There is no product or variant ID, fulfillment service, weight, customer, email, phone, billing/shipping address, shipping line, discount, tax line, fulfillment input, or fulfillment status override. The pinned input defaults fulfillment status to unfulfilled. [2] [3]

The single transaction sets `test: true`, `kind: 'SALE'`, `status: 'SUCCESS'`, `gateway: 'mulch_whop_sandbox_external'`, and `amountSet` in both USD currencies for `10.00`. These are documented transaction fields; `gateway` is a descriptive string, not a gateway credential or an integration with a payment processor. The adapter does not supply an authorization code, card/gift-card ID, payment details, receipt JSON, mandate, or parent transaction. It records the fixed external **test** event and does not establish that real money was received. The paid status and successful test transaction agree; the pinned order input warns that financial status can otherwise disagree with transactions and be recalculated later. [2] [4]

The options are exactly `{sendReceipt: false, sendFulfillmentReceipt: false, inventoryBehaviour: 'BYPASS'}`. The spelling is `inventoryBehaviour`, not `inventoryBehavior`. `BYPASS` means “Do not claim inventory.” [5] [6]

Money input uses Shopify's `MoneyBagInput` / `MoneyInput` shape; `amount` is a required Decimal and `currencyCode` a required CurrencyCode. Exact decimal strings are serialized without floating-point calculations. [3] [4] [13]

## Identity, scopes, transport, and deadlines

Every public operation first queries `shop {id myshopifyDomain currencyCode}` and `currentAppInstallation {accessScopes {handle}}`, using the same passed token as subsequent requests. The domain, shop GID, and shop currency must match the fixed contract. New creation requires an actually granted `write_orders`; read-only reconciliation accepts `read_orders` or `write_orders`, because a write scope includes its read counterpart. The token's offline provenance cannot be proven from a token string, so the parent must pass a confirmed offline token. Shopify itself enforces the mutation's offline requirement. [1] [10]

The adapter does not reuse `createProvider.read`: that existing helper has a read retry loop and its `grantedScopes` / `shopIdentity` require exactly the original read-only scopes. Instead, each bounded request creates its own official SDK client with both client-level and request-level `retries: 0`. The official SDK documents that retries can cover abandoned requests, HTTP 429 and HTTP 503. A defensive wrapper also forbids a second fetch for a single request. [11]

The default wrapper only permits POST to `https://mulch-integration-test.myshopify.com/admin/api/2026-10/graphql.json`, sets `redirect: 'error'`, requires the exact `X-Shopify-API-Version` on successful responses, and requires JSON. It rejects version fall-forward, missing version headers and responses over 256 KiB, including chunked bodies. Successful response bodies are bounded before SDK parsing. Each request has a maximum seven-second timeout and each public operation clamps its absolute caller deadline to at most 20 seconds from entry. The timeout races transport construction and the full request, and aborts the fetch/body reader. Factories are passed the signal and must honor it; an arbitrary injected transport cannot be forcibly terminated.

No operation implicitly refreshes a token or grants a scope. Credentials, headers, raw response data, receipt fields, stacks/causes, and general transport/lookup provider messages are not returned or logged by the adapter. A known `userErrors` rejection with `order: null` throws `sandbox_shopify_rejected` with `{reference, userErrorCount, noCreation: true}` plus the safe diagnostics below; this is the parent's explicit safe no-creation signal. Shopify user errors with a simultaneously returned order are treated as uncertain rather than a definite rejection.

December 1 diagnostics retain allowlisted operation stage/category, HTTP status, native code, known input/output field, and known required scope. Native `OrderCreateUserError.code` is allowlisted against its versioned enum. The subsequent missing-message correction also retains a maximum 1,024-character `validationMessage` only for the fixed-input native create/user-errors rejection: the actual access token and escaped/URL-encoded forms are scrubbed before truncation, followed by credential-prefix, URL, email, long opaque-value, long-number, and control-character redaction. Messages over 8,192 characters are replaced rather than partially exposed; at most the first four user errors contribute. Existing safe-message/recovery-outcome storage retains this scrubbed detail for future rejections, never a raw response. This cannot recover already-discarded historical messages, reset a consumed approval, authorize a write, or imply success. [16] [17]

## Retry and reconciliation are not native idempotency

The pinned `orderCreate` reference documents only `order` and `options` arguments. Neither relevant input has an idempotency field, and the mutation description does not advertise `@idempotent`. Shopify says directive support is explicitly mentioned in supporting mutations' descriptions. Its implementation guide also does not list `orderCreate` among supporting mutations, while warning that the list is dated and the specific versioned mutation description is authoritative. **No native `orderCreate` idempotency support is documented for this contract**, so the adapter sends no invented idempotency argument, directive or header. The directive guide's 24-hour retention/retry guarantees must not be applied to this adapter. [1] [2] [5] [7] [8]

Each create call performs a preflight lookup with `tag:${shortTag} OR tag:${reference} OR source_identifier:${reference}` before any mutation. `orders(first: 2)` returns enough matches and pagination information to detect ambiguity without fetching every order. The OR filter detects a new or legacy marker surviving an edit. It intentionally does not constrain `test`, status or money because that could hide a conflicting real/changed order. A short-tag collision with a different full source reference is a conflict, never a reusable match. Shopify documents both `tag` and `source_identifier` search filters. [9]

An empty preflight is only an observation, not an atomic uniqueness check. Two creators can race; tags and `sourceIdentifier` are mutable, search visibility can lag, and normal order scopes cover only the last 60 days. The parent must maintain a durable unique checkout record, a serialized/locked creation transition, immutable intent, attempt metadata, and the same deterministic reference. It must persist the intent and its attempt state **before** calling create, then persist either the normalized success, definite rejection, conflict/duplicate, or uncertainty. The adapter is stateless and is not an exactly-once ledger. [2] [9] [10]

After a dispatched mutation times out, throws, returns network/GraphQL errors, returns malformed/incomplete data, falls forward to another API version, or cannot prove the contract, the adapter throws `sandbox_shopify_uncertain` with `{reference, uncertain: true}` plus allowlisted diagnostics. It never retries the mutation. The parent persists `order_creating` before calling create and must retain uncertainty and invoke only `reconcile(intent)` on an ordinary explicit retry. **No visible match is not permission to create again**; a retry returning null remains uncertain in the parent's ledger. A read failure during reconciliation also does not clear prior uncertainty. Ordinary processing never calls create again after a previous write started unless the prior outcome is a known `noCreation: true` rejection. Only the separately approved exact one-use operator action below is an exception; its residual duplicate risk is explicitly accepted rather than hidden. Repeated bounded read-only reconciliation or manual review is otherwise appropriate; do not generate a new checkout UUID to escape a pending attempt.

 One complete exact match is returned directly as a normalized order. More than one result, or `hasNextPage: true`, throws `sandbox_shopify_duplicate`. A single result with mismatched markers, money, currency, test flag, paid/test transaction, custom item or absence of fulfillment throws `sandbox_shopify_conflict`. Both require manual review and prohibit creation. A no-match lookup beyond the 60-day access window also cannot establish absence; this component does not request `read_all_orders` or expand into old-order recovery. [9] [10]

## Explicit one-use operator exception, December 1

At `2026-12-01T21:39:24Z`, the owner approved exactly one controlled recovery for attempt `21e35542-3137-4b1f-87f5-3ad1240f06d8`, store `4d34a430-95c6-4ca2-9612-bbc841597cb4`, existing verified sandbox payment `pay_AY5Ux7Vs3ZCXNx`, account `biz_ErfFBxmtTYn871`. The owner reviewed the native Orders view and successful empty reference lookup and explicitly accepted residual duplicate-test-order risk. This is not a claim that the previous mutation failed or that a no-match lookup guarantees uniqueness.

Only the explicit authenticated, exact-origin/CSRF-protected, paid-owned `POST /api/stores/{storeId}/sandbox-checkout/{attemptId}/recover-once` can consume this approval. Ordinary `process`, webhook kicks, mount/status reads, and restarts never invoke it. The exact target, recorded paid verification, uncertainty state, and original write-start timestamp are required. A conditional update under the per-attempt lock reserves `order_data: {test: true, operatorRecovery: ...}` before provider work; it is internal intent metadata, not an order proof, and the UI exposes no order until a matching confirmed `order_id` is saved. No migration or original timestamp reset is used.

The action re-reads the existing native Whop payment and passes through the original guarded Shopify access wrapper. The unchanged fixed writer checks native identity and the exact reference before mutation, reuses a verified match, and stops on failed/ambiguous/conflicting reads. A duplicate action, lost response, or service restart can never consume a second recovery write. Errors retain safe outcome/code/field metadata; unknown outcomes remain uncertain. Later ordinary processing only reconciles and retains recovery history when proof is found. No new payment/checkout, order contract change, receipt, shipping, tax, inventory, fulfillment, scope, credential, production, or payment-activation change is permitted.

## Separate captured diagnostic approval, December 1

At `2026-12-01T22:40:24Z`, after the missing-message correction was deployed, the owner explicitly approved one new captured diagnostic recovery for the exact same store, attempt, existing fake USD10 payment and unchanged fixed order above, accepting residual duplicate-TEST-order risk. This does not reset or reuse the consumed first approval. Only the separate authenticated, paid-owned, origin/CSRF-protected empty-body `POST /api/stores/{storeId}/sandbox-checkout/{attemptId}/diagnose-once` may reserve `operatorDiagnosticRecovery` with this new approval. The original `operatorRecovery` version/approval/known-rejection outcome, verified payment, uncertain state and write-start must still match. The conditional reservation occurs under the same lock before any provider work and permanently prevents duplicate/restart/resume writes.

The same payment recheck, guarded access and fixed writer preflight apply; a verified existing order is reused and failed/ambiguous checks stop. A new native null-order rejection retains the bounded scrubbed validation message. Success, rejection and uncertainty preserve the original recovery JSONB and write-start; ordinary read-only reconciliation preserves both histories. The dashboard offers only the unconsumed server-authorized diagnostic button, never automatic execution. No new Whop checkout/charge, native payload/gateway, receipt, shipping, tax, inventory, fulfillment, credential, production or activation change is authorized.

## Normalized success proof

Only an allowlisted record is returned. It contains the Shopify order GID, fixed shop domain/GID, deterministic reference/source identifier, `test: true`, USD currency, PAID financial status and UNFULFILLED fulfillment status. Original and current total/subtotal must each equal USD 10.00 and original/current tax must equal USD 0.00, verified in both shop and presentment money. String values such as `10`, `10.0` and `10.00` normalize to `10.00`; no numeric coercion, scientific notation, negative values or nonzero fractional digits are allowed.

For the parent's UI view, the same order has `id`, `name`, `test`, `total` and `currencyCode`. `total` is the verified fixed string `10.00`; `name` is the safe generated label `Sandbox order ${numericOrderGid}`, not Shopify's potentially customer-bearing order name. Shopify's order name is not queried or returned.

The proof additionally requires no cancellation, `requiresShipping: false`, `taxesIncluded: false`, no returned fulfillments, exactly one custom nonphysical nontaxable nongift-card line with no variant and quantity/currentQuantity 1, and exactly one test SUCCESS SALE transaction for the fixed external gateway and USD 10.00. Bounded line/transaction queries fetch two entries so an extra entry is a conflict; line pagination must be exhausted. Returned Order, LineItem and OrderTransaction fields are defined in the pinned references. [12] [14] [15]

The output includes the fixed line/transaction summary and flags `source: 'shopify-sandbox-test'`, `noMoney: true`, `mulchPaymentVerified: false`, and `shopifyFulfillmentVerified: false`. This is proof of the Shopify sandbox record, not proof of Whop payment, actual collected revenue, a fulfillment, or customer identity. No customer or address fields are selected, retained or returned. This does not assert that a separate app or merchant could never later attach customer data; only this adapter's input omission and PII-free output are guaranteed.

## Optional-scope release effect

`write_orders` must actually be granted on this installation. Adding it to `optional_scopes` in a new app version and releasing/deploying that version only enables the app to request it; it **does not change the installation's granted scopes**. The app must request the optional scope and the merchant must approve. Required-scope additions likewise need approval. Releasing a version is not itself token authorization, connection verification, an application deploy, or evidence that an order can be created. Shopify recommends querying currently granted scopes and documents that `write_orders` includes order-read access. [10]

This component does not edit existing provider/security modules. At the inspected base revision, their exact read-only scope checks would reject an installation after `write_orders` is granted. The parent accounts for that in separately owned sandbox integration work rather than this adapter broadening those checks. This component does not change app configuration, OAuth, token persistence, optional scopes, routes, cart/shipping/tax/fee behavior, or live resources.

## Checks

The parent has specified that separately owned sandbox integration changes will permit the existing exact reads plus optional `write_orders` only under the sandbox customer-checkout feature flag and exact service/origin. Those changes are not made by this adapter; its own scope check verifies the actual required grant, rather than requesting additional scopes.

Run the new tests explicitly from the repository root:

```sh
node --test server/tests/sandbox-shopify-orders.test.mjs
node --check server/src/sandbox-shopify-orders.js
node --check server/tests/sandbox-shopify-orders.test.mjs
```

Final isolated run: **95 tests passed, 0 failed, 0 skipped**. Both JavaScript syntax checks and whitespace checks on all three component files passed. No live acceptance run, existing-suite regression, commit or deploy was performed by this component task.

The repository's current server test script selects `tests/*.test.mjs`, so it will **not automatically include this requested `.test.js` file**. No existing scripts were edited. Tests use synthetic tokens and injected SDK-shaped transports or a fully mocked fetch through the installed official SDK. They never use a real token or live API.

## References

[1]: https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/orderCreate "Shopify 2026-10 orderCreate mutation, arguments, scope and offline-token requirement"
[2]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateOrderInput "Shopify 2026-10 OrderCreateOrderInput"
[3]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateLineItemInput "Shopify 2026-10 custom order line-item input"
[4]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateOrderTransactionInput "Shopify 2026-10 order transaction input"
[5]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateOptionsInput "Shopify 2026-10 inventory and receipt options"
[6]: https://shopify.dev/docs/api/admin-graphql/2026-10/enums/OrderCreateInputsInventoryBehavior "Shopify 2026-10 BYPASS inventory behavior"
[7]: https://shopify.dev/docs/api/usage/idempotent-requests "Shopify supported input and directive idempotency mechanics"
[8]: https://shopify.dev/docs/apps/build/apis/graphql-admin/implementing-idempotency "Shopify Admin GraphQL directive support and implementation limits"
[9]: https://shopify.dev/docs/api/admin-graphql/2026-10/queries/orders "Shopify 2026-10 order search filters and pagination"
[10]: https://shopify.dev/docs/apps/build/authentication-authorization/manage-access-scopes "Shopify scope declaration, release, optional approval and 60-day order access"
[11]: https://github.com/Shopify/shopify-app-js/tree/main/packages/api-clients/admin-api-client "Official Shopify Admin API SDK request, retry and custom-fetch contract"
[12]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Order "Shopify 2026-10 Order output and money/reference fields"
[13]: https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/MoneyInput "Shopify 2026-10 Decimal money and currency input"
[14]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/LineItem "Shopify 2026-10 custom line-item proof fields"
[15]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/OrderTransaction "Shopify 2026-10 test transaction proof fields"
[16]: https://shopify.dev/docs/api/admin-graphql/2026-10/objects/OrderCreateUserError "Shopify 2026-10 native order-create error fields"
[17]: https://shopify.dev/docs/api/admin-graphql/2026-10/enums/OrderCreateUserErrorCode "Shopify 2026-10 safe order-create rejection codes"

## Corrected-tag server-side approval, December 1, 15:11:28 Pacific

The owner explicitly approved `owner-2026-12-01T23:11:28Z` for one corrected server-side verification on the exact existing store, attempt and fake customer payment above. The only order-body change is the already deployed 34-character tag `mulch-sbx-81e180a1ba299614696e63a4`; the full source reference, USD10 custom item and test external transaction remain unchanged. Both prior recovery approvals are consumed and must remain unchanged.

The strictly isolated Render startup captures the initialized checkout service through a trusted `createApp` callback and queues `runCorrectedVerification()` only after listening. There is no new HTTP endpoint, browser action, session/token copying or public authorization bypass. The internal runner first checks exact native database target/owner/store and both known-rejection histories, including the actual tag rejection. Under the existing attempt lock it durably reserves `operatorTagCorrection` before any native billing/customer-payment/Shopify I/O. Current paid entitlement verification and the unchanged model membership/store-binding gate still precede Shopify credential access and any order write. Failed paid/provider checks consume this intent, so a later restart cannot turn them into an automatic write.

The original guarded writer reuses an exact verified existing order and stops on failed or ambiguous reads; otherwise it sends at most one corrected TEST mutation with zero retries. Success and ordinary read-only reconciliation preserve all three history markers and the original write-start. A pending or consumed correction key prevents all replay after overlapping startup, interruption or restart. Only a sanitized dedicated `MULCH_APPROVED_TAG_CORRECTION_OUTCOME` record is emitted. No new Whop checkout/charge, receipts, inventory, fulfillment, payment activation, production, resource plan, provider settings or credential changes are permitted. Focused local-only durability/startup fixtures precede deployment; native acceptance remains pending until the actual result and independent read-only Shopify proof are captured.
