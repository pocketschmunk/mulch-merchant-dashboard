# Sandbox Whop customer checkout contract

Use `https://sandbox-api.whop.com/api/v1` with a new, separate sandbox customer Account API key and the already confirmed sandbox `biz_` ID. Leave the existing read-only billing key unchanged. Explicitly send `Api-Version-Date: 2026-11-25` on checkout creation, payment retrieval, and webhook management; store that same date on the webhook. The reference schemas fetched on November 29, 2026 declare `2026-11-25`. This implementation uses that same explicit date for requests, registration, and signed-envelope validation. The JSON companion contains the exact selected endpoint schemas and their referenced components, plus provenance. Do not rely on an API key's implicit pin or the SDK default. [1] [2] [3]

This customer-purchase flow must remain separate from the existing Standard/Premium subscriptions. Create a fresh one-time variant, never change or charge their variants, and never use subscription membership events as proof that this customer order was paid. No account resources, secrets, or environment files were inspected during this research.

## Create a USD 10 one-time checkout

Send `POST /checkout_configurations`, server-side, with `Authorization: Bearer <separate-sandbox-customer-key>`, `Content-Type: application/json`, the version header above, and a stable `Idempotency-Key` for the same attempted order. A retry must reuse the same body and idempotency key. This is a configuration operation, not proof of a completed payment. [2]

```json
{
  "account_id": "biz_REPLACE_WITH_EXISTING_SANDBOX_ACCOUNT",
  "mode": "payment",
  "metadata": {
    "integration": "mulch-shopify-customer",
    "environment": "sandbox",
    "order_ref": "REPLACE_WITH_SERVER_ORDER_REFERENCE",
    "attempt_ref": "REPLACE_WITH_SERVER_ATTEMPT_REFERENCE"
  },
  "variant": {
    "account_id": "biz_REPLACE_WITH_EXISTING_SANDBOX_ACCOUNT",
    "title": "Mulch customer sandbox purchase - USD 10",
    "billing_type": "one_time",
    "initial_price": 10.0,
    "currency": "usd",
    "release_method": "buy_now",
    "visibility": "hidden",
    "force_create_new_plan": true,
    "stock": 1,
    "unlimited_stock": false
  }
}
```

`initial_price: 10.0` is ten USD, not 1,000 cents. `variant` and `variant_id` are mutually exclusive. The inline variant defaults its account to the account resolved from the request, but explicitly supplying the confirmed sandbox ID at both levels removes ambiguity. `force_create_new_plan` is the **actual current field name** despite its legacy suffix; it prevents matching and reusing an existing variant. Omit `renewal_price`, `billing_period`, and `trial_period_days` for this one-time flow. [2] [3]

A product is **not required** by this inline checkout contract. The current input accepts `variant.product_id`, a nullable existing `prod_` string; it does not declare an inline `product` object. The quickstart creates a checkout with just title, billing type, price, and currency. Omit `product_id` for this isolated test rather than attaching it to a Standard/Premium product. If a dedicated product is later explicitly authorized, supply its separate sandbox ID; this task neither creates nor modifies a product. [2] [3]

The complete top-level input field set is `account_id`, `affiliate_code`, `currency`, `metadata`, `mode`, `payment_method_configuration`, `redirect_url`, `three_ds_level`, `variant`, and `variant_id`. Top-level `currency` applies to setup-mode payment-method availability; the price currency belongs in `variant.currency`. The complete inline variant field set is `account_id`, `application_fee_amount`, `billing_period`, `billing_type`, `currency`, `description`, `expiration_days`, `force_create_new_plan`, `initial_price`, `metadata`, `override_tax_type`, `payment_method_configuration`, `product_id`, `release_method`, `renewal_price`, `stock`, `three_ds_level`, `title`, `trial_period_days`, `unlimited_stock`, and `visibility`. Exact types and enums are preserved in the JSON. The published checkout request schema does not declare a `required` array; application logic must still send the explicit one-time fields above rather than treating an empty object as a valid payment purchase. [2]

