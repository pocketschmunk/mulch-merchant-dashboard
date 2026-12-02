# Native cart sandbox handoff

**Test store only:** `mulch-integration-test.myshopify.com`. **Customer application:** `https://mulch-merchant-dashboard-sandbox.onrender.com`. USD-only, pure fake payment: not a production checkout installation, real charge, membership purchase or fulfillment flow. These files perform no deployment or theme installation.

## Mount points

Import `SandboxCartBuilder` and `SandboxCartCustomer` from `client/src/pages/SandboxCartCheckout.tsx`. Mount `<SandboxCartBuilder store={store} csrf={csrf} api={api} />` only in the existing **server-verified paid merchant** Shopify settings panel. It reuses `Requester`, CSRF, UI components, styles and the existing Mulch brand asset. The parent owns App/Shopify mounts, routing, authorization scopes, server handlers and signed webhook processing.

Route `/checkout/sandbox/:id` to `<SandboxCartCustomer />` **before** merchant login/membership routing, or supply `<SandboxCartCustomer id={id} />`. The customer page shows only its own opaque checkout. Do not pass the merchant requester: its login redirects do not belong in this anonymous capability flow. Buyer JSON requests are same-origin and omit merchant account cookies. Mount performs only fragment capture and the semantically read-only `POST /view`; no quote, pay, reconcile, process or replacement runs automatically.

`SandboxCartBuilderPanel`, `SandboxCartCustomerPanel`, `SandboxCartCustomerQuoteEditor` and `SandboxCartQuoteSummary` are exported for fixture-only SSR. No new branding, images or hosting are introduced.

## Native quote and merchant contract

Merchant base: `/api/stores/{storeId}/sandbox-cart`. All paid-store and merchant authorization remains server-enforced.

| Endpoint | Request / response |
| --- | --- |
| `GET /status` | `{enabled,configured,quoteReady,requiredScope:'write_draft_orders',attempts:[{id,state,message?}],message?}` |
| `GET /catalog` | `{variants:[{variantId,productId,title,variantTitle,price,currencyCode:'USD',requiresShipping,taxable}],truncated}` |
| Explicit `POST /quote`, CSRF | `{lines:[{variantId,quantity}],discountCodes:[],destination:null|{address1,city,provinceCode,countryCode,zip},shippingRateHandle:null|string}` → native quote |
| Explicit `POST /create`, CSRF | `{quoteId,requestId}` → `{id,state,customerUrl,quote,message?}` |

Client limits: at most 10 distinct native variants, quantity 1–20 each, and at most five discount codes. Catalog prices are **estimates**, never submitted as pricing evidence. Shopify supplies all payable amounts. Native adapter limitations may reject discounts, tax allocations, unsupported products or unavailable stock; the client never fabricates a result when native calculation fails.

Quote shape: `{id,expiresAt,ready,version:1,currencyCode:'USD',subtotal,shipping,tax,total,totalDiscounts,lines,shippingOptions?,shippingLine?}`. Amounts are nonnegative decimal **strings**, not fee-ledger minor units. Missing amounts may be `null` only for `ready:false`; missing shipping/tax is never assumed zero. Each line has a native `variantId` and integer `quantity`. Current parent native output includes `title`, `originalUnitPrice`, `discountedTotal`, shipping/tax flags and tax lines; the UI displays `discountedTotal` directly. `lineTotal`/`total` are also supported presentation aliases. `taxesIncluded` is displayed as included tax, without adding tax again. Native subtotal is labeled after line discounts; the client does not subtract discounts twice or calculate a replacement total.

Native shipping options are `{handle,title,price}`. Current selected shipping-line fields are `{handle,title,originalPrice,discountedPrice,taxLines}`; simpler `{title,price}` presentation output is also accepted. Public safe quotes retain `ready`, ID, expiry, version and all monetary totals. Optional `discountCodes` and `destination` preserve the initial native quote when editing a merchant-created draft. Private native mapping, tokens, arbitrary provider/customer fields and other checkouts must never be exposed.

The only non-null destination accepted by the current parent/native server is the fictional fixture `{address1:'123 Sandbox Test Street',city:'Beverly Hills',provinceCode:'CA',countryCode:'US',zip:'90210'}`. Both editors provide a **Use fictional US test destination** button and reject any different nonempty destination before submitting. Empty destination remains `null`. This is test delivery only, not a deliverable customer address; owner approval for using the fixture and native eligibility remain server requirements.

Every merchant edit invalidates the quote and customer link. Native shipping options must be selected explicitly and requoted; no free rate is invented. Only a ready, unexpired server quote creates a link. Unknown create failures retain the **same quote and request ID**, lock inputs and allow only an explicit same-request retry. After a valid response the request ID resets; the returned link prevents another create until explicit cart editing. A same-request retry can retrieve an existing checkout even after initial quote expiry. Read-only status is available; no merchant process/recovery/reconcile write is exposed. Existing `order_uncertain`/`order_create_unknown` attempts block replacement and payment links.

Missing optional **`write_draft_orders`** test-store authorization must make `/status.quoteReady:false`: the merchant UI clearly identifies that permission and disables quote/create. The parent owns OAuth request/allowlist changes, fresh scope checks, native payment gates and webhook automation. Configuration alone never proves permission, payment or order success. Buyer quote/pay handlers must independently enforce current paid-store access and required scope; no client capability bypasses these gates.

## Buyer draft, payment and status contracts

Buyer base: `/api/sandbox-cart/{id}`.

