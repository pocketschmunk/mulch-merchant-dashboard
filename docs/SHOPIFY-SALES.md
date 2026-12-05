# Merchant Shopify sales on the Mulch dashboard

Each paid merchant connects their own Shopify app in **Settings → Store & Shopify**. Its encrypted credentials and verified Shopify identity remain bound to that purchased store. The connection uses the existing `read_products,read_orders` permissions and Shopify API `2026-10`; this release does not request additional access, install a theme script, write an order or activate payments.

## Where the data appears

**Home** and **Analytics → Overview** show Shopify-reported sales separately from Mulch-verified payment activity. **Analytics → Orders** provides paginated access to every imported Shopify order, with the independently verified Mulch payment list underneath. The two sources are never added together, so a sale appearing in both does not count twice.

Sales groups retain each order's shop currency. Totals use exact decimal arithmetic, not USD conversion or binary floating-point money. The dashboard reports amounts received and refunded by Shopify, net received, current order totals, subtotal, tax, shipping, discounts and average received amount per order with a payment. Order rows include financial, fulfillment, cancellation and test status. No customer names, emails, phone numbers, addresses or payment-method details are requested or shown.

**Net received means Shopify's reported amount received minus its reported amount refunded.** A current order total already reflects edits/returns, so refunds are not subtracted from that total a second time. Net received is not Whop's settled balance, bank availability or net proceeds after processor fees. Current totals include unpaid/canceled orders where Shopify reports them; receipts, refunds and financial status distinguish them from paid sales. Test orders and older snapshots without a verified test flag are excluded from financial totals. Missing receipt/refund fields require a new import rather than being treated as zero.

## Refresh and coverage

Sales views load saved evidence, then request a bounded import when the connection is valid and the successful snapshot is at least 60 seconds old. They refresh while visible and do not start overlapping requests or poll hidden tabs. The server rechecks the genuine session and current paid store ownership and coalesces recent successful imports under the existing shop lock. Settings retains its explicit **Sync now** action. There is no unattended worker or guarantee of instant updates while the dashboard is closed.

The importer currently covers orders **created in the latest 60 days**, up to **1,000 orders** and 1,000 products. Every imported order remains accessible through dashboard pagination. A truncated import is marked partial; figures are not advertised as complete store totals. Refunds or edits on older orders outside this creation window are not included. Lifetime Shopify sales, historical access beyond 60 days, product-level breakdowns, conversion attribution and matching Shopify's entire Analytics report set are not supplied by this release. Expanded history and higher-volume resumable ingestion require a separate app/access and storage extension.

A failed refresh preserves the last successful snapshot and shows an error rather than claiming success. Shopify uninstall/redaction removes the associated snapshots; existing privacy suppression still prevents erased orders from reappearing. Authorized private exports now retain the new non-identifying sales fields as well as the previous order fields.

## Native connection still required

The production test store had no Shopify connection or imported snapshot at the December 4 read-only check. Source tests and a deployment cannot substitute for a genuine installation. Sign in with a currently verified paid merchant membership, open Store & Shopify, provide this store's app credentials privately in that form, and approve its OAuth installation. A refunded merchant membership cannot be used to bypass paid verification. Never paste the Client Secret into chat, source or a public file.

The paid-owned APIs are `GET /api/stores/:storeId/shopify/sales` and CSRF-protected `POST /api/stores/:storeId/shopify/sales-refresh` with an empty JSON object. They cannot accept browser-selected prices, fee rates, provider accounts, scopes or forced bypasses. No customer charge/refund/cancellation or merchant plan change is part of this feed.

## Sources

[Shopify Order, API 2026-10](https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Order) documents `totalReceivedSet`, `totalRefundedSet`, current totals, test and cancellation fields. [Shopify orders query](https://shopify.dev/docs/api/admin-graphql/2026-10/queries/orders) documents cursor pagination and order filtering. Merchant setup and privacy requirements remain in [Merchant-created apps](MERCHANT-CREATED-SHOPIFY-APPS.md) and [Shopify integration](SHOPIFY-INTEGRATION.md).