A successful create returns HTTP `200`, including `id` beginning `ch_`, `account_id`, `mode`, nullable `purchase_url`, and nullable `variant`. Persist `id`, the returned `variant.id` beginning `plan_`, the metadata reference, and the intended USD 10 price in the server's order-attempt record. Before opening the returned link, assert the confirmed account, `mode: payment`, `variant.billing_type: one_time`, USD currency, and initial price 10. Reject a missing URL or any URL whose host is not `sandbox.whop.com`; the documented sandbox hosted checkout is `https://sandbox.whop.com/checkout/...`. Do not construct a production URL from the schema's generic example. Checkout configurations are reusable links; enforce order/payment idempotency even with stock 1. [2] [3]

Top-level checkout `metadata` is explicitly **copied to payments and memberships**. Inline `variant.metadata` is only documented as metadata stored on the variant, so put order correlation at the top level. A checkout response's metadata can be null without `checkout_configuration:basic:read`; persist the request's metadata locally regardless. The field names inside the metadata example above are application-defined, not Whop-reserved fields. [2]

## Register and list the sandbox webhook

Send `POST /webhooks` with the same sandbox base, bearer key, dated header, and a registration-specific `Idempotency-Key`. For this current pin, **do not send `api_version`**: since `2026-08-12`, the API rejects that input with `400`; new webhooks automatically use v1. Owner selection is `resource_id`, not `account_id`. Set `child_resource_events: false` because `true` receives only subaccount events, not this account's own payments. [1] [4]

```json
{
  "resource_id": "biz_REPLACE_WITH_EXISTING_SANDBOX_ACCOUNT",
  "title": "Sandbox mulch customer payment succeeded",
  "url": "https://REPLACE_WITH_PUBLIC_HTTPS_HOST/webhooks/whop/customer",
  "events": ["payment.succeeded"],
  "enabled": false,
  "child_resource_events": false,
  "api_version_date": "2026-11-25"
}
```

The full create input is `api_version_date`, `child_resource_events`, `enabled`, `events`, `resource_id`, `title`, and `url`; only `url` is schema-required. `title` is nullable and limited to 255 characters. `enabled` defaults to true and `resource_id` defaults to the current account. Use the explicit values above rather than those defaults. Register disabled; enable only after the sandbox receiver has deployed and is ready. On HTTP `200`, verify `api_version: v1`, the date, owner, URL, event selection, and enabled flag. Securely retain the returned `webhook_secret` immediately: it begins `ws_` and is returned on creation, but is null on later API-key/OAuth reads. Never record the real secret in these docs or JSON. [4] [6]

Use `GET /webhooks?account_id=<confirmed-sandbox-biz>&first=100` for existing registrations, not a production connector. The query supports `account_id`, `app_id`, `include_app_webhooks`, `has_failures`, `first`, `after`, `last`, and `before`; `app_id` cannot be combined with `include_app_webhooks`. `first` defaults to 20 and has a maximum of 100. Follow `page_info.end_cursor` with `after` until `has_next_page` is false. Match owner, exact URL, pin, event, and enabled flag; do not overwrite an unrelated billing webhook. The list's items do not expose the signing secret. Although `account_id` is marked optional in the schema, the endpoint also documents `400` for missing account ID, so supply it explicitly. [5]

## Verify the signature before parsing or acting

The current public npm release observed was `@whop/sdk@2.8.1`; the quickstart requires SDK 2.7.0 or later for inline `variant`. The SDK's latest observed default pin is `2026-11-13-1`, **not** this contract's date. Specify `environment: WhopEnvironment.Sandbox` and `apiVersionDate: "2026-11-25"` if using a client. Current SDK verification is a standalone helper, not an assumed `client.webhooks.unwrap(body, headers)` method. [3] [7] [8]

```ts
import { unwrapWebhook } from "@whop/sdk/helpers";

// signingSecret is the protected sandbox endpoint secret, passed unchanged.
const rawBody = await request.text();
const event = unwrapWebhook<unknown>(rawBody, {
  headers: Object.fromEntries(request.headers),
  key: signingSecret,
});
// Now separately validate the event envelope and payment schema.
```

