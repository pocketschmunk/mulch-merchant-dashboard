# Mulch Checkout — Privacy Policy & Data Processing Addendum (DPA)

**Effective Date:** *[Insert Launch Date]*  
**Status:** Draft for owner & legal-counsel review prior to public GA publication on `https://mulchcheckout.com/pages/privacy`

---

## Part 1 — Privacy Policy

### 1. Scope

This Privacy Policy explains how Mulch Checkout ("Mulch", "we", "us") collects, uses, encrypts, and retains personal data when:
- Merchants visit `mulchcheckout.com`, purchase a subscription, and use the Mulch Merchant Dashboard; and
- Shoppers complete checkouts, post-purchase offers, or manage recurring subscriptions through Mulch-hosted checkout and Customer Portal interfaces on behalf of a Mulch merchant.

For merchant account and billing data, Mulch acts as an independent **Data Controller**. For shopper checkout, order, and subscription data processed on behalf of a connected Shopify merchant, Mulch acts as a **Data Processor / Service Provider** under Part 2 (DPA) below.

### 2. Categories of Data We Process

- **Merchant Account Data:** Name, verified email address, hashed password, session tokens, Whop membership entitlement status, and declared business country.
- **Encrypted Store Credentials:** Per-store Shopify custom-app Client ID, Client Secret, and OAuth access tokens (encrypted at rest using authenticated `AES-256-GCM`), plus permanent store-bound Whop child account identifiers.
- **Shopper Checkout & Order Data:** Customer name, email address, billing address, shipping address, cart line items, server-calculated tax and shipping quotes, durable encrypted checkout snapshots, and Shopify order write-back identifiers.
- **Payment & Card Security:** Payment card numbers and sensitive payment instrument details are collected directly inside **Whop's secure payment elements** and are **never** stored in raw form on Mulch servers. Mulch stores only tokenized payment/setup references, exact captured amounts, and reconciled fee ledger records.
- **Customer Portal & OAuth Data (Premium Subscriptions):** Whop OAuth session tokens, subscription cadence/cycle state, saved-method reference IDs, requested delivery dates, and retention offer acceptance records.
- **Optional Advertising & Tracking Consent (`mulch-tracking-2026-12-10`):** When a merchant configures optional Meta Pixel / Conversions API destinations, Mulch enforces **strict opt-in shopper consent**. Unconsented checkout sessions emit zero Meta browser tracking tags and transmit no Meta Conversions API events.

### 3. How We Use Data

We process personal data solely to:
1. Authenticate merchant accounts and verify active paid entitlements;
2. Synchronize connected Shopify product catalogs and record verified `PAID` orders;
3. Calculate authoritative server-side tax, shipping, and per-sale fee quotes and reconcile Whop payments;
4. Execute customer-authorized recurring subscription renewals, card replacements, delivery/address updates, and portal cancellations;
5. Detect fraud, prevent duplicate charges, monitor system reliability, and satisfy legal and tax record-keeping obligations.

We do **not** sell personal data or share shopper data for cross-context behavioral advertising without explicit shopper opt-in consent.

### 4. Subprocessors

Mulch relies on the following core infrastructure and payment subprocessors:
- **Whop** — Payment processing, card elements, customer OAuth sign-in, merchant KYC/KYB, and payouts.
- **Shopify** — Connected merchant product catalog and paid-order recording APIs.
- **Render** — Application hosting and managed PostgreSQL database infrastructure (United States).
- **Resend** — Authenticated transactional email delivery (account verification, password resets, support communications).
- **Meta Platforms** *(only when explicitly configured by the merchant AND explicitly consented to by the shopper)*.

### 5. Security & Retention

All data is transmitted over TLS/HTTPS. Sensitive Shopify tokens and checkout snapshots are encrypted at rest with `AES-256-GCM`. Financial reconciliation ledgers and immutable payment/order audit journals are retained as required for accounting, tax, chargeback defense, and regulatory compliance.

### 6. Privacy Rights & Contact

Individuals may request access to, correction of, or deletion of personal data by contacting the relevant merchant directly (for shopper orders) or emailing **privacy@mulchcheckout.com**. Mulch supports Shopify's mandatory privacy webhooks (`customers/data_request`, `customers/redact`, and `shop/redact`) with a 30-day operational fulfillment process.

---

## Part 2 — Data Processing Addendum (DPA) for Merchants

This DPA forms part of the Mulch Terms of Service whenever Mulch processes Shopper Personal Data on behalf of a Merchant ("Controller").

1. **Processing Instructions:** Mulch processes Shopper Personal Data solely on documented instructions from Merchant as necessary to provide the checkout, order write-back, subscription portal, and consented tracking services configured by Merchant.
2. **Confidentiality & Security:** Mulch ensures authorized personnel are bound by confidentiality obligations and maintains technical and organizational safeguards including TLS encryption in transit, `AES-256-GCM` encryption of credentials and checkout snapshots at rest, strict tenant isolation, CSRF/Origin validation, and zero-PII operational logging.
3. **Subprocessor Authorization:** Merchant grants general authorization for the subprocessors listed in Section 4 above. Mulch will maintain data-protection terms with subprocessors substantially consistent with this DPA.
4. **Data Subject & Shopify GDPR Requests:** Upon receiving a signed Shopify `customers/data_request`, `customers/redact`, or `shop/redact` webhook, Mulch durably queues the request, enforces snapshot suppression/erasure rules, and provides structured export packages through its privacy operations workflow (`privacy@mulchcheckout.com`).
5. **Security Incident Notification:** Mulch will notify Merchant without undue delay after becoming aware of a confirmed personal-data breach affecting Shopper Personal Data processed by Mulch.
6. **Deletion & Return:** Upon store disconnection or termination, Mulch disables active Shopify tokens and honors `shop/redact` erasure requests while retaining only immutable financial and tax-reconciliation records strictly required by law.
