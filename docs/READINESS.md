# Implementation readiness

Shopper checkout, exact-store review, the shared transaction-fee path, signed payment-event intake and paid Shopify order write-back are implemented. Production financial runtime remains disabled pending first-merchant production acceptance. Saved settings, generic readiness flags, installed schemas and merchant onboarding do not activate customer payments.

Customer failed-renewal payment recovery and dunning are not offered on either plan and are excluded from the development backlog. Their customer-facing navigation, route and configuration screen are removed; existing saved data is retained. This product exclusion does not change merchant Mulch SaaS membership billing repair, access revocation, customer cancellation policy or contact-only refund requests. Shopper payment-incident reconciliation, immutable payment queues and crash recovery remain safety mechanisms, not a customer dunning offering.

## December 8 rollout status

Production schemas 6, 7 and 8 are installed. The production test store has a verified native Shopify paid-order grant and a current approved saved exact-store checkout review. Review readiness is separate from native payment acceptance. Each live merchant still needs its own current ownership, account, identity/country, product, tax, catalog, shipping and consent evidence.

The storefront connector download is deployed. Connector assets are installed on theme `190085038331`, which remains unpublished. No theme publication or live shopper-payment activation is part of this status.

The existing production Render dashboard is confirmed on paid compute with 0.5 CPU and 512 MB memory. Its existing database is confirmed on paid compute with 0.1 CPU and 256 MB memory. Hosting remains on Render; nothing is hosted by Manus. No configured external monitoring service or email alert delivery is claimed here.

The accepted shared-engine sandbox path used Whop hosted checkout for USD32.95. Native collected application-fee evidence was USD0.92, and the matching Shopify TEST order was verified. Captured tax was zero. This acceptance covers the shared fee reconciliation engine through the sandbox-specific hosted-payment and TEST-order adapters.

Production confirmation-token/Elements transport and the production paid-order controller against a live store remain unverified. Native positive-tax acceptance, duplicate/decline scenarios, independent before/after stock measurement and fulfillment verification remain open. Requested inventory policy is not a stock measurement. See [Shopper paid-order writeback](SHOPPER-ORDER-WRITEBACK.md) for the exact acceptance boundary.

## Source-backed account and configuration workflows

Mulch email/password account creation, verification, password reset, server sessions and payment-access gates are implemented as server code with isolated tests. Signup/reset validation matches the existing server password policy. Resend delivery requires the owner's verified sender and key. Paid access requires the owner's configured Whop read-only seller key and actual native verification. Unpaid accounts have purchase, existing-membership billing-repair and verification controls, not private dashboard access.

Standard and Premium are paid plan entitlements; no free dashboard or public demo exists. Exact `owner-admin` access is a separately authorized owner-administration exception. It is not proof of a paid seller membership.

Durable owned-store configuration and resource drafts include checkout design/blocks/preview, thank-you page, offers/discounts, buy links, surveys, Mulch-layout experiments, general settings, shipping and integration identifiers. Premium adds subscription-rule, portal and cancellation configuration. Version conflicts, tenant authorization and server-side plan locks are part of the source. Draft preview uses clearly labeled sample cart/payment content and cannot charge a buyer. Live activation remains separate from configuration.

Operational pages use available ledger facts or honest zero/empty states. They do not invent paid orders, sessions, abandoned carts, subscribers, MRR, provider balances or forecast collections. A future subscription forecast is not spendable cash. AI & MCP remains an unverified settings destination with no defined credential flow or entitlement.

The December 4 [merchant Shopify sales feed](SHOPIFY-SALES.md) adds Home/Overview and Orders reporting from the published Shopify order snapshot, separately from Mulch-verified payments/fees. Exact per-currency receipts, refunds and net receipts exclude test and unclassified legacy orders; missing new fields require refresh. Sales views refresh while visible, preserving the last successful snapshot on errors, with imported rows accessible through pagination. Coverage remains a rolling 60-day order-creation window and at most 1,000 orders, with partial results explicitly marked. Historical/high-volume full-store reporting, unattended event synchronization and Shopify Analytics parity remain unfinished. The older disconnected test-store status is superseded by the verified grant above; a grant alone does not assert actual sales import.

## Provider acceptance and unfinished runtimes

Shopify ownership OAuth and the product/order snapshot paths are implemented. Each merchant's installation and grant must be verified for the relevant read or paid-order capability. The shopper checkout supports its explicitly reviewed one-time catalog, product, tax and shipping contract; unsupported carts fail closed. No native Shopify fallback, Shop Pay route or competitor native traffic split is permitted. Custom domain DNS/SSL and wallet validation require domain/provider proof. Pixels/CAPI and event/funnel collection remain unfinished live-delivery work, not capabilities supplied by saved identifiers.

The shared merchant fee component provides exact cents, tax-inclusive quotes, per-sale application-fee orchestration, tenant/attempt locking, reconciliation and signed webhook processing. The production shopper composition supplies authoritative checkout and exact-store review adapters. Missing or mismatched fee evidence holds the store for review; no automatic top-up or invoice fallback is added. All merchant payment traffic must use the fee service and pass the applicable production acceptance before collection is approved.

One-click upsells, owner-issued refunds with Shopify reconciliation, automatic recurring customer renewals and paid-renewal Shopify orders remain unfinished. Subscription delivery management, the customer portal and cancellation retention experiments also lack complete live runtimes. Their configuration screens do not supply the missing provider adapters, consent/security paths or verified outcomes. A merchant's monthly Mulch seller subscription does not make customer subscriptions functional.

