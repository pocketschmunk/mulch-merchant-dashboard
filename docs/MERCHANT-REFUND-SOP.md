# Merchant Refund Standard Operating Procedure (SOP)

**Policy Scope:** All Mulch Checkout Standard and Premium merchants  
**Refund Model at Launch (Option A):** Contact-only, merchant-managed refunds (no customer self-service refund button)

---

## 1. Policy Invariants

1. **No customer self-service refunds.** Customers cannot trigger refunds inside Mulch Checkout or the Mulch Customer Portal. Customers may cancel future subscription renewals in the portal, which stops future billing without refunding already-captured orders.
2. **Merchant is responsible for refund approval and execution.** The merchant reviews every customer refund request under the store's published refund policy.
3. **Two-system recording until automated reconciliation is enabled.** Because Whop processes the card charge and Shopify tracks order accounting and inventory, the merchant must execute the money refund in Whop and record the refund/restock in Shopify Admin.
4. **Earned Mulch fees and lifetime volume rules.** Refunds do not retroactively raise an earned Mulch fee tier; refer to the Mulch Terms of Service for exact fee and processor refund treatment.

---

## 2. Step-by-Step Merchant Refund Procedure

### Step 1 — Verify the Original Order and Payment Reference

1. Open the order in **Shopify Admin -> Orders**.
2. Confirm the order has the Mulch checkout tag (`mulch-checkout-<checkoutUUID>`) and inspect the **Additional details / Custom attributes** section for:
   - `mulch_payment_id` (`pay_...`)
   - `mulch_checkout_id`
3. Verify the exact captured USD total, tax amount, shipping amount, and whether the order has already been fulfilled or partially refunded.

### Step 2 — Issue the Monetary Refund in Whop Payouts Portal

1. In the Mulch Merchant Dashboard, open **Settings -> Payments** and click **Manage payouts** to open your store-bound **Whop Payouts Portal**.
2. Locate the exact payment matching `mulch_payment_id` (`pay_...`).
3. Verify the payment status is `paid` and confirm the full or partial USD refund amount.
4. Submit the refund inside Whop Payouts Portal and save the resulting Whop refund ID (`rf_...`).
5. Wait until Whop confirms the refund status as `succeeded` (or `pending` if card-network settlement is in flight) before updating Shopify.

### Step 3 — Record the Refund and Inventory Restock in Shopify Admin

1. Return to the matching order in **Shopify Admin -> Orders**.
2. Click **Refund**.
3. Select the exact returned/refunded item quantities and decide whether to check **Restock items** according to your store's inventory policy.
4. Confirm the refund amount matches the exact USD amount refunded in Whop (`rf_...`).
5. Enter a clear internal **Reason for refund** referencing the Whop refund ID (for example: `Refunded via Whop Payouts Portal — rf_xxxxxxxxxxxx`).
6. Because Mulch records paid orders via the manual Whop gateway record in Shopify, recording the refund in Shopify Admin updates Shopify's financial status (`REFUNDED` / `PARTIALLY_REFUNDED`) and inventory counts without triggering a second card charge or external gateway call.
7. Optionally send the customer a refund confirmation email from Shopify or your store's support inbox.

### Step 4 — Subscription Orders (If Applicable)

If the refunded order was a recurring subscription charge and the customer no longer wants future deliveries:

1. Direct the customer to cancel future renewals in their **Customer Portal**, or cancel the subscription from your Mulch Merchant Dashboard (**Subscriptions**).
2. Confirm the subscription state is `canceled` so no subsequent off-session renewal fires.

---

## 3. Troubleshooting & Edge Cases

- **Never issue a refund as a diagnostic test.** Use bounded verification procedures only.
- **Partial refunds & tax:** Match the exact dollar-and-cent amount between Whop and Shopify so sales-tax reporting in Shopify remains accurate.
- **Disputes / Chargebacks:** Manage disputes directly inside your store-bound Whop Payouts Portal; do not issue a duplicate refund once a formal chargeback is already open.

---

## 4. Future Automation Note (Option B — Built-In Reconciliation Path)

Mulch's server codebase already includes a merchant-scoped Whop-to-Shopify refund reconciliation controller (`server/src/customer-refunds.js`, gated behind `MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED=true`). Once enabled and live-verified after GA (or pre-GA if Option B is chosen in M1), merchants will still initiate the refund inside Whop Payouts Portal (preserving zero refund-write scope on Mulch's shopper payment key), and Mulch will verify the succeeded `rf_...` receipt read-only and post the exact allocated manual-gateway refund record to Shopify automatically.
