# Owner-Admin Store Review Standard Operating Procedure (SOP)

**Purpose:** Repeatable 10-minute checklist for approving exact-store shopper checkout reviews (`mulch_shopper_checkout_reviews`) through the Mulch Owner Admin UI — zero raw SQL required.

---

## 1. Preconditions Before Starting a Review

Confirm the merchant store satisfies all prerequisites in the Owner Admin UI:

1. **Verified active paid entitlement:** Store is bound to a server-verified **Standard (`$150/mo`)** or **Premium (`$250/mo`)** Whop membership (never approve unpaid or expired stores).
2. **Current merchant checkout policy consent:** `consent = true` is recorded for the store.
3. **Permanent store bindings verified:**
   - Canonical `.myshopify.com` domain matches the merchant's connected store-created Shopify app.
   - Granted Shopify OAuth scopes include `read_products`, `write_orders` (which implies `read_orders`), and Protected Customer Data approval (Customer data, Name, Address, Email; no Phone) is confirmed active.
   - Store is a **live/non-development Shopify store** (production paid-order write-back rejects Shopify development stores).

---

## 2. The 10-Minute Exact-Store Review Checklist

| Step | Check | What to Verify | Pass Criteria |
| --- | --- | --- | --- |
| **1. Domain & Storefront Ownership** (1 min) | Live Shopify storefront & primary domain | Visit the store's public URL and confirm real branding, contact info, published refund/shipping/privacy policies, and match with the canonical `myshopify.com` domain. | Genuine active merchant storefront; no placeholder/shell site. |
| **2. Prohibited & Restricted Screening** (2 min) | Catalog vs. `docs/legal/PROHIBITED-BUSINESSES.md` | Inspect every product in the store's imported Shopify snapshot and live catalog against Mulch's Prohibited & Restricted Business Policy and Whop's underwriting rules. | Zero prohibited items (illegal goods, weapons, controlled substances, counterfeit goods, deceptive supplements, adult/gambling, high-risk dropship scams). |
| **3. Exact Variant Allowlist** (2 min) | `allowed_variants` & active product catalog | Confirm all reviewed variants are `ACTIVE`, physical USD goods with positive prices (`> $0.00`), no unsupported bundles/mixed carts, and match the bound Whop product (`product_id`). | Exact `gid://shopify/ProductVariant/...` list matches merchant catalog. |
| **4. Tax Mode & Tax Code** (1 min) | `tax_mode` & `tax_code_id` | Confirm `tax_mode` (`exclusive` or `inclusive`) matches Shopify's `taxesIncluded` setting (`catalog.shop.taxesIncluded`) and Whop's assigned `tax_code_id` matches the product category. | Exact parity between Shopify tax configuration and Mulch review. |
| **5. Shipping Resource & Rates** (1 min) | `shipping_resource_id` & `shipping_version` | Confirm saved USD shipping zones and flat/free-over thresholds are current, valid, and compatible with Shopify `taxShipping` settings (`shippingMinor === 0` or `taxShipping === true`). | Exact shipping resource ID & version locked into review. |
| **6. Whop Child Account KYC & Capabilities** (2 min) | Bound `biz_...` child account | Confirm the permanent per-store Whop child account under `biz_9mMz04b8KEJcd7` has fresh approved KYC/identity, registered country match, active card-processing capability, and payout readiness (no open required actions or holds). | Fresh Whop verification shows approved & payable. |
| **7. Expiry & Authorization Window** (1 min) | `expires_at` & payment authorization scope | Set an explicit `expires_at` window (standard 30 days during beta; up to 90 days post-beta) and approve exact scopes (`one_time`, plus `subscription` / `upsell` / `retention` for Premium stores that pass review). | Review saved as `enabled = true` through Owner Admin UI. |

---

## 3. Ongoing Review Expiry Monitoring (Preventing Silent Outages)

An expired `mulch_shopper_checkout_reviews.expires_at` immediately blocks live shopper checkouts (fail-closed by design). To ensure live merchants never experience unexpected checkout downtime:

1. Run `node tools/check-operational-invariants.mjs` on a scheduled cadence (every 10–15 minutes or daily digest).
2. Any enabled store review within **7 days of `expires_at`** appears under `details.expiringReviews`.
3. At **T-7 days**, notify the merchant via `support@mulchcheckout.com` to confirm whether their catalog, tax mode, or shipping rates have changed.
4. At **T-3 days**, execute a 3-minute re-verification and issue a fresh overlapping review through the Owner Admin UI before the prior review expires.
5. Never extend or bypass a review if the store's Whop account has an active compliance hold, fee reconciliation hold (`mulch_fee_stores.fee_review_required = true`), or unresolved prohibited-item issue.
