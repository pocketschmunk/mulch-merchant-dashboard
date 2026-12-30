# Mulch Checkout — Merchant Quickstart & Support Setup Guide

This guide walks new Shopify merchants from purchasing a Mulch plan to accepting live card payments, and documents the Resend DNS configuration required for `support@mulchcheckout.com` and `privacy@mulchcheckout.com`.

---

## Part A — Merchant Quickstart (Step-by-Step)

### 1. Create Your Account & Choose a Plan

1. Visit **https://mulchcheckout.com** and choose your plan:
   - **Standard (`$150/month` per store):** Branded Mulch checkout builder, post-purchase one-click upsells, discounts, surveys, shipping configuration, Shopify paid-order synchronization, and analytics.
   - **Premium (`$250/month` per store):** Everything in Standard plus fixed 7/30/90-day customer subscriptions, Customer Portal (pause/resume/cancel future renewals, card replacement, future delivery date & address re-quotes), and one-cycle cancellation retention offers.
2. Both plans share the same per-store lifetime captured Mulch gross (tax-inclusive) transaction fee schedule:
   - **`2.8%`** below `$50,000`
   - **`1.5%`** from `$50,000` to `$249,999.99`
   - **`0.5%`** from `$250,000` and above
   - The entire crossing payment receives the lower rate; earned rates never increase. Whop payment processing fees are separate.
3. Sign up in the Mulch Merchant Dashboard using the **exact same email address** you used at checkout, verify your email, and click **Refresh payment verification**.
4. Create your store by entering your store name, exact `.myshopify.com` domain, registered country (from the dropdown), and selecting your verified membership.

### 2. Create & Connect Your Store-Created Shopify App

1. Open **Settings -> Store & Shopify** in the Mulch Merchant Dashboard.
2. In your own **Shopify Dev Dashboard**, create a new **nonembedded** app using the exact Application URL and Callback URL displayed in Mulch.
3. Request the exact required Admin API scopes:
   - `read_products`
   - `read_orders`
   - `write_orders` (required for recording paid Shopify orders)
   - `read_all_orders` (optional for historical order reporting beyond 60 days)
4. Under **Protected Customer Data** in Shopify, request **Customer data**, **Name**, **Address**, and **Email** (do **not** select Phone).
5. Release the app version, paste its **Client ID** and **Client Secret** into Mulch's secure connection form (never share secrets in email, chat, or Liquid code), and approve OAuth installation in the same browser tab.
6. Confirm your Shopify products and orders sync cleanly inside **Settings -> Store & Shopify**.

### 3. Complete Per-Store Whop Verification & Payouts Setup

1. Open **Settings -> Payments** in Mulch.
2. Select the actual registered country of your person or business and click **Connect payments**.
3. Complete identity, business, and bank verification strictly inside Whop's hosted onboarding forms.
4. Return to Mulch and click **Refresh verification**. Once Whop approves your account, your **Manage payouts** link becomes available.

### 4. Configure Shipping, Checkout Design & Exact-Store Review

1. Configure your USD shipping zones and rates under **Settings -> Shipping**.
2. Customize your checkout blocks and branding under **Checkout -> Design** (draft previews use clearly labeled sample data and never charge a card).
3. *(Premium only)* Configure recurring product offers (7, 30, or 90-day billing), portal settings, and optional one-cycle retention offers under **Subscriptions -> Setup**.
4. Review your **Settings -> Setup check** screen and submit your store for Mulch's exact-store catalog, tax, and shipping review. Once approved by Mulch, live card checkout is enabled for your reviewed products.

### 5. Install the Shopify Storefront Connector

1. Open **Settings -> Storefront connector** in Mulch.
2. Either install the hosted single-line loader script (`/checkout-loader.js`) or download the Liquid snippet & asset bundle (`mulch-shopper-checkout.liquid` + `mulch-shopper-checkout.js`) into your Shopify theme following `storefront/INSTALL.md`.
3. Verify on your published theme that clicking Checkout from the cart hands off cleanly into Mulch Checkout with exact items and quantities (no Shop Pay or native Shopify checkout fallback).

### 6. Configure a Custom Checkout Domain (Optional — M3)

1. Ensure your Shopify store uses a merchant-owned primary domain (e.g., `yourbrand.com`).
2. Open **Settings -> Checkout domains** and claim a dedicated non-`www` subdomain (e.g., `checkout.yourbrand.com`).
3. Add the displayed **TXT** ownership record (`_mulch-checkout.checkout.yourbrand.com`) and **CNAME** record (`checkout.yourbrand.com` -> exact Render target, **DNS only / unproxied**, no `AAAA` records, CAA permitting `letsencrypt.org` and `pki.goog`).
4. Click **Verify DNS and SSL** after propagation to confirm valid TLS.

---

## Part B — Activating `support@mulchcheckout.com` & `privacy@mulchcheckout.com` (Owner Ops — M6)

Current Resend audit (Dec 29, 2026): `auth.mulchcheckout.com` is verified for outbound transactional sending (receiving disabled), and zero Resend inboxes exist.

To activate live merchant support and privacy fulfillment addresses on `mulchcheckout.com`:

1. **Option 1 (Resend Inboxes on `mulchcheckout.com`):**
   - Add `mulchcheckout.com` as a domain in Resend with both **Sending** and **Receiving** enabled.
   - Publish the returned SPF, DKIM, DMARC, and Receiving MX records at the `mulchcheckout.com` DNS registrar.
   - Verify the domain in Resend and create Resend inboxes for `support@mulchcheckout.com` and `privacy@mulchcheckout.com`.
2. **Option 2 (Dedicated Mailbox Provider — e.g., Google Workspace / Fastmail / Cloudflare Email Routing):**
   - Configure MX, SPF (`include:_spf.google.com` or provider equivalent), DKIM, and DMARC (`v=DMARC1; p=quarantine; rua=mailto:dmarc@mulchcheckout.com`) on `mulchcheckout.com`, keeping outbound app auth emails isolated on `auth.mulchcheckout.com`.
   - Create `support@mulchcheckout.com` and `privacy@mulchcheckout.com` mailboxes and verify inbound/outbound inbox placement across Gmail, Outlook, and iCloud.
3. **Update in-app support link:** Once `support@mulchcheckout.com` is receiving mail, update `client/src/pages/Help.tsx` from `main@mulchcheckout.com` to `support@mulchcheckout.com`.
4. **Assign privacy operator:** Name the responsible operator for `docs/SHOPIFY-PRIVACY-OPERATIONS.md` (`customers/data_request`, `customers/redact`, `shop/redact`) with access to `privacy@mulchcheckout.com`.
