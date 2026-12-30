# M3 Engineering Audit & Execution Plan — Custom Checkout Domains, SSL & Wallets

**Audited Source:** `server/src/checkout-domains.js`, `server/src/checkout-domains-provider.js`, `server/src/app.js`, `server/src/shopper-operations.js` (`main` @ `984dfa9`)  
**Current Production State:** `mulch_checkout_domains` has `0` rows; `MULCH_CHECKOUT_DOMAINS_ENABLED` and `MULCH_CHECKOUT_DOMAINS_RENDER_*` read keys are present on `srv-dc3mffl9el5s738v1960`.

---

## 1. What Is Already Implemented

1. **Subdomain claim & permanent store binding (`checkout-domains.js:108-126`):**
   - Requires the connected Shopify store to have a merchant-owned primary domain (blocks `myshopify.com`, `onrender.com`, `mulchcheckout.com`).
   - Allows one dedicated non-`www` checkout subdomain (e.g., `checkout.merchantbrand.com`) under the verified Shopify primary domain; blocks reserved labels (`www`, `admin`, `api`, `mail`, `smtp`, `ftp`, `autodiscover`).
   - Immutable binding triggers (`mulch_checkout_domain_immutable`, `mulch_checkout_domain_consent_immutable`, schema migrations 15 and 29).
2. **DNS ownership & routing verification:**
   - TXT ownership challenge at `_mulch-checkout.<hostname>`.
   - Direct `CNAME` to the exact canonical Render target (`MULCH_CHECKOUT_DOMAINS_RENDER_TARGET`), no `AAAA`, DNS-only (unproxied), CAA allowing `letsencrypt.org` and `pki.goog`.
   - Live TLS certificate probe verifying exact hostname, validity window, and SHA-256 fingerprint.
3. **Host guard & one-time checkout routing (`checkout-domains.js:580-660`):**
   - `guardHost(req, url)` rejects unknown hosts and merchant/admin APIs on custom hostnames.
   - Routes `/checkout`, `/checkout/store/:storeId`, `/checkout/shopper/:checkoutId`, `/api/checkout-domain/*`, and `/assets/*` on verified custom domains with exact `https://<hostname>` Origin enforcement and domain-bound buyer consent receipts (`mulch-domain-checkout-2026-12-10`).

---

## 2. Exact Gaps to Close Before M3 Exit

Our source audit identified four concrete items required before opening custom checkout domains to beta and GA merchants:

| # | Gap Identified in Source | Location | Required Fix / Action |
| --- | --- | --- | --- |
| 1 | **Render provisioning approvals not yet enabled** | `checkout-domains.js:207-208` | Set `MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED=yes` and `MULCH_CHECKOUT_DOMAINS_COST_APPROVED=yes` on `srv-dc3mffl9el5s738v1960` only when owner approves Render custom-domain provisioning (and review the conservative `includedLimit: 2` workspace cap in `checkout-domains.js:163-177`). |
| 2 | **Subscriptions, upsells & Customer Portal not routed on custom domains yet** | `checkout-domains.js:17-18, 590` | `PUBLIC_PAGE` and `PUBLIC_API` currently permit only one-time `/checkout*` and `/api/checkout-domain/*`. To satisfy M3 Exit Criteria ("live one-time purchase, subscription enrollment, and Customer Portal sign-in succeed end-to-end on `https://checkout.<domain>`"), extend custom-domain host routing + Whop OAuth return/session origin binding for `/customer-subscriptions/*`, `/customer-offers/*`, and `/customer-portal/:storeId` (or document canonical redirect to `app.mulchcheckout.com` for OAuth callback with verified return to the bound custom domain). |
| 3 | **Apple Pay domain association route missing** | `server/src/` (grep found 0 matches for `well-known` / `apple-developer`) | Add read-only `GET /.well-known/apple-developer-merchantid-domain-association` handler on verified custom checkout domains serving Whop's exact domain-association verification file, and add CSP/Permissions-Policy validation for Apple Pay / Google Pay inside Whop Elements. **Do not advertise Apple Pay or Google Pay on `mulchcheckout.com` until verified live on a custom domain.** Never enable Shop Pay. |
| 4 | **`shopper-operations.js` hardcodes `onrender.com` origin** | `server/src/shopper-operations.js:3, 120` | Before switching `APP_ORIGIN` to `https://app.mulchcheckout.com` (M4), update `shopper-operations.js` to accept `https://app.mulchcheckout.com` as an authorized origin alongside `https://mulch-merchant-dashboard.onrender.com` so background incident logging stays active. |

---

## 3. Live M3 Verification Protocol (Once a Merchant-Owned Test Domain Is Connected)

1. Connect a test Shopify store with a real merchant-owned primary domain (not `.myshopify.com`).
2. In **Settings -> Checkout domains**, claim `checkout.<testdomain>`.
3. Publish the returned `_mulch-checkout.checkout.<testdomain>` TXT record and `checkout.<testdomain>` CNAME record (DNS-only, no AAAA) at the DNS provider.
4. Confirm domain provisioning in Mulch and verify Render registers the custom domain and issues a valid TLS certificate.
5. Run **Verify DNS and SSL** and confirm `state = 'verified'`, `ssl.healthy = true`, and `checkoutUrl = 'https://checkout.<testdomain>/checkout'`.
6. Execute end-to-end in the owner's personal browser on `https://checkout.<testdomain>`:
   - One-time checkout (`POST /api/checkout-domain/checkouts` + payment).
   - Subscription enrollment and Customer Portal sign-in (after Gap #2 is implemented).
   - Apple Pay (Safari/iOS) and Google Pay (Chrome) availability check inside Whop Elements (after Gap #3 is implemented).
7. Verify cross-domain isolation: requesting `/api/session`, `/dashboard`, or a foreign store's UUID on `checkout.<testdomain>` returns `404`.
