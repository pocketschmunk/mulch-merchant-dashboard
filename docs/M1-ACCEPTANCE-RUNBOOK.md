# M1 Acceptance Runbook — Positive Tax, Edge Cases, Inventory & Refunds

**Target Service:** `https://mulch-merchant-dashboard.onrender.com` (`srv-dc3mffl9el5s738v1960`)  
**Test Store:** `b853bec8-7176-4562-badb-5afedb17b15f` (`uctv1q-5w.myshopify.com`, child `biz_oAJ1YfmnrQTKue`)  
**Precondition:** Complete M0 first — cancel test subscription `43aa8326-c819-4213-800e-8bf9043bc630` in your personal browser via `/customer-portal/b853bec8-7176-4562-badb-5afedb17b15f` and verify visual polish across desktop and mobile.

---

## 1. Pre-Test Code Audit (Completed Dec 29, 2026)

Before running live cards, the following runtime paths were audited in source (`main` @ `984dfa9`):

- **Tax-line mapping (`server/src/shopper-order-contract.js:183`):** When `taxMinor > 0`, Shopify `orderCreate` writes `taxLines: [{ title: 'Captured tax', rate: effectiveRate(tax, taxableBase), priceSet: money(cart.taxMinor) }]` with `taxesIncluded: row.tax_mode === 'inclusive'`.
- **Tax-inclusive fee calculation:** `gross = price + (tax_mode === 'exclusive' ? tax : 0)`. Mulch's `2.8%` application fee is computed on `gross_minor` (tax-inclusive) before processor deductions.
- **Inventory decrement policy (`server/src/shopper-order-contract.js:186`):** `options: { inventoryBehaviour: 'DECREMENT_OBEYING_POLICY', sendReceipt: false, sendFulfillmentReceipt: false }`.
- **Double-click / idempotency protection:**
  - Client: `ShopperCheckout.tsx` and `CustomerSubscriptionEnrollment.tsx` disable submit buttons via `busy`, guard submission with mutable refs (`setupAttempted`, `enrollmentAttempted`, `paymentAttempted`), and persist stable `requestId` values per checkout route in `sessionStorage`.
  - Server: `shopper-checkout.js` acquires `pg_advisory_xact_lock('mulch-shopper:<storeId>:<requestId>')`; `customer-subscriptions.js` acquires `pg_advisory_xact_lock('mulch-customer-enrollment:<storeId>:<subject>:<requestId>')` and session lock `mulch-customer-subscription:<id>`.

---

## 2. Live Execution Checklist (Owner Personal Browser Only)

> **Invariant:** All customer OAuth sign-in, card entry, 3DS challenges, and payment approvals must occur exclusively in the owner's personal browser. Issue a bounded verification authorization grant only for the exact test scope and amount ceiling, and revoke it immediately afterward.

### Test M1-A — Positive US Sales-Tax One-Time Purchase

1. **Configure nexus & stock:**
   - In Shopify Admin for `uctv1q-5w.myshopify.com`, enable US state sales-tax collection for a target state (e.g., Texas or California) and confirm the test variant is marked **Taxable** and **Track quantity** is enabled.
   - Record the exact pre-purchase available inventory count for the test variant (e.g., `stock_before = N`).
   - Confirm Whop child account `biz_oAJ1YfmnrQTKue` tax registration / tax code matches the store's `tax_mode = 'exclusive'` review (`f312a80f-d32b-4665-9cd2-682984a1c16c`).
2. **Issue bounded verification grant:** Approve `mode = 'verification'`, `operations = ['one_time']`, tight `maxGrossMinor` (e.g., `$5.00`), `maxPayments = 2`, short expiry.
3. **Run checkout in personal browser:** Enter a valid address in the taxed state (using the State dropdown and valid ZIP code).
4. **Verify before card submission:**
   - Server computes non-zero `tax_minor > 0` before card fields become payable.
   - Displayed total equals `goods + shipping + tax`.