The verifier's generic type is an unchecked assertion: verification authenticates bytes and parses JSON, but does not validate the event's business shape. Python's current documented equivalent is `unwrap(payload, headers=..., key=...)` from `whop_sdk.lib.verify_webhook`. Read raw bytes/text before any JSON middleware or reserialization. [6] [7]

Whop HMAC-SHA256 signs the UTF-8 bytes of `webhook-id + "." + webhook-timestamp + "." + rawBody`, using the **literal UTF-8 bytes of the entire `ws_...` secret, prefix included**. The SDK source explicitly confirms this. Its helper base64-encodes that whole string only to cancel the `standardwebhooks` constructor's base64 decoding. There is no hex decode, no `ws_` stripping, and no base64 decode of the Whop secret. [6] [7]

With the `standardwebhooks` package directly, the equivalent Node adapter is:

```ts
import { Webhook } from "standardwebhooks";
const verifier = new Webhook(Buffer.from(signingSecret, "utf8").toString("base64"));
const event = verifier.verify(rawBody, headers);
```

Do **not** pass raw `ws_...` to that constructor: its decoder rejects `_` or derives the wrong key. Do **not** pre-encode before passing `key` to Whop's `unwrapWebhook`, which already performs the encoding. [7]

Require all three frozen signature headers: `webhook-id` is a delivery ID beginning `msg_`; `webhook-timestamp` is Unix seconds as a string; `webhook-signature` carries `v1,<base64-HMAC>`. The content type is `application/json`. The verifier rejects absent/malformed headers, a signature mismatch, or a timestamp outside the five-minute tolerance. If implementing HMAC directly, use constant-time comparison and the same timestamp tolerance, accepting a matching supported v1 signature rather than comparing the entire header blindly. The JSON envelope's ISO timestamp is not the signature timestamp. [6] [7] [9]

## Payment event, retrieval and money

A pinned v1 `payment.succeeded` event has `id`, `type: payment.succeeded`, `api_version: v1`, `api_version_date: 2026-11-25`, `timestamp` as an ISO date/time, `account_id`, and `data` containing a full Payment. The envelope's `account_id` is nullable in the public schema and is not schema-required; this integration must nonetheless reject a missing or mismatched account. Pins before `2026-08-14`, and unpinned webhooks, use `company_id` instead. [1] [6] [9]

Reconcile with `GET /payments/{id}` using the `data.id` beginning `pay_` and the same sandbox base/key/date. The current payment uses flat `account_id`, `checkout_configuration_id`, `variant_id`, and `product_id`, not older embedded company/checkout objects. `checkout_configuration_id` is the nullable `ch_` reference for the checkout paid through. `metadata` is the order correlation data; it is null when retrieved as the buyer, so use the account credential. `status` must be `paid`, not `succeeded`; `substatus` is the dashboard's finer reading and may be `succeeded`. `paid_at` is null unless status is paid at this pin, but refunded payments retain `status: paid` and `paid_at`. [1] [10]

Every `Money` value has `{ "amount": "10.00", "currency": "usd", "decimals": 2, "display_decimals": 2 }`. `amount` is an exact decimal string in **major units**, not cents. `decimals` is charge precision and `display_decimals` is presentation precision; neither is a multiplier for `amount`. Preserve decimal precision and never parse through binary floating point for payment comparisons. Nullable money fields can be null; do not turn unknown values into zero. [10]

`subtotal` is the price before discounts, tax, and fees. `total` is the account-facing price after discounts plus exclusive tax, and excludes buyer fees. `amount_charged` is the buyer's actual charge including buyer fees, in the buyer's payment currency; refunds do not reduce it. `amount_after_fees` is the total less Whop's fees, not the order price. `currency` is settlement currency; `presentment_total` and `presentment_tax_amount` are buyer-currency figures. `tax_amount` is collected tax; `tax_behavior` says whether it was added (`exclusive`) or included (`inclusive`). `surcharge` is included in total and amount charged, and can be its own line item. `refunded_amount` is settlement-currency refund value; `presentment_refunded_amount` is buyer-currency refund value. [10]

