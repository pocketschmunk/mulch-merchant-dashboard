# Complimentary Premium access

One existing verified account has an owner-approved complimentary Premium grant with no subscription-fee expiry. Normal tax-inclusive transaction fees still apply. The grant does not give owner-administrator privileges, approve a store review, create a Whop child account, activate shopper payments or change a provider plan.

## Private identity configuration

The server obtains the exact existing identity from `MULCH_COMPLIMENTARY_USER_ID` and `MULCH_COMPLIMENTARY_EMAIL`. Owner-administrator access uses the separate `MULCH_OWNER_ADMIN_USER_ID` and `MULCH_OWNER_ADMIN_EMAIL` pair. Keep actual values in private deployment configuration, never in source, documentation, test fixtures or client bundles. The example environment file deliberately leaves them blank.

Both identifiers in a pair must be valid and configured. Missing, partial or invalid configuration disables that exception. Changing these values is an access-control operation, not a way to onboard or grant another account access. Recreated accounts never inherit the grant based on email alone.

## Durable access rules

`server/src/complimentary-access.js` checks the exact durable user ID and the current verified database email. Its internal entitlement binding is explicitly marked `complimentary`; native provider/payment identifier fields remain empty. Paid-period and paid-verification timestamps are not asserted. The API returns `accessSource: complimentary` and one active Premium entitlement for client access gating. Billing displays the waiver with null paid-period/verification dates.

Normal access/refresh idempotently provisions that binding after email verification. It can be claimed by exactly one store through the existing locked store-creation transaction. Refresh preserves the binding and never creates a second grant or reactivates an explicitly revoked row. The account connects its own store through normal onboarding; no store/domain is silently assigned.

Normal authentication, session/CSRF, tenant ownership, current verified email, fee consent, native Shopify authorization, Whop verification, owner review and financial gates remain required. A changed email, removed verification, foreign user ID, recreated same-email account, wrong provider marker or revoked entitlement cannot use this exception.

To revoke the grant, disable its private configuration or set `active=false` on its exact internal entitlement through an explicitly owner-authorized operation. Do not delete the binding to revoke it: the idempotent provisioner could recreate an eligible absent binding. Do not invent a paid Whop membership, zero-price plan, payment receipt or administrator role. No schema migration is required.
