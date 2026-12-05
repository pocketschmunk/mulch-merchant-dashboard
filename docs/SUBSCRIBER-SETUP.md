# Premium subscriber setup

Open **Subscriptions → Setup** in the merchant dashboard while a current paid Premium membership is bound to the selected store. The setup is for subscriptions sold to that merchant’s shoppers, not for the merchant’s Standard/Premium subscription to Mulch.

## Create the customer offer

Select an ACTIVE product from the selected store’s saved Shopify product snapshot. If no products are available, open Store & Shopify, connect the merchant-owned app and explicitly sync products there. Refreshing saved subscriber setup reads existing data; it does not initiate Shopify/Whop provider operations.

Enter the offer name, base price in USD, subscription discount and tax treatment. Choose billing every 7, 30 or 90 days. The 30- and 90-day choices are day-based periods, not a promise of calendar-month or calendar-quarter renewals. Prices are calculated in integer cents with half-up rounding of the discounted charge. The supported discounted recurring price must be at least $1.00.

The preview shows the same subscription price for the first charge and subsequent renewals. The supported first recipe has no trial and no additional signup charge: Whop’s recurring `initial_price` is an **extra** first-charge amount, so it is zero rather than duplicating the renewal price. Tax-exclusive pricing adds verified tax later; tax-inclusive pricing includes tax. Shipping, native tax calculations, inventory and paid fulfillment are not established by the setup preview.

Save the offer to the existing durable store-owned subscription-rule records. Editing uses the saved version; a conflicting edit requires reloading the current record, not blindly resubmitting. Legacy drafts remain readable. A draft without a recurring price or with an unsupported trial is shown with a setup limitation and must be explicitly edited before using the supported recipe.

If a save response is lost, unreadable or uncertain, the screen blocks further edits and saves until saved setup is reloaded. It does not assume the original save failed or resend the draft. A confirmed save followed by a failed local refresh is also reload-required. Reload discards unsaved input so the merchant can inspect the actual durable offers.

## Account and cancellation boundaries

The setup displays saved status for this store’s permanent Whop child account. Mulch’s own Standard `plan_GcWXKubnKvKib` and Premium `plan_HchAp18dt8rm5` IDs only control dashboard access and cannot become customer offer IDs. Public setup saves reject account, Whop product/plan, readiness and application-fee overrides.

The intended customer terms allow cancellation of future renewals; refunds require contacting the merchant. Saving this setup does not create a live customer portal, initiate a cancellation or expose a self-service refund action.

## What is and is not connected

The dedicated setup screen, server-owned product references, recurring price/cadence previews and durable offer saves are connected. Server code also compiles the documented merchant-account-bound Whop recurring-variant contract from a saved resource and a future independently verified native product binding. It does not create that provider product or variant, invent a plan ID, publish a buy link or enroll a customer.

The compiler requires the internal database resource’s exact store association as well as the verified binding; a public Resource projection without store provenance cannot compile. That association is not accepted from the browser or added to public setup configuration.

Actual Whop product/plan provisioning, customer enrollment, payment authorization, membership/payment event synchronization and paid-order processing remain separate runtime work. Customer charges and renewals are still disabled. The existing onboarding and merchant-billing keys are not reused for customer subscription operations, and no new credential, migration or live-payment flag is installed by this setup source release.

Whop’s recurring application fee also applies to subsequent payments. A static fee chosen at enrollment is not proof of Mulch’s tax-inclusive, per-store lifetime cascading fee on every later payment. Native renewal fees, tax changes, threshold crossings, collected-fee evidence and saved-method consent must be verified before activation. The existing one-time fee provider pin is not silently upgraded by the setup recipe.

## Provider references

- [Create recurring variant](https://docs.whop.com/api-reference/variants/create-variant.md)
- [Payment quote and recurring application fee](https://docs.whop.com/api-reference/payment-quotes/create-payment-quote.md)
- [Membership lifecycle and automatic collection](https://docs.whop.com/api-reference/memberships/membership.md)

These contracts were checked December 4, 2026. Setup fixtures use synthetic responses/local loopback only and are not evidence of live subscription enrollment or renewal collection.