- `POST /view {token}` → `{id,state,quote:null|safeQuote,cart?,purchaseUrl?,order?:{id,test,total,currencyCode},message?}`. A null quote requires `state:'draft'` and the original raw cart `{lines,discountCodes,destination,shippingRateHandle}`. No priced/payable quote is claimed for this draft.
- Explicit draft-only `POST /quote {token,cart:{lines,discountCodes,destination,shippingRateHandle}}` → the same safe view. No public catalog is invented: original native IDs (or returned native line titles) identify the cart; quantities, test discount codes, fictional destination and native rate selection are editable. Every edit invalidates local payment readiness until the server returns a fresh native quote.
- Explicit `POST /pay {token,requestId}` → the same safe view plus an exact safe Whop `purchaseUrl` when ready. Failed/unknown payment preparation retains the same request ID and locks draft editing. An explicit same-request retry is allowed while the existing attempt is `creating`; no new quote/payment identity is substituted.
- `POST /reconcile {token}` is supported by the request helper for the documented contract, but **the UI never calls it**, manually or automatically.

Draft editing exists **only** in `state:'draft'`. `creating`, `checkout_ready`, `payment_received`, `order_creating`, `order_uncertain`, `order_create_unknown` and `order_created` freeze editing. A new payment requires a ready, unexpired native USD quote and no order. The explicit initial-state allowlist is `draft`, `quoted`, `quote_ready`, `cart_ready`, `created`, `checkout_ready`. Only `checkout_ready` exposes **Open fake Whop payment**, linking strictly to `https://sandbox.whop.com` with no referrer. Payment opens in the same tab only after exact tab-local token storage readback, rechecked on the explicit click; denied/lost storage preserves a protected new tab and the original in-memory checkout. No card form, Shop Pay, native checkout or live fallback is available.

`checkout_ready`, `payment_received` and `order_creating` get semantically read-only `/view` polling no faster than five seconds, for at most two minutes. Errors stop polling until explicit refresh. There are no automatic pay/reconcile/process calls. Signed server payment verification and the server webhook own automatic TEST-order creation. Returning from Whop is not payment proof. `order_uncertain` and `order_create_unknown` prohibit replacement/payment and show read-only review instructions. Order evidence is labeled confirmed only for `state:'order_created'` plus `order.test:true`; it is not real revenue or verified fulfillment.

## Capability safety

A customer URL is accepted only for the exact approved Render/current origin or relative `/checkout/sandbox/{id}#token={43-character-base64url}`, with no query. Its path must match the returned checkout ID. The token is captured only from the exact `#token=` fragment, then the fragment and incidental query are removed with `history.replaceState` **before requests**. The token is stored only in this tab's `sessionStorage` under `mulch:sandbox-cart:{id}:token`; never URL query, Whop return/redirect parameters, local storage, logs or analytics. API tokens travel only in JSON bodies. A new tab without a fragment/session entry gets explicit original-tab instructions and sends no request or payment; missing capability does not mean payment failed. Same-tab return restores only its own stored capability and performs existing read-only view. With denied session storage, keep the original customer page open while paying in the protected Whop tab. No cross-tab token sharing or automatic payment/reconciliation is introduced.

Server APIs and checkout pages should use private/no-store caching and appropriate CSP/referrer controls. Safe messages must not contain capabilities, customer PII, credentials or another checkout's records. Server authorization is the security boundary. Polling is bounded current-page work, not an unattended schedule.

## Optional Shopify snippet — separate owner installation approval

`snippets/mulch-sandbox-cart-handoff.liquid` is an **extra explicit test button**. It does not intercept, remove, hide or replace existing Shopify checkout controls. Never copy it into a production theme. Install only after owner approval of a test-theme change and confirmation of the **actual paid Mulch store ID**. The placeholder below deliberately disables the button:

```liquid
{% render 'mulch-sandbox-cart-handoff', mulch_sandbox_store_id: 'OWNER_CONFIGURE_MULCH_STORE_ID' %}
```

Replace that placeholder only with the owner-confirmed ID for the exact test store. Liquid `request.host` and browser HTTPS host both match `mulch-integration-test.myshopify.com`; other shops/custom domains get no handoff. The Render destination is hardcoded, not user-configurable.

An explicit click reads same-origin `/cart.js`, rejects non-USD, empty/oversized carts, selling plans, gift cards and nonempty item properties, then submits only:

```json
{"storeId":"OWNER_CONFIGURE_MULCH_STORE_ID","requestId":"client-generated-UUID","lines":[{"variantId":"gid://shopify/ProductVariant/NATIVE_VARIANT_ID","quantity":1}]}
```

It sends JSON CORS `POST https://mulch-merchant-dashboard-sandbox.onrender.com/api/sandbox-cart/start` with the browser's natural Origin. The parent must allow OPTIONS/POST **only** from `https://mulch-integration-test.myshopify.com`, confirm the exact shop/store/current paid binding, freshly validate variants/unsupported cases and enforce bounded idempotency. Gift-card/bundle checks are still required on the server when browser JSON omits their flags. No prices, taxes, totals, shipping, discounts, buyer data or merchant cookies are sent to Render.

`/start` intentionally creates a raw **draft**, with no native quote and no Whop checkout. Return `{customerUrl}` as either the exact absolute Render URL or relative `/checkout/sandbox/{id}#token=...`; the snippet resolves a relative path only against its hardcoded Render origin, never the Shopify origin. The customer explicitly prepares the native quote/destination/rate before payment. Unknown start failures retain the same captured cart and request ID for retry. Errors are inline text and open no fallback. Do not log bodies or returned capability URLs.

## Focused checks

The repository uses `node:test` via `tsx`, not Vitest; no package changes are needed. From `client/`:

```sh
./node_modules/.bin/tsx --test tests/sandbox-cart.test.tsx
./node_modules/.bin/tsc --noEmit
```

Synthetic SSR/helper/transport/Liquid-script tests only: no browser, provider, credentials, real server mutation, theme installation, deployment or Git commit.