A USD 10 variant therefore does **not** guarantee `amount_charged.amount == "10.00"`. Buyer fees, exclusive tax, surcharge, or adaptive pricing can change the charged amount/currency. Validate the intended purchased variant and quantity with `line_items`, whose item `subtotal` is the full quantity before discounts/tax/fees in purchase currency; record the actual charged Money separately. Never equate merchant net proceeds with the order price or subtract amounts across different currencies. A gross USD 10-only assertion is valid only after independently confirming no tax, surcharge, discounts, FX, or buyer fees. [10]

There is **no documented native Payment or v1 envelope `sandbox`, `is_sandbox`, or `livemode` field** in the inspected schemas. Do not require or invent one. Bind sandbox identity to the configured sandbox host, separately stored sandbox key and endpoint signing secret, expected account ID, and persisted `ch_`/`plan_`/metadata correlation. Metadata `environment: sandbox` is your own marker and is not provider proof. API-key and resource-ID appearance alone cannot distinguish environments. [3] [9] [10]

For fulfillment, first verify the signature, then require the expected v1 pin/type and matching envelope/payment account. Require the saved `checkout_configuration_id`, saved customer-only `variant_id`, server-created metadata references, paid status, collected timestamp, and consistent purchase/charged Money. Reconcile unexpected or null correlation, discounts, refunds, or currencies rather than marking the order paid blindly. Deduplicate deliveries by `webhook-id` and fulfillment by payment/order attempt. Persist/queue verified work durably and respond 2xx within five seconds; delivery is at least once, retries reuse the delivery ID, and ordering is not guaranteed. A checkout redirect is never payment evidence. [6] [10]

## Verified permissions and remaining blockers

The exact published endpoint security requirements are `checkout_configuration:create` for checkout creation, `payment:basic:read` for retrieval, and `developer:manage_webhook` for both webhook creation and listing. **Do not substitute guessed names** `checkout_configuration:basic:create` or `webhook:basic:create`. The checkout-create schema does not publish an additional `plan:create` or product-create requirement for its inline variant; the minimal endpoint declaration is `checkout_configuration:create`, with runtime authorization still to be confirmed in the sandbox. `checkout_configuration:basic:read` is needed to see checkout metadata on the response/read, not declared as a create requirement. [2] [4] [5] [10]

The `payment.succeeded` reference separately labels this complete list **Required permissions**: `payment:basic:read`, `plan:basic:read`, `access_pass:basic:read`, `member:email:read`, `member:basic:read`, `member:phone:read`, `promo_code:basic:read`, `shipment:basic:read`, `payment:dispute:read`, `payment:resolution_center_case:read`, and `webhook_receive:payments`. Preserve that documented list for a conservative registration/delivery configuration; the current reference does not justify calling all but `webhook_receive:payments` optional. The payment-read schema independently shows some fields are null without their related read permissions, so a narrower delivery policy may be possible, but its exact minimal event grant is a documentation gap, not a verified promise. [9] [10]

A genuinely read-only billing key cannot create checkouts or manage webhooks because it lacks those write actions. The parent confirmed that the existing sandbox billing key reads members but checkout creation returned `403`; it will not be reused or replaced for this customer flow. No key rotation or replacement is implied. If an authorized operator needs a read-only preflight, `GET /permissions?resource_id=<sandbox-biz>&actions=checkout_configuration:create,developer:manage_webhook,payment:basic:read,webhook_receive:payments` returns `data: [{ action, granted }]` for the calling identity. `resource_id` is required and `actions` is a comma-separated string. This is the documented self-check, not a guessed `/api_keys/me`. API-key-management endpoints require a user session, and are unnecessary here. This research did not call that endpoint. [11] [12]

Implementation still needs the protected sandbox credentials supplied outside these files, a public HTTPS receiver, and a safely retained sandbox webhook secret. No genuine checkout, test-card payment, webhook registration, payment retrieval, or delivery has been performed here; therefore runtime permission sufficiency and the actual sandbox fee/tax outcome remain untested. A subsequent authorized sandbox preflight must keep runtime customer credentials and references independent of billing subscription input.

