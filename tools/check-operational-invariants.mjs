#!/usr/bin/env node
/**
 * Read-only, zero-PII operational invariant checker for Mulch Checkout (M5 / M6).
 *
 * Checks:
 *  1. Fee reconciliation mismatches and store fee review holds
 *  2. Captured payments missing recorded Shopify orders (>15m) & stalled/review completion jobs
 *  3. Stalled recurring subscription renewals (active/trialing past next_renewal_at + 15m)
 *  4. Enabled exact-store reviews expiring within 7 days (or already expired)
 *  5. Active verification-mode payment authorization grants
 *
 * Never prints secrets, emails, customer PII, or raw provider payloads.
 * Exit codes:
 *  0 = healthy (no critical alerts)
 *  1 = execution / database error
 *  2 = one or more critical operational alerts detected
 */
import { Pool } from 'pg';

const QUERY_TIMEOUT_MS = 5000;
const REVIEW_EXPIRY_WARNING_DAYS = Number(process.env.MULCH_REVIEW_WARNING_DAYS || 7);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function parseUuidList(raw) {
  if (!raw) return [];
  return String(raw).split(',').map(v => v.trim().toLowerCase()).filter(v => UUID_RE.test(v));
}
const IGNORE_ATTEMPT_IDS = parseUuidList(process.env.MULCH_INVARIANT_IGNORE_ATTEMPT_IDS);
const IGNORE_JOB_IDS = parseUuidList(process.env.MULCH_INVARIANT_IGNORE_JOB_IDS);

if (!process.env.DATABASE_URL) {
  console.error(JSON.stringify({ ok: false, error: 'DATABASE_URL is required.' }));
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 2,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 5000,
  statement_timeout: QUERY_TIMEOUT_MS,
});

async function run() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');

    const feeMismatches = (await client.query(`
      SELECT id::text AS attempt_id, store_id::text AS store_id, status, issue,
             fee_minor::text AS expected_fee_minor, actual_fee_minor::text AS actual_fee_minor, updated_at
      FROM mulch_fee_attempts
      WHERE status = 'review'
         OR (actual_fee_minor IS NOT NULL AND actual_fee_minor <> fee_minor)
      ORDER BY updated_at DESC
      LIMIT 25
    `)).rows;

    const storeFeeHolds = (await client.query(`
      SELECT id::text AS store_id, fee_review_required, updated_at
      FROM mulch_fee_stores
      WHERE fee_review_required = true
      ORDER BY updated_at DESC
      LIMIT 25
    `)).rows;

    const missingOrders = (await client.query(`
      SELECT a.id::text AS attempt_id, c.id::text AS checkout_id, c.store_id::text AS store_id, a.counted_at
      FROM mulch_fee_attempts a
      JOIN mulch_shopper_checkouts c
        ON c.store_id::text = a.store_id
       AND a.command_key = 'mulch-checkout-' || c.id::text
       AND a.order_reference = 'mulch-checkout:' || c.id::text
      WHERE a.counted_at IS NOT NULL
        AND a.counted_at < clock_timestamp() - interval '15 minutes'
        AND NOT (a.id::text = ANY($1::text[]))
        AND NOT EXISTS (
          SELECT 1 FROM mulch_shopper_orders o
          WHERE o.checkout_id = c.id
            AND o.attempt_id = a.id
            AND o.state = 'recorded'
            AND o.shopify_order_id IS NOT NULL
            AND o.recorded_at IS NOT NULL
        )
      ORDER BY a.counted_at ASC
      LIMIT 25
    `, [IGNORE_ATTEMPT_IDS])).rows;

    const stalledJobs = (await client.query(`
      SELECT id::text AS job_id, checkout_id::text AS checkout_id, store_id::text AS store_id,
             state, last_issue, next_attempt_at, lease_until, updated_at
      FROM mulch_shopper_completion_jobs
      WHERE NOT (id::text = ANY($1::text[]))
        AND (
          state = 'review'
          OR (state = 'pending' AND next_attempt_at < clock_timestamp() - interval '5 minutes' AND updated_at < clock_timestamp() - interval '5 minutes')
          OR (state = 'running' AND lease_until <= clock_timestamp() AND updated_at < clock_timestamp() - interval '5 minutes')
        )
      ORDER BY updated_at ASC
      LIMIT 25
    `, [IGNORE_JOB_IDS])).rows;

    const stalledRenewals = (await client.query(`
      SELECT id::text AS subscription_id, store_id::text AS store_id, state, current_cycle, next_renewal_at, updated_at
      FROM mulch_customer_subscriptions
      WHERE state IN ('active', 'trialing')
        AND next_renewal_at IS NOT NULL
        AND next_renewal_at <= clock_timestamp() - interval '15 minutes'
      ORDER BY next_renewal_at ASC
      LIMIT 25
    `)).rows;

    const expiringReviews = (await client.query(`
      SELECT id::text AS review_id, store_id::text AS store_id, shop_domain, expires_at
      FROM mulch_shopper_checkout_reviews
      WHERE enabled = true
        AND expires_at <= clock_timestamp() + ($1::int * interval '1 day')
      ORDER BY expires_at ASC
      LIMIT 25
    `, [Number.isFinite(REVIEW_EXPIRY_WARNING_DAYS) && REVIEW_EXPIRY_WARNING_DAYS > 0 ? REVIEW_EXPIRY_WARNING_DAYS : 7])).rows;

    const activeVerificationGrants = (await client.query(`
      SELECT id::text AS grant_id, store_id::text AS store_id, mode, scopes, expires_at
      FROM mulch_merchant_payment_authorizations
      WHERE revoked_at IS NULL
        AND expires_at > clock_timestamp()
        AND mode = 'verification'
      ORDER BY created_at DESC
      LIMIT 25
    `)).rows;

    await client.query('COMMIT');

    const summary = {
      checkedAt: new Date().toISOString(),
      baselined: {
        ignoredAttemptIds: IGNORE_ATTEMPT_IDS.length,
        ignoredJobIds: IGNORE_JOB_IDS.length,
      },
      counts: {
        feeMismatches: feeMismatches.length,
        storeFeeHolds: storeFeeHolds.length,
        missingOrders: missingOrders.length,
        stalledJobs: stalledJobs.length,
        stalledRenewals: stalledRenewals.length,
        expiringReviews: expiringReviews.length,
        activeVerificationGrants: activeVerificationGrants.length,
      },
      critical: (
        feeMismatches.length +
        storeFeeHolds.length +
        missingOrders.length +
        stalledJobs.length +
        stalledRenewals.length
      ) > 0,
      warnings: (expiringReviews.length + activeVerificationGrants.length) > 0,
      details: {
        feeMismatches,
        storeFeeHolds,
        missingOrders,
        stalledJobs,
        stalledRenewals,
        expiringReviews,
        activeVerificationGrants,
      },
    };

    console.log(JSON.stringify(summary, null, 2));
    process.exit(summary.critical ? 2 : 0);
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    console.error(JSON.stringify({ ok: false, error: 'Operational invariant check failed; no credentials or PII logged.' }));
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

void run();
