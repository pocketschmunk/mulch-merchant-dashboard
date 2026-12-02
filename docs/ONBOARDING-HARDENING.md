# Merchant onboarding hardening

This additive change aligns signup/reset browser validation with the existing server password policy and provides narrowly restricted initial-domain typo recovery. It does not activate payments or approve general merchant distribution.

## Account forms

New passwords use15–128well-formed Unicode code points, at most512UTF8bytes. Signup names use the existing server's80UTF16-unit limit and plain-text/nonblank validation. Browser validation runs before signup/reset requests. HTML length attributes are not used for new passwords because they count UTF16units and would miscount valid astral characters. Login rules and server password hashing, email tokens, sessions and paid-access gates are unchanged.

## Correcting an initial domain typo

On Settings → Stores, the server checks the selected paid store's eligibility. An owner can explicitly confirm a different exact myshopify.com domain only for an unused onboarding store that has never started Shopify authorization. The correction retains storeID, owner, country, membership binding, plan and all billing facts. It is not proof of Shopify ownership.

`GET /api/stores/{storeId}/onboarding` returns eligibility. `POST /api/stores/{storeId}/onboarding/correct-domain` accepts exactly `expectedShopDomain`, `shopDomain`, and `confirmed:true`. Existing session, origin, CSRF, paid entitlement and per-store ownership guards precede the route. The transaction locks the store/entitlement, rechecks the old domain and permanent setup history, and rechecks the paid lease at the UPDATE. A competing target reservation returns a non-disclosing409 and rolls back. Successful changes add `store.domain_corrected` audit records.

Any Shopify connection/authorization history, including expired/revoked/uninstalled/redacted records, blocks correction. Any resource, consent, attestation, product, fee-store, sandbox checkout/quote/cart history or non-onboarding audit event blocks it. Deleting a draft is not a workaround because its audit remains. Missing required installed schema fails closed. There is no delete, entitlement unbind/reuse, provider identity reset or connected-shop transfer endpoint.

The client requests server eligibility without performing a mutation, requires explicit same-store confirmation and refreshes the server store list/bootstrap after success. No browser-owned readiness field authorizes a write.

Store selection invalidates pending bootstrap work. Correction completion only refreshes the selected store, and the current-selection-aware loader discards a response if the store or session changes while it is pending. A delayed correction for storeA cannot replace a completed bootstrap for storeB.

## Not resolved by this change

Another account may still have prematurely reserved an unverified domain under the original global uniqueness rule. This recovery cannot release another tenant's reservation or relocate a connected store. A verified ownership/binding design or audited operator recovery remains separate work.

Shopify/Whop distribution, off-platform merchant SaaS billing, supported external-payment approval, real merchant account/KYC/country verification, production tax/discount/application-fee/order/refund integration and live activation remain separate gates. The existing test-host allowlist, provider scopes, fee schedule, seller plans, sandbox carts/orders and all consumed approvals are unchanged. Do not transplant sandbox credentials, data or the test cart button to the main store.

## Focused evidence

New account-form tests45passed; new guard/isolatedPostgreSQL tests25passed; rendered paid-route/access/correction tests74passed; existing isolated merchantAPI tests14passed; current-selection refresh tests5passed. TypeScript and Vite build passed. All database tests use fresh local temporaryPostgreSQL with cleanup; provider operations are mocked or prohibited. One focused read-only check identified the asynchronous store-switch refresh defect, which was corrected and checked on the affected path without a second audit. These checks establish source behavior, not a live production merchant onboarding acceptance.
