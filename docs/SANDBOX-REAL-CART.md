# Mulch real-cart sandbox

This build is for the existing isolated Mulch Render sandbox and `mulch-integration-test.myshopify.com`, not production. Shopify hosts the homepage and test storefront; Render hosts the dashboard and Mulch buyer page. No Manus hosting, Shop Pay fallback, live-payment activation or usage-fee collection. Standard/Premium merchant billing remains separate.

## Existing owner setup

The exact test store is connected and its optional `write_orders` and `write_draft_orders` grants are confirmed. No new key, purchase, scope approval or reconnect is required for this continuation. New installations without the grant must authorize the optional calculation scope and reconnect; existing required scopes remain `read_orders` and `read_products`. The native `draftOrderCalculate` computes a quote without creating or saving a draft. Included `read_draft_orders` is normalized only alongside the write grant under both sandbox switches.

The owner installed `shopify-sandbox/snippets/mulch-sandbox-cart-handoff.liquid` in unpublished TEST-store theme **Mulch Sandbox Cart**, theme ID `189914349819`, with paid Mulch store ID `4d34a430-95c6-4ca2-9612-bbc841597cb4`. It is an extra explicit test button, not a replacement for existing Shopify checkout controls. Keep this theme unpublished and never install the snippet on the production homepage. The buyer handoff sends only native variant IDs/quantities, no prices or buyer details. See `shopify-sandbox/README.md` for its exact host/store guards.

## Customer flow and payment return

From the draft storefront preview, add an eligible one-time item, then click **Open Mulch fake-payment cart test** at the bottom. The buyer-only Render draft opens without a merchant login. Set quantities, leave codes empty unless a known native eligible code is available, and click **Use fictional US test destination**. Destination fields display the exact fixture read-only. Request a native quote, explicitly select an available shipping rate, and request the final quote again. Only a ready unexpired quote can prepare the fake Whop payment; browser prices never count.

When this tab successfully stores and reads back its exact private capability, **Open fake Whop payment** opens Whop in the **same tab**. The explicit payment click rechecks storage. Whop's unchanged return URL contains only the opaque cart path, never the token or a paid flag. Returning to Render restores only that tab's own token and requests existing semantically read-only status. A return is not payment evidence: the signed webhook and fresh current payment verification still own TEST-order processing.

If browser storage is denied, silently discards the token, or no longer retains it at payment click, Whop instead opens a protected separate tab. Keep the original Mulch tab open and switch back after payment. A tokenless return page gives clear original-tab instructions and sends no request. It does not claim payment failed, ask for login, or offer a new payment. Closing the only authorized tab can require the original private link or merchant read-only review; no token is copied between tabs or exposed in return parameters.

Once the server reports `order_created` with a TEST order, the page shows **TEST purchase confirmed** and the confirmed order/amount, without another payment button or expired-quote warning. No payment/order is inferred from merely opening or returning from Whop.

## Native support and limits

USD0.50–USD500 final total, at most 10 distinct variants, quantity 1–20 per variant. Gift cards, selling plans, subscriptions, bundles, custom properties and unsupported currencies are rejected. Only fictional destination `123 Sandbox Test Street`, Beverly Hills, CA, US, `90210` is accepted. No actual buyer name, address, email or phone input.

Native draft lines expose no line tax breakdowns. Nonempty native tax can be mapped only with at most one taxable product line after separating shipping taxes. Item-code discounts are supported on one product line; a full native shipping-free code is supported. Combined, automatic, BXGY, multi-line discount allocations, partial shipping discounts and ambiguous results fail closed. Native positive discount/tax coverage is separate from synthetic fixtures; do not invent a discount code or tax rate to make a test pass.

## Durability and privacy

Immutable encrypted quotes expire in 10 minutes. Buyer capabilities expire after two hours, are hashed server-side, and remain only in this tab's sessionStorage or memory. The initial fragment is removed before requests. No cookie, localStorage, query token, Whop token parameter, cross-tab token bridge or merchant authorization bypass.

Preparing payment freezes the quote/account/request body and provider idempotency key. Verification rejects extra Whop tax/buyer fees, refunds, wrong account/amount/metadata and payments after quote validity. Nullable Whop checkout-level currency remains allowed only with an exact USD one-time variant and frozen amount; non-null conflicting currencies remain rejected.

The permanent order-write intent precedes mutation. Duplicate events, overlap and restart processing reconcile the same reference, never replay uncertain writes. Missing/ambiguous proof stays uncertain. Orders are TEST-only, external fake paid transactions, with no receipts, fulfillment, inventory claim or collected fee. Redaction revokes access and preserves irreversible tombstones; it cannot reset write intent. Schema/bootstrap/production behavior is unchanged by this UI correction.

## Completed bounded acceptance

Fixed USD10 acceptance and the real-cart builder test are complete. At December 1, 19:34, the owner's original Render tab also confirmed the draft **storefront** journey: Ski Wax variant `68681679339771`, quantity1, subtotal24.95 + Standard8 + tax0 = USD32.95, `order_created`, server TEST order `gid://shopify/Order/19079558136059`. No further operation on that cart or prior accepted orders is required.

The return-navigation improvement has focused local regression coverage; a future explicit fake purchase can confirm browser/provider same-tab behavior. Local synthetic tax/discount coverage is not a claim of positive native tax/discount payment acceptance. General merchant distribution, actual buyer data, fee collection, refunds, customer subscriptions/renewals and production launch remain separate work with live payments disabled.

## Sources

Browser storage lifetime and tab/origin isolation: https://developer.mozilla.org/en-US/docs/Web/API/Window/sessionStorage. Shopify/native input and proof references: `SANDBOX-CART-NATIVE-CONTRACT.md`. Optional scope semantics: https://shopify.dev/docs/apps/build/authentication-authorization/manage-access-scopes. Whop current payment evidence: https://docs.whop.com/api-reference/payments/retrieve-payment.
