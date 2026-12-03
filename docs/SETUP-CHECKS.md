# Merchant setup and sandbox evidence

Settings → Setup check provides an actionable, read-only view for the currently selected paid-owned store. Its paid membership and Shopify ownership checks remain separate from customer-payment readiness. Each action link opens the relevant existing dashboard settings; it does not connect an account, update billing, cancel a subscription, charge a buyer or activate payments.

## Existing sandbox proof

When sandbox reporting is enabled for the exact TEST store, the page reuses the existing durable sandbox sales report for the last 30 days. It separately describes verified captured payments, actual collected Mulch fee evidence and matching Shopify TEST-order evidence. A requested fee is not a collected fee. Missing, pending, mismatched or review-required evidence cannot produce a clean success summary. Historical proof outside the stated window is not shown as current-window evidence.

These are fake-money sandbox results. A successful TEST order does not prove fulfillment, and a captured test payment does not establish business verification, payout availability, production tax or discount handling, customer subscription renewals or permission to process live payments. Live payment, store-review and checkout/fulfillment readiness remain blocked. The page never creates a replacement checkout to resolve a review-required attempt.

Setup evidence uses existing database records. It makes no merchant payment-account refresh call, emits no native response bodies or customer details, and does not change fee progress, production analytics, MRR or account configuration. Normal paid-membership verification still applies through the existing access guard. Disabled sandbox reporting does not query its reporting tables. Current paid ownership is enforced by the server, including after the snapshot is assembled.

## Current-store safety

The response names the exact store. The client accepts only minimal known check fields and statuses; unused payloads and external action URLs are not retained. Refresh clears the prior result. Foreign-store, superseded, unmounted and failed results cannot replace current evidence. Switching stores or request context hides the prior result immediately, while an updated read is loading.

The check is not an instant subscription-failure webhook. Existing merchant access uses bounded paid-proof verification leases and visible access reconciliation. Updating billing does not itself restore access; current-period successful payment must be verified. Whop remains responsible for automatic merchant rebilling. Refund work remains owner-deferred, and no self-service refund control is added.
