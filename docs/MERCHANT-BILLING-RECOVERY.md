# Merchant subscription rebilling and access recovery

This policy applies to **merchants paying Mulch for Standard/Premium dashboard access**, not shoppers subscribing to merchant products.

## Automatic renewal

Whop owns recurring billing and uses the payment method authorized through its checkout. Mulch does not store raw card details, run a second recurring-charge scheduler, or ask merchants to buy a new subscription each month. Earlier read-only sandbox checks found the two existing sandbox subscriptions configured for automatic collection. That is not proof of production renewal execution, a saved-method field, or successful future recovery. Production provider prices and recurring settings are unchanged by this migration.

## Failed renewal and repair

The existing production verifier requires the exact verified merchant identity, Mulch seller account, purchased plan, active membership and positive successfully captured payment in the current period. Past-due, canceled, expired, free/trial and unverified memberships cannot grant access. Old-period payment evidence cannot pay a new period. The durable proof lease is at most 60 seconds and is bounded by the actual paid period.

Failure locks the affected store without deleting data or releasing its entitlement binding. Another independently paid store remains usable. Saving a card or returning with a success parameter cannot restore access; fresh authoritative current-period payment evidence is required.

The locked purchase gate offers **Update billing for your existing Mulch subscription**. The official buyer-authenticated [Whop membership settings](https://whop.com/@me/settings/memberships) let the merchant select the existing Mulch membership, update billing, complete provider recovery if prompted, view invoices, or cancel. This is not a new checkout, Mulch refund endpoint, or provider mutation performed by the app. Merchants with multiple memberships must select the correct one.

Signed-in screens refresh paid access on the existing 60-second cadence while visible and when returning to the page. Hidden tabs do not run interval checks. A verified successful recovery payment can restore the existing store binding. Manual refresh remains available. These checks are not instant webhook revocation and do not themselves request a charge.

Whop controls retry attempts, notifications and required bank authentication. Its documented recovery window can end in cancellation; a card update alone must not be presented as reinstating an already canceled subscription. This migration does not change retry or grace-period settings.

## Paid Plan & billing

Settings → Plan & billing exposes the same official membership settings link to paid Standard and Premium merchants. Actual invoices, stored payment details and effective cancellation dates remain in Whop.

The paid-owned billing GET returns `storeId`, `paidAccessUntil` and `verificationExpiresAt` from the selected store and durable entitlement. The client validates store, plan, status and time boundaries, discards old-store/error/expired results, and keeps the summary tied to the current store. The access-expiry date is not a promised renewal date.

Published $150/$250 monthly plan prices are labeled as published prices, not provider-verified invoice or renewal amounts. Existing native plan IDs and prices remain unchanged.

## Migration boundaries

Only merchant account/billing UI and safe server metadata are moved to production main. No sandbox accounts, data, cart/order/fee/report code, credentials, scopes, provider subscriptions, database migrations, live-payment flags or Shopify themes are transferred. Shopper subscription/renewal/portal engines remain unfinished. Refund work remains deferred. Local tests use mocks and disposable PostgreSQL; this is not a new production purchase or future renewal test.

## Official sources

- [Buyer recurring-payment authorization](https://whop.com/buyer-terms/)
- [Membership collection method and management permissions](https://docs.whop.com/api-reference/memberships/retrieve-membership)
- [Billing portal](https://docs.whop.com/payments-and-billing/manage-billing/billing-portal)
- [Failed renewal and retry window](https://docs.whop.com/payments/payment-declines)
- [Customer payment-method updates](https://docs.whop.com/payments-and-billing/payment-issues/troubleshoot-failed-payments)