Source tests use isolated PostgreSQL, loopback HTTP and mocked native provider/email responses. They exercise production-controller safety and exact-money handling without live provider calls. Production sender deliverability, supported-market tax outcomes, live-store compatibility, payout timing and customer renewal execution require their own acceptance.

## Owner-controlled live activation

Live merchant fee collection requires all four independent gates: `LIVE_PAYMENT_ACTIVATION_APPROVED`, `TAX_INCLUSIVE_SANDBOX_VERIFIED`, `ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE` and `BUYER_FEES_DISABLED_VERIFIED`. All four production financial gates remain disabled. Dedicated shopper credentials, webhook configuration and the runtime-specific switches remain separate requirements; merchant onboarding, a verified review and schema installation cannot substitute for them.

The accepted sandbox remains separate from the production shopper runtime. Its hosted checkout, payment normalization and TEST-order adapters are not production activation evidence. The unpublished connector installation does not change the published Shopify theme or the separate seller checkout.

The migrated account/billing controls add safe initial-domain typo recovery and official existing-membership management links. They include visible 60-second/return paid-access checks and exact-store billing dates. Failed, expired or unpaid proof locks the affected store without deleting its data; a card update or return URL alone never restores access. Published plan prices are not provider-verified invoice amounts. See [Onboarding hardening](ONBOARDING-HARDENING.md) and [Merchant billing recovery](MERCHANT-BILLING-RECOVERY.md). Customer refunds, their funding/reconciliation and support outreach remain deferred.

## Merchant-created Shopify apps and per-store Whop onboarding

Merchant onboarding implements a released nonembedded store-created Shopify app with encrypted per-store credentials and same-tab OAuth. It then uses a separate store-owned Whop account intent, registered-country declaration, hosted verification, explicit provider refresh and a bound payouts portal. Schemas 4 and 5 and the enabled production merchant modes support that path. See [Merchant-created Shopify apps](MERCHANT-CREATED-SHOPIFY-APPS.md) and [Merchant Whop onboarding](MERCHANT-WHOP-ONBOARDING.md).

On December 3, the dedicated parent-bound production key was installed on the confirmed dashboard, and schemas 4 and 5 were explicitly applied and verified. Normal migration-free startup was restored and the temporary approval revoked. The later test-store Shopify grant is verified, and its current saved exact review is approved. Child-account creation, fresh identity/country approval and payout readiness remain exact-merchant checks; seller billing keys and accepted sandbox evidence are not substitutes.

Setup check separates saved Whop infrastructure, permanent account binding and fresh verification from customer collection. Read-only Refresh checks never creates an account or performs a native verification refresh. The Store review check directs the merchant to Payments for the current exact catalog, product, tax and shipping review. Only the exact `approved` state from the validated current saved review exposes review readiness. The saved review must match its store, owner and canonical shop domain, be enabled, have current owner-administrator approval and remain unexpired. A generic `verified` flag or other readiness metadata cannot approve a review or enable payments.

The privileged privacy tool supports canonical merchant domains only with both explicit merchant mode/domain flags. [The privacy operator runbook](SHOPIFY-PRIVACY-OPERATIONS.md) prepares manual handling; operator assignment, a private delivery channel and actual fulfillment remain separate requirements.

## Transaction-fee and shopper source connection

The permanent onboarded child account connects to the one-time quote/application-fee/payment/actual-fee ledger path. Both quotes must match authoritative tax-inclusive checkout gross and tax. Current access, native Shopify identity, fresh KYC/card/MOR evidence, exact-store review and current consent are rechecked. Browser money/account/readiness overrides are rejected. Stable checkout identity preserves uncertain commands, and reconciliation never submits a replacement charge. Ledger volume, earned tier, review holds and pending slots are not reset. See [Transaction-fee wiring](TRANSACTION-FEE-WIRING.md).

Production startup composes public shopper authorization, durable checkout snapshots, exact-store review and merchant consent with the fee engine. Signed payment-event intake, a durable completion queue, leased retries and crash recovery are implemented. After original capture reconciliation, paid-order processing independently verifies the original Shopify order and preserves unknown outcomes without a replacement mutation. Inventory and fulfillment remain Shopify-owned; a recorded paid order is not fulfillment proof.

These source paths and installed schemas do not enable the financial runtime. First-merchant acceptance must verify the production checkout/payment transport, actual fee evidence and native paid-order outcome within the reviewed store contract. The hosted sandbox result above is the accepted shared-engine evidence, not a completed production direct-payment acceptance.

## Premium subscriber setup

The December 4 subscriber setup source adds a dedicated paid-owned Premium screen with ACTIVE saved Shopify product selection, USD recurring pricing and discounts. It supports explicit 7/30/90-day cadence, tax-treatment preview and durable versioned offer saves. Priced subscription drafts are validated against the current connected, store-owned Shopify snapshot inside the existing resource-save transaction, including saves through the older generic resource API. Legacy unpriced drafts remain readable without inventing a price. See [Subscriber setup](SUBSCRIBER-SETUP.md).

A pure internal compiler prepares the exact bound-child recurring Whop variant contract; it creates no provider product, variant, customer enrollment or real offer ID. This setup does not link customer offers to Mulch’s Standard/Premium seller billing plans. First-charge preview has no extra signup charge or trial. Customer cancellation of future renewals is the intended policy; refund requests remain contact-only, and no live cancellation/refund action is introduced.

Customer subscription tax, shipping, delivery management, automatic renewal/payment synchronization and cascading tax-inclusive fees on each later renewal remain unfinished runtime work. The implemented one-time shopper paid-order path does not supply recurring customer orders or the customer portal. Customer payment and renewal capabilities remain unavailable until their own trusted acceptance contracts are satisfied.
