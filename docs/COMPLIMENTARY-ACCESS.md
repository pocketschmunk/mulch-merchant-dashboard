# Complimentary Premium access

The owner approved one complimentary Premium store for the existing verified email account `admin@ashai.solutions`, durable user ID `a5358ed0-9199-4ba5-86f4-924fdc2eaefa`. The grant has no subscription-fee expiry. Normal tax-inclusive transaction fees still apply. It does not give owner-administrator privileges, approve a store review, create a Whop child account, activate shopper payments, or change any provider plan.

`server/src/complimentary-access.js` pins both the durable user ID and the current verified database email. Its internal entitlement binding is explicitly marked `complimentary`; all native provider/payment identifier fields are empty. Paid-period and paid-verification timestamps are not asserted. The API returns `accessSource: complimentary` and one active Premium entitlement for client access gating. Billing returns null paid-period/verification dates and displays the waiver, not a paid subscription.

Normal access/refresh idempotently provisions this one binding after email verification. It can be claimed by exactly one store through the existing locked store-creation transaction. Refresh preserves the binding and never creates a second grant or reactivates an explicitly revoked row. The account must create/connect its own store through normal onboarding. No store/domain is silently assigned, and no existing merchant/store/provider identities are reused.

Normal authentication, session/CSRF, tenant ownership, current verified email, fee consent, native Shopify authorization, Whop verification, owner review and financial gates remain required. A changed email, removed verification, foreign user ID, recreated same-email account, wrong provider marker, or revoked entitlement cannot use this exception. The owner administrator remains only `main@mulchcheckout.com` with its original exact durable ID.

To revoke this specific grant, disable the source exception or set `active=false` on its exact internal entitlement through an explicitly owner-authorized operation. Do not delete the binding to revoke it: the idempotent provisioner would create an eligible absent binding again. Do not invent a paid Whop membership, zero-price plan, payment receipt or administrator role. No new credential or schema migration is required.

The owner previously requested an indefinite Premium waiver for `ripewq-kq.myshopify.com`. This account has not been silently bound to that domain; the actual store selected during onboarding must be checked before any store-specific operation.
