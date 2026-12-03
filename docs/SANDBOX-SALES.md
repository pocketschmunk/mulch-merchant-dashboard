# Merchant-visible sandbox sales

The paid merchant dashboard shows a separate **Sandbox sales & collected fees** panel on Home, Analytics → Overview and Analytics → Orders. It reports stored evidence from the isolated merchant-child real-cart payment flow, not sample records or production revenue. The ordinary production analytics and fee progress remain unchanged.

## Evidence and scope

The report uses existing sandbox cart, merchant binding and application-fee ledger records. It is enabled only when the configured merchant-child sandbox checkout and onboarding runtime are enabled. When disabled it does not query report tables. Every report rechecks the active, unexpired, paid-owned store and exact development-store binding. Earlier parent-account/fixed test purchases are not mixed into merchant-child results.

Captured gross and requested-fee totals require the durable verified payment capture receipt, not a checkout link, signed-event notification alone, or a fee reservation. Collected fees require the recorded actual application-fee amount and collection timestamp. An actual amount different from the requested fee remains visible but is marked for review; missing collection evidence stays pending rather than being represented as a collected zero.

Shopify TEST order creation is reported only with matching stored order/payment/fee proof. Pending, uncertain, blocked and missing evidence remain distinguishable. Creating a TEST order is not verification of fulfillment. Sandbox captured gross and fees are fake-money evidence: they are neither live revenue, production fee-tier progress, customer-subscription MRR nor spendable provider balance.

## Read-only interface

`GET /api/stores/{storeId}/sandbox-sales` accepts one optional `period`: `7d`, `30d`, `90d` or `365d`, defaulting to `30d`. The current default report is also attached to the paid-owned store bootstrap as `sandboxSales` when enabled. Unknown/duplicate query fields and unsupported periods are rejected. This is not a public buyer endpoint and provides no payment, refund, cancellation or reconciliation action.

The newest 100 eligible records are returned, with `hasMore` indicating additional rows. Summary totals cover all eligible records in the selected period, not just the visible rows. Monetary amounts remain exact decimal minor-unit strings. The report uses stored evidence in a bounded read-only database snapshot and makes no provider calls or database writes. The snapshot timestamp is not a fresh provider payment/order verification timestamp.

Customer information, encrypted quote/cart contents, buyer capabilities, checkout URLs, provider credentials and raw provider responses are not returned or rendered. Rendering introduces no automatic recovery, refresh, payment or order processing.

## Deployment boundaries

This change targets only the existing Free Render sandbox and sandbox Git branch. It needs no new migration, key, hook, theme upload or payment. Existing accepted carts/orders and their immutable proof remain untouched. Production main, Shopify homepage and live-payment activation flags remain unchanged. No Manus hosting or Preview is used. Refund work remains deferred; this report does not implement or prove post-refund fee retention or reconciliation. Customer subscriptions, cancellations, renewals, pixels/CAPI, upsells and production merchant distribution remain separate unfinished engines.
