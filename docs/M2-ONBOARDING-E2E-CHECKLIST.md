# M2 Execution Checklist — Self-Serve Merchant Onboarding & Storefront Connector E2E

**Goal:** Prove a brand-new, non-admin external merchant can complete signup through live published-theme checkout with **zero manual database edits**.

---

## 1. Environment & Gate Audit (`srv-dc3mffl9el5s738v1960`)

Audited against `server/src/shopify-security.js`, `server/src/merchant-payment-activation.js`, and Render environment variable keys on December 29, 2026:

| Gate / Variable | Status on Render | Commercial GA Readiness |
| --- | --- | --- |
| `SHOPIFY_MERCHANT_APPS_ENABLED` | Present (`yes`) | Supports per-merchant store-created Shopify apps. |
| `SHOPIFY_ALLOWED_SHOPS` | Present (must be `paid-owned`) | `shopify-security.js:48` allows any canonical `.myshopify.com` shop owned by a paid merchant when set to `paid-owned`. Confirm exact value in Render Dashboard is `paid-owned` (not `mulch-integration-test.myshopify.com`). |
| `BILLING_VERIFICATION_ENABLED` | Present | Verifies paid Whop Standard (`plan_GcWXKubnKvKib`) / Premium (`plan_HchAp18dt8rm5`) entitlements automatically on refresh. |
| `MULCH_MERCHANT_WHOP_ONBOARDING_ENABLED` | Present | Enables per-store Whop child account creation and hosted KYC onboarding under `biz_9mMz04b8KEJcd7`. |
| `MULCH_TEST_COMPLIMENTARY_*` | Present (test-only exception) | Review before public GA; keep strictly scoped or remove after beta if no longer needed. |
| Four Live Financial Activation Gates (`LIVE_PAYMENT_ACTIVATION_APPROVED`, `TAX_INCLUSIVE_SANDBOX_VERIFIED`, `ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE`, `BUYER_FEES_DISABLED_VERIFIED`) | Only `LIVE_PAYMENT_ACTIVATION_APPROVED` currently listed | **Action after M1 passes:** Owner approves setting all four live gates so `mode = 'live'` store authorizations can be granted through Owner Admin UI without relying on `MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED`. |

---

## 2. Clean-Room New-Merchant Dry Run (Zero SQL Edits)

Use a fresh non-admin email address and a separate test Shopify store (never `lumierebeaute`):

1. **Account signup & email delivery:**
   - Open `https://mulch-merchant-dashboard.onrender.com` (or `https://app.mulchcheckout.com` once cut over in M4).
   - Register a new email/password account.
   - Verify the verification email arrives promptly from `auth.mulchcheckout.com` (check spam/inbox placement on Gmail, Outlook, and iCloud).
   - Complete email verification and sign in; confirm unpaid state shows the Purchase gate with zero private dashboard access.
2. **Paid Whop plan purchase & automatic unlock:**
   - Click **Purchase Standard** (`https://pay.mulchcheckout.com/?plan=standard`) or **Purchase Premium** (`?plan=premium`) using the exact verified merchant email.
   - Complete payment in Whop, return to Mulch, and click **Refresh payment verification**.
   - Confirm server automatically detects the active membership and unlocks `StoreCreator` with zero DB edits.
3. **Store creation & entitlement binding:**
   - Create the store in `StoreCreator`, verifying the **Declared country** `<select>` dropdown defaults to `United States` and binds the unassigned entitlement once.
4. **Store-created Shopify app OAuth & snapshot sync:**
   - Follow **Settings -> Store & Shopify** to create a nonembedded app in Shopify Dev Dashboard with the exact callback URL and scopes (`read_products`, `read_orders`, `write_orders`, `read_all_orders`) plus Protected Customer Data (Customer data, Name, Address, Email; no Phone).
   - Save Client ID & Client Secret in Mulch, complete same-tab OAuth, and verify product and order snapshots import cleanly.
5. **Per-store Whop child account & KYC:**
   - Open **Settings -> Payments**, select the registered country, and click **Connect payments**.
   - Complete hosted Whop KYC onboarding, return to Mulch, click **Refresh verification**, and confirm the bound child account shows verified status and working **Manage payouts** link.
6. **Owner-Admin exact-store review approval (UI only, zero SQL):**
   - Sign in as the Owner Admin (`MULCH_OWNER_ADMIN_EMAIL`), review the new store's exact catalog, tax mode, and shipping configuration using `docs/STORE-REVIEW-SOP.md`, and approve the review (`mulch_shopper_checkout_reviews`) and bounded/live payment authorization strictly through the Owner Admin UI.
7. **Published Shopify theme storefront connector test:**
   - Download the storefront connector bundle from **Settings -> Storefront connector** (or install the hosted one-line `/checkout-loader.js` script).
   - Install on a **published** test Shopify theme (replacing the earlier unpublished theme `190085038331` test).
   - Visit the live storefront as a shopper: add a reviewed physical USD item to the cart, click Checkout, and confirm seamless handoff into Mulch Checkout with exact cart items and quantities intact — and zero fallback to native Shopify checkout or Shop Pay.

---

## 3. Merchant Dashboard Setup UI Audit Notes

Reviewed `Purchase.tsx`, `StoreOnboarding.tsx`, and `Help.tsx` on December 29, 2026:

- **Clear & accurate:** Domain typo correction (`StoreOnboarding.tsx`), country dropdown (`Purchase.tsx`), and `Help.tsx` step-by-step guides clearly distinguish configuration from live payment activation and never misstate pricing or features.
- **Follow-up polish to verify during dry run:**
  - In `Help.tsx:24`, the support email currently displays `main@mulchcheckout.com`; update to `support@mulchcheckout.com` once the M6 support inbox is live in Resend.
  - During Step 4–6 of the dry run, note any friction points in `Shopify.tsx`, `MerchantPayments.tsx`, `ShopperReview.tsx`, and `SubscriptionSetup.tsx` so merchant-facing copy can be tightened before M7 beta.

---

## 4. M2 Exit Criteria

- [ ] `SHOPIFY_ALLOWED_SHOPS=paid-owned` confirmed in Render Dashboard.
- [ ] Fresh non-admin merchant completes Steps 1–7 end-to-end with zero manual Postgres writes.
- [ ] Published Shopify theme Add-to-Cart -> Checkout handoff verified live on desktop and mobile.
