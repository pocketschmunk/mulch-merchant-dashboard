# M5 Production Operations Runbook — Scaling, Backups, Monitoring & Alerts

**Service:** `srv-dc3mffl9el5s738v1960` (`mulch-merchant-dashboard`, workspace `tea-dbtall6k1f9s73bbkdog` / `mulchHQ`)  
**Database:** `dpg-dc37b4vlot8c739aki40-a` (`mulch-dashboard-db`, Postgres 16, Oregon)

---

## 1. Compute & Database Scaling Plan (Requires Explicit Owner Approval)

> **Guardrail:** Never upgrade paid Render plans automatically without separate explicit owner approval. Preserve `PAYLOAD_ENCRYPTION_KEY`, `NATIVE_CHECKOUT_AUTHORITY_MS`, and pre-deploy command `node tools/migrate-product-runtimes.mjs --apply`.

| Resource | Current Plan | Recommended Pre-Beta / GA Target | Why |
| --- | --- | --- | --- |
| Web Service `srv-dc3mffl9el5s738v1960` | `0.5c-512mb` (1 instance) | **Standard (`1–2 CPU / 2 GB RAM`)** | Prevents memory pressure / OOM restarts under concurrent checkout traffic, Shopify catalog/order syncs, and background renewal/completion workers. |
| Postgres `dpg-dc37b4vlot8c739aki40-a` | `0.1c-256mb` (1 GB disk, `highAvailabilityEnabled: false`) | **Production Tier (Basic-1GB / Pro-4GB+ with automated daily backups, PITR, disk autoscaling enabled)** | Eliminates 256 MB RAM/connection exhaustion and provides Point-in-Time Recovery (PITR) for financial ledgers (`mulch_fee_attempts`, `mulch_shopper_orders`, `mulch_customer_subscriptions`). |

### Multi-Instance Worker Locking Audit (Completed Dec 29, 2026)

Before scaling `numInstances > 1` or splitting workers into a dedicated Render background worker service, all background workers in `server/src/` were audited:

- **Paid-order completion queue (`server/src/shopper-completion.js:271`):** Safe — claims jobs via `FOR UPDATE SKIP LOCKED LIMIT 1` with lease heartbeat and advisory lock `mulch-shopper-order:<id>` in `shopper-orders.js:132`.
- **Subscription renewal worker (`server/src/customer-subscriptions.js:160, 1041-1052`):** Safe — every subscription renewal and reconciliation acquires session advisory lock `pg_try_advisory_lock(hashtextextended('mulch-customer-subscription:<id>', 0))` before reading state or submitting provider commands.
- **Tracking CAPI outbox (`server/src/customer-tracking-repository.js:205-224`):** Safe — claims outbox rows via `FOR UPDATE SKIP LOCKED`.
- **Merchant onboarding / Shopify OAuth / billing / domain provisioning / refunds:** Safe — all serialize mutations via Postgres advisory locks (`pg_try_advisory_lock` / `pg_advisory_xact_lock`).
- **Known scaling limits to address before >25 merchants or `app.mulchcheckout.com` cutover:**
  1. `server/src/shopper-operations.js:4` caps background log scanning at `STORE_LIMIT = 25` stores.
  2. `server/src/shopper-operations.js:3, 120` checks `settings.APP_ORIGIN === 'https://mulch-merchant-dashboard.onrender.com'`; update to accept `https://app.mulchcheckout.com` before changing `APP_ORIGIN`.
  3. `server/src/start.js:9` sets `Pool({ max: 10 })`; confirm total connections (`numInstances * 10 + migrations + invariant checks`) stay comfortably below the upgraded Render Postgres `max_connections` limit.

---

## 2. External Uptime & TLS Monitoring

Configure an external probe service (Better Stack, UptimeRobot, or Checkly) with immediate SMS + email notifications to the owner:

- **Primary health probe URL:** `GET https://mulch-merchant-dashboard.onrender.com/healthz` (and `GET https://app.mulchcheckout.com/healthz` once live).
  - *Note:* The exact live Render health endpoint is `/healthz` (returns HTTP `200`, `{"ok":true,"sourceOnly":true}`).
- **Marketing site probe URL:** `GET https://mulchcheckout.com` (once published in M4) and `GET https://pay.mulchcheckout.com`.
- **Interval:** Every 60 seconds from at least 2 regions.
- **Alert triggers:** 2 consecutive non-200 responses, response latency > 5 seconds, or TLS certificate expiring within 14 days.

---

## 3. Zero-PII Operational & Business-Invariant Alerting

The built-in log observer (`server/src/shopper-operations.js`) writes structured zero-PII warnings (`mulch_shopper_attention`, `mulch_shopper_monitor_unavailable`) to Render logs every 60 seconds.

In addition, this repository now includes **`tools/check-operational-invariants.mjs`**, a read-only, zero-PII invariant checker that inspects Postgres for all M5 & M6 launch-critical conditions:

1. **Fee reconciliation mismatches & holds:** Any `mulch_fee_attempts` row where `actual_fee_minor IS NOT NULL AND actual_fee_minor <> fee_minor`, or `status = 'review'`, or `mulch_fee_stores.fee_review_required = true`.
2. **Missing Shopify orders & stalled completion jobs:** Any captured attempt (`counted_at < now() - interval '15 minutes'`) without a `recorded` `mulch_shopper_orders` row, or any `mulch_shopper_completion_jobs` row in `review` / overdue (`pending` or expired `running` lease > 5 minutes).
3. **Stalled automatic renewal worker:** Any `active` or `trialing` `mulch_customer_subscriptions` row whose `next_renewal_at <= now() - interval '15 minutes'` without an in-progress paid cycle.
4. **Expiring exact-store reviews (M6 reminder):** Any enabled `mulch_shopper_checkout_reviews` row with `expires_at <= now() + interval '7 days'` (so live stores never silently lose payment eligibility on review expiry).
5. **Active bounded verification grants:** Reports any unrevoked `verification`-mode grants in `mulch_merchant_payment_authorizations`.

### Running the Invariant Checker

```sh
# Read-only check against production Postgres (prints zero-PII JSON summary; exits 2 if critical invariants fire)
node tools/check-operational-invariants.mjs
```

Schedule this script every 10–15 minutes via a Render Cron Job (or external runner with read-only DB credentials) and route non-zero exit codes / Render deploy-and-error notifications to owner email/Slack. Also configure Render log-stream alerting (e.g., Better Stack Logs / Datadog / Papertrail) on:
- `HTTP 5xx` spikes on `srv-dc3mffl9el5s738v1960`
- `mulch_shopper_attention` or `mulch_shopper_monitor_unavailable`
- Whop webhook `401` signature-verification spikes on `POST /api/webhooks/whop/shopper`

---

## 4. Backup & Restore Verification Drill

Before admitting beta merchants (M7), execute one non-destructive restore drill:

1. Create a fresh temporary Postgres instance in the isolated **`mulch-sandbox`** Render workspace (never restore over `dpg-dc37b4vlot8c739aki40-a`).
2. Restore the latest automated backup / snapshot of `mulch-dashboard-db` into the isolated target.
3. Verify against the restored database (with all payment transport flags **disabled**):
   - `mulch_schema_migrations` contains all expected versions.
   - Row counts match for `mulch_users`, `mulch_app_stores`, `mulch_fee_stores`, `mulch_fee_attempts`, `mulch_shopper_orders`, and `mulch_customer_subscriptions`.
   - `node tools/check-operational-invariants.mjs` executes cleanly against the restored instance.
   - Confirm `PAYLOAD_ENCRYPTION_KEY` and `MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY` are safely backed up in the owner's offline password manager (losing `PAYLOAD_ENCRYPTION_KEY` makes encrypted checkout snapshots unreadable).
4. Record the drill date, restore duration (RTO), and snapshot lag (RPO), then tear down the temporary restore target.