The SDK's major version `2.x`, old REST API `/api/v2`, and webhook `api_version: v2` are **different version axes**. SDK 2.8.1 supports Current API `/api/v1` and the helper above. Legacy webhook v2/v5 uses a different payload/signature contract and does not use Standard Webhooks; upgrading a client alone does not convert an old endpoint. Create a new pinned current webhook without the removed `api_version` input. Official docs say legacy v2/v5 deliveries end after December 6, 2026, Pacific time. Current naming became `variant`/`variant_id`/`billing_type` by `2026-10-27-2`; retained ID prefixes, permissions such as `plan:basic:read`, and the explicit `force_create_new_plan` input must not be renamed. [1] [6] [7] [13]

## Separate customer-key scope recommendation

The parent reports that the existing sandbox billing key can read members but its attempted `POST /checkout_configurations` returned `403`, without a charge or checkout creation. Leave that billing key unchanged. For the separately requested protected input `MULCH_SANDBOX_CUSTOMER_API_KEY`, use a custom permission policy on the same confirmed sandbox account. The verified endpoint minimum is `checkout_configuration:create`, `developer:manage_webhook`, and `payment:basic:read`. Add `checkout_configuration:basic:read` to inspect checkout metadata, plus the successful-payment event's full documented receive/read list for a conservative full-event configuration. [2] [4] [5] [9] [10]

The resulting exact recommended action list is:

```json
[
  "checkout_configuration:create",
  "developer:manage_webhook",
  "payment:basic:read",
  "checkout_configuration:basic:read",
  "plan:basic:read",
  "access_pass:basic:read",
  "member:email:read",
  "member:basic:read",
  "member:phone:read",
  "promo_code:basic:read",
  "shipment:basic:read",
  "payment:dispute:read",
  "payment:resolution_center_case:read",
  "webhook_receive:payments"
]
```

This is a conservative documented compatibility set, not a claim that all ancillary read actions are the smallest possible native event policy. Do not add guessed `plan:create`, `plan:basic:create`, `access_pass:create`, or `access_pass:basic:create` merely because a checkout creates an inline variant: no extra inline variant/product create grant is published in this checkout endpoint's security contract, and this test omits `product_id`. Permissions are granted on the intended sandbox account; using a new key does not authorize modifying existing subscriptions. The parent-reported preflight was not performed by this research subagent. [2] [9]

## References

[1]: https://docs.whop.com/developer/api/versioning "Whop API dated version changelog"
[2]: https://docs.whop.com/api-reference/checkout-configurations/create-a-checkout-configuration "Current checkout configuration create schema"
[3]: https://docs.whop.com/developer/quickstart.md "Whop sandbox quickstart and SDK inline variant example"
[4]: https://docs.whop.com/api-reference/webhooks/create-webhook "Current webhook create schema and permissions"
[5]: https://docs.whop.com/api-reference/webhooks/list-webhooks "Current webhook list schema and permissions"
[6]: https://docs.whop.com/developer/guides/webhooks "Webhook envelopes signatures delivery and legacy sunset"
[7]: https://unpkg.com/@whop/sdk@2.8.1/dist/esm/helpers/verifyWebhook.mjs "Official published Whop SDK webhook helper source"
[8]: https://unpkg.com/@whop/sdk@2.8.1/dist/esm/BaseClient.mjs "Official published Whop SDK default API version"
[9]: https://docs.whop.com/api-reference/payments/payment-succeeded "Successful payment event schema and documented permission list"
[10]: https://docs.whop.com/api-reference/payments/retrieve-payment.md "Current Payment retrieval and Money schemas"
[11]: https://docs.whop.com/api-reference/permissions/check-permissions "Current calling-credential permission check"
[12]: https://docs.whop.com/developer/guides/auth-scoping.md "Whop credential scoping and Account API keys"
[13]: https://docs.whop.com/developer/api/migrate-from-previous-versions.md "API and legacy webhook migration guidance"
