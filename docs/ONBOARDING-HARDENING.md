# Merchant onboarding hardening

This selective migration aligns signup/reset browser validation with the existing server policy and provides narrowly restricted initial-domain typo recovery. It does not activate payments or approve general merchant distribution.

## Account forms

New passwords require 12–128 well-formed Unicode code points and at most 512 UTF-8 bytes. Signup names retain the existing server maximum of 80 UTF-16 units and plain-text/nonblank validation. New-password validation runs before signup/reset requests, and server login validation accepts passwords meeting the same minimum. HTML UTF-16 length constraints do not replace the Unicode policy. Login-form behavior, password hashing, email tokens, sessions and authoritative paid-access gates remain unchanged.

## Correcting an initial domain typo

Settings → Stores requests server eligibility for the selected paid-owned store. An owner may explicitly confirm a new exact `myshopify.com` domain only for an unused onboarding store that has never begun Shopify authorization. The correction preserves store ID, owner, country, purchased membership binding, plan and billing facts. It is not Shopify ownership proof.

`GET /api/stores/{storeId}/onboarding` reads eligibility. `POST /api/stores/{storeId}/onboarding/correct-domain` accepts only `expectedShopDomain`, `shopDomain` and `confirmed:true`. Existing session, origin, CSRF, paid-entitlement and per-store ownership guards precede the operation. The transaction locks store and entitlement, checks the exact old domain and history, and rechecks the verification lease and paid period when updating. A conflicting target reservation returns a non-disclosing conflict and rolls back. Success writes a `store.domain_corrected` audit record.

Any existing Shopify connection or authorization history, including tombstones, blocks correction. Resource, consent, attestation, product, fee-store or non-onboarding audit history also blocks it. Removing a draft does not erase its audit. Required production schema must exist; uncertainty fails closed. Optional sandbox-history tables are checked if present but are not required or created in production. There are no new database migrations, entitlement-unbind, delete, provider-identity reset or connected-store transfer endpoints.

The client requires explicit same-store confirmation, refreshes the store list after success and invalidates pending bootstrap reads on store/session changes. A delayed response for store A cannot replace store B's current state.

## Remaining boundaries

Another tenant's premature unverified domain reservation cannot be released by this feature. A verified ownership/binding design or audited operator recovery remains separate work.

Shopify distribution, external SaaS billing and payment approval, real merchant Whop onboarding/KYC/country evidence, production customer tax/discount/fee/order integration and live activation remain separate gates. Seller plan IDs/prices, provider scopes, production startup/settings, Shopify allowlist and themes remain unchanged. No sandbox accounts/data/cart code or test checkout button is transferred. Refund implementation and testing remain deferred.

Evidence for the selective production migration comes from affected source/client tests and disposable PostgreSQL, not a new live merchant mutation or purchase.
