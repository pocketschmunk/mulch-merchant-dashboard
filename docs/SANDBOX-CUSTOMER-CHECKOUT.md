# No-money customer checkout integration

Authorized November 29, 2026 after the owner confirmed “lets begin”. This is the merchant's customer payment flow, separate from Mulch Standard/Premium subscription billing.

The first bounded offer is a USD10.00 custom nonphysical nontaxable item, quantity one, no shipping, customer-profile writes, inventory changes, Shopify receipts or fulfillment. All provider calls must use the separately confirmed Whop sandbox and exact Shopify development store mulch-integration-test.myshopify.com, Shop84411351291. Shopify orderCreate must set test:true and a fake successful external transaction. No real revenue or fee events are published.

## Provider contracts verified so far

Whop's current quickstart describes separate sandbox accounts, keys, products and webhooks with API https://sandbox-api.whop.com/api/v1 and public purchase URLs on sandbox.whop.com. Inline checkout variant accepts billing_type one_time, initial_price10.0 and currency usd. SDK2.7.0 or newer is needed for inline variants; direct REST must pin Api-Version-Date. The existing Whop MCP registry/connection has no sandbox selector or webhook category, so it cannot substitute for the protected sandbox REST key. No production Whop writes are authorized.

Whop webhook events must use envelope v1 and a dated pin. Raw-body signature verification uses frozen webhook-id/webhook-timestamp/webhook-signature/content-type headers, rejects timestamps beyond five minutes and precedes JSON use. Persist minimal normalized durable receipts before acknowledgement; never copy the raw payment/customer payload. Native current payment reads must corroborate account, checkout configuration, attempt metadata and the exact expected paid currency/amount. A redirect, signed sample event or client-provided status is insufficient.

Shopify optional_scopes can add write_orders while preserving required read_products/read_orders. Declaring an optional scope does not grant it on existing stores; the approved test store must explicitly authorize it. Required production app scopes/callbacks/application_url remain unchanged. Current deployed production source still rejects anything except its read-only scopes. Sandbox code must allow only the precise additional write_orders permission and bind every mutation to the exact test Shop GID.

No native orderCreate idempotency is documented for the pinned Shopify 2026-10 contract. Implemented durable serialized attempts and a deterministic order reference prevent blind mutation replay after timeout. Ambiguous outcomes stay unresolved until reconciled, rather than risking duplicate paid orders.

## Implementation and remaining setup

The sandbox branch now contains the server-priced one-time checkout, raw signed webhook intake, additive durable tables, native current-payment verification, locked encrypted Shopify token access, fixed test-order writer, and sandbox-only create/status/reconcile screen. No production route is enabled by these changes. Whop requests, webhook registration and signed-envelope validation consistently require `2026-11-25`; wrong or missing serialization dates are rejected.

Offline evidence: the Shopify writer passed 95 fixtures; existing affected Shopify tests passed 24; affected frontend tests passed 34; existing authentication, API and entitlement tests passed 45. The isolated PostgreSQL checkout suite passed 10, and the sandbox Whop client passed 5. Typecheck, sandbox frontend build and server syntax checks passed. These fixtures do not establish a genuine native payment or Shopify write.

The existing sandbox billing key read members successfully but checkout creation returned HTTP403. It remains unchanged. A separate protected `MULCH_SANDBOX_CUSTOMER_API_KEY` is required on the same genuine Whop sandbox account, with checkout creation, checkout reading, webhook management and payment reading. The complete conservative receive/read policy is documented in `SANDBOX-WHOP-CUSTOMER-CONTRACT.md`; a temporary Admin Account key is also an official quickstart option for the isolated sandbox, never for production.

Next: obtain that new key securely, register the dedicated signed webhook disabled, install its credentials only on the existing Free Render sandbox, release optional `write_orders` without changing required reads, obtain the owner's test-store grant and reconnect, deploy the sandbox branch, then enable the dedicated sandbox webhook. Only a genuine fake-card customer purchase and actual native test-order result can complete acceptance. No real charge, production activation, fulfillment or fee ledger is authorized.

## References

- https://docs.whop.com/developer/quickstart
- https://docs.whop.com/api-reference/checkout-configurations/create-a-checkout-configuration
- https://docs.whop.com/developer/guides/webhooks
- https://docs.whop.com/api-reference/webhooks/create-webhook
- https://shopify.dev/docs/apps/build/authentication-authorization/app-installation/manage-access-scopes

This file records implemented source and fixture evidence, not completed deployment or native acceptance.
