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
| 1 | **Render provisioning approvals not yet enabled** | `checkout-domains.js:207-208` | **Pending owner approval:** Set `MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED=yes` and `MULCH_CHECKOUT_DOMAINS_COST_APPROVED=yes` on `srv-dc3mffl9el5s738v1960` when ready to provision custom domains (note: `includedLimit: 2` is Render's workspace-level free domain allowance; per-store binding is already strictly 1 domain via `store_id UNIQUE`). |
| 2 | **Subscriptions, upsells & Customer Portal entrypoints on custom domains** | `checkout-domains.js` | **Implemented (code + tests):** Verified custom domains now safely hand off `GET /customer-portal`, `/customer-portal/:storeId` (rejecting foreign store UUIDs with `404`), `/customer-subscriptions/checkouts/:id/offers/:offerId`, and `/customer-offers/(checkouts|cancellation-intents|acceptances)/:id` via `303 See Other` (`Referrer-Policy: no-referrer`, preserving `#token=...` fragments) to canonical `APP_ORIGIN`, keeping Whop OAuth `__Host-` cookies and registered `redirect_uri` cryptographically anchored to `APP_ORIGIN`. |
| 3 | **Apple Pay domain association & Permissions-Policy wallet gate** | `checkout-domains.js`, `app.js`, `static.js` | **Implemented (code + tests):** Added read-only `GET /.well-known/apple-developer-merchantid-domain-association` on verified custom domains and canonical `APP_ORIGIN` behind `MULCH_APPLE_PAY_DOMAIN_ASSOCIATION` (`404` when unset), plus opt-in `MULCH_EXPRESS_WALLETS_VERIFIED=yes` gate in `static.js` (`payment=()` remains strict default). **Pending:** Obtain Whop's domain-association payload and verify Apple Pay / Google Pay live on a custom domain before advertising wallets. Never enable Shop Pay. |
| 4 | **Hardcoded `onrender.com` origin in `shopper-operations.js` & `customer-whop-auth.js`** | `server/src/shopper-operations.js`, `server/src/customer-whop-auth.js` | **Implemented (code + tests):** Both modules now authorize both `https://mulch-merchant-dashboard.onrender.com` and `https://app.mulchcheckout.com`, and `shopper-operations.js` accepts bounded `MULCH_SHOPPER_OPERATIONS_STORE_LIMIT` (`25..1000`, default `25`). |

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
