# Merchant subscription rebilling and access recovery

This policy applies to **merchants paying Mulch for Standard/Premium dashboard access**, not shoppers subscribing to a merchant's products.

## Automatic renewal

Whop owns recurring billing and uses the payment method authorized and saved through its checkout. Mulch does not save raw card details, run a second recurring-charge scheduler, or ask merchants to buy a new subscription each month. The native read-only sandbox check found both existing merchant subscriptions configured with `collection_method: charge_automatically`. This proves their collection configuration, not that a future renewal or failed-payment recovery has executed. The Membership response does not expose a `payment_method_id` field; its absence must not be reported as a missing saved card. Existing production seller plan prices and all provider settings remain unchanged.

## Failed renewal

The existing server verifier requires the exact verified merchant identity, seller account, purchased plan, active membership and positive successfully captured payment in the current period. Past-due, canceled, expired, free/trial and unverified memberships cannot grant access. Old-period payment evidence cannot pay a new period. Access has a maximum 60-second durable proof lease and is bounded by the actual paid period; expired/unpaid access is rejected by the server even if a browser still shows previously loaded content.

Failure locks the affected paid store without deleting data or freeing/reassigning its entitlement binding. Another independently paid store remains accessible. Billing update does not substitute for payment: the correct current-period recovery charge must succeed before the verifier restores the original store and membership.

## Repair while locked

The purchase gate now offers an explicit **Update billing for your existing Mulch subscription** section. Merchants can sign in to Whop, select their existing Mulch membership, update the payment method, complete Whop recovery if prompted, or cancel that membership. No self-service refund or transfer action is implemented by this Mulch screen. Whop may expose its own account controls; this does not promise they can all be disabled.

Production uses the documented public, buyer-login-protected membership settings URL. Sandbox uses only the documented sandbox entry point and instructs the merchant to select Profile/Orders; it does not guess a sandbox portal path or fall back to production. The dedicated read-only billing key is not expanded with `member:manage` merely to get a membership `manage_url`.

Signed-in purchase-gate and dashboard screens recheck access on the existing 60-second cadence while visible and when returning to the page. A verified successful recovery payment restores server-authorized store access automatically. The manual refresh button remains available. Opening a billing page, saving a card or returning with a success parameter cannot grant access. Hidden tabs do not trigger the interval's provider checks.

Whop controls its recovery retries, customer notifications and required bank authentication. Its current documentation describes a five-day retry window and cancellation if still unpaid afterward. Do not assume a card update reinstates an already canceled subscription. Mulch does not send a retry/charge request or alter Whop's retry/grace settings in this change.

## Manage billing before a failure

Settings → Plan & billing now exposes the same official existing-membership management entry point to paid Standard and Premium merchants. It supports buyer-authenticated payment-method updates, invoice/history viewing and cancellation in Whop; these are not new Mulch mutation endpoints. The merchant must select the correct existing membership if they have several. Whop displays the cancellation effective date. Mulch follows verified native membership status and paid evidence; no immediate-versus-end-of-period cancellation policy is invented by this screen.

The existing paid-owned billing GET adds only `storeId`, `paidAccessUntil` and `verificationExpiresAt`, from the actual selected store and durable entitlement. The client checks exact store/plan/status and current paid and verification boundaries, drops unused provider fields, suppresses old-store responses and fails closed on unavailable or expired evidence. The summary tracks the store metadata already refreshed by the existing access checks; it does not add another billing scheduler. Refresh payment verification remains an explicit action and never creates a charge.

Published $150/$250 plan prices are labeled as published prices, **not provider-verified invoice or renewal amounts**. The previously misleading provider-verified price label is removed. Actual invoices, saved billing details and effective cancellation dates remain in Whop. Paid-access expiry is not presented as the next invoice date or a prediction that renewal will succeed. Existing provider prices/settings remain unchanged.

## Delivery boundaries

This source change targets the existing sandbox branch and Free Render sandbox only. No credentials, scopes, hooks, provider subscriptions, recurring collection settings, merchant-customer payment flags, database schemas, accepted sandbox carts/orders, Shopify landing or production services are changed. Refund work remains deferred. Future shopper subscription engines remain unfinished and separate.

## Official sources

- [Buyer recurring-payment authorization](https://whop.com/buyer-terms/)
- [Membership collection method and manage URL permissions](https://docs.whop.com/api-reference/memberships/retrieve-membership)
- [Billing portal and public membership settings](https://docs.whop.com/payments-and-billing/manage-billing/billing-portal)
- [Failed renewal, retry window and recovery](https://docs.whop.com/payments/payment-declines)
- [Customer payment-method update steps](https://docs.whop.com/payments-and-billing/payment-issues/troubleshoot-failed-payments)