5. **Complete payment & verify reconciliation:**
   - Postgres `mulch_fee_attempts`: `tax_minor > 0`, `gross_minor = price_minor + tax_minor`, `fee_minor = round_half_up(gross_minor * 280 / 10000)`, and `actual_fee_minor = fee_minor`.
   - Shopify Admin order: `displayFinancialStatus = PAID`, subtotal matches `goods`, `taxLines` matches `tax_minor`, total matches `gross_minor`.
   - Inventory check: Shopify variant available quantity equals `stock_before - quantity` (`stock_after`).
6. **Fulfillment check:** Fulfill the recorded Shopify order in Shopify Admin and confirm order status transitions to `FULFILLED` without errors or spurious webhook failures in Render logs.

### Test M1-B — Positive US Sales-Tax Recurring Renewal

1. Issue a bounded verification grant covering `['subscription']` for 2 payments.
2. Enroll a test weekly subscription using the taxed state address (Cycle 0) and trigger/observe one off-session renewal (Cycle 1).
3. Verify on both Cycle 0 and Cycle 1:
   - `tax_minor > 0` on both attempts.
   - `actual_fee_minor === fee_minor` calculated on the tax-inclusive `gross_minor`.
   - Matching Shopify `PAID` orders with accurate `taxLines` and inventory decrements.
4. Cancel the test subscription inside the Customer Portal immediately after Cycle 1 verifies, and revoke the verification grant.

### Test M1-C — Decline, 3DS & Idempotency Verification

1. **Declined card:** Attempt a checkout with a deliberately declined card (or card with insufficient funds/locked card) in the personal browser. Confirm:
   - Graceful inline customer-facing error message renders (no crash, no raw JSON/provider dump).
   - No Shopify order is created; fee ledger does not count the failed attempt toward lifetime volume.
2. **3DS challenge (if supported by test card):** Complete a 3DS-challenged payment and confirm return lands cleanly on the verified receipt with exactly one Whop payment and one Shopify order.
3. **Double-click idempotency:** Rapidly double-click the Pay / Enroll button and confirm the button disables immediately on first click and at most one `mulch_fee_attempts` row and one Whop payment are submitted.

---

## 3. Owner Decision Required — Refunds at Launch

Choose one option before locking `mulchcheckout.com` FAQ and Terms copy:

| Criterion | Option A — Manual Merchant SOP at Launch *(Recommended for fastest GA)* | Option B — Automated Reconciliation Pre-GA |
| --- | --- | --- |
| **How refunds work** | Customer contacts merchant; merchant issues refund in **Whop Payouts Portal** and records refund/restock manually in **Shopify Admin** following `docs/MERCHANT-REFUND-SOP.md`. | Merchant still issues the refund in **Whop Payouts Portal** (the shopper API key deliberately has no refund-write scope), then runs Mulch's built-in Whop-to-Shopify reconciliation controller (`server/src/customer-refunds.js`, currently gated off by `MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED`) to record the matching manual-gateway refund in Shopify. |
| **Engineering effort** | **0 days** — SOP already drafted (`docs/MERCHANT-REFUND-SOP.md`) and marketing copy matches honestly ("contact-only, merchant-managed refunds"). | **2–4 days** — add merchant dashboard UI wiring for `/api/stores/:id/customer-refunds/{inspect,reconcile,post}`, enable `MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED=true`, and execute live real-card refund reconciliation acceptance. |
| **Security & scope impact** | Zero new Whop API scopes needed. | Zero new Whop refund-write scopes needed (read-only Whop GET + existing Shopify `write_orders` grant). |

---

## 4. M1 Exit Criteria

- [ ] Positive-tax one-time purchase verified (`tax_minor > 0`, `actual_fee_minor === fee_minor`, Shopify `PAID` order + `taxLines`).
- [ ] Positive-tax recurring renewal verified (`tax_minor > 0`, `actual_fee_minor === fee_minor`, Shopify `PAID` order + `taxLines`).
- [ ] Declined card inline error, 3DS return (where applicable), and double-click idempotency verified clean.
- [ ] Pre/post Shopify variant inventory decrement (`DECREMENT_OBEYING_POLICY`) measured and one recorded order fulfilled in Shopify Admin.
- [ ] Owner locks Refund Option A or Option B and revokes all verification payment authorization grants.
