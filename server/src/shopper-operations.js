const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SERVICE_ID = 'srv-dc3mffl9el5s738v1960';
const ALLOWED_ORIGINS = new Set([
  'https://mulch-merchant-dashboard.onrender.com',
  'https://app.mulchcheckout.com',
]);
const QUERY_TIMEOUT_MS = 3000, INTERVAL_MS = 60000, DEFAULT_STORE_LIMIT = 25, MAX_STORE_LIMIT = 1000, BATCH = 5, INCIDENT_LIMIT = 50;
function configuredStoreLimit(raw) {
  if (typeof raw !== 'string' || !/^[1-9][0-9]*$/.test(raw.trim())) return DEFAULT_STORE_LIMIT;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed >= DEFAULT_STORE_LIMIT && parsed <= MAX_STORE_LIMIT ? parsed : DEFAULT_STORE_LIMIT;
}
const COUNTS = Object.freeze({ fee_review: 'feeReview', fee_pending: 'feePending', order_review: 'orderReview',
  missing_order: 'missingOrders', completion_review: 'completionReview', stalled_job: 'stalledJobs' });
const FEE_ISSUES = Object.freeze(['manual_reconciliation_required', 'provider_outcome_unknown',
  'provider_identity_mismatch', 'captured_gross_or_tax_mismatch', 'application_fee_collection_mismatch']);
const ORDER_ISSUES = Object.freeze(['capture_pending', 'capture_review', 'identity_mismatch', 'snapshot_mismatch',
  'refund_review', 'native_access_unavailable', 'native_lookup_unavailable', 'native_lookup_ambiguous',
  'native_proof_mismatch', 'native_outcome_unknown', 'native_rejected', 'development_store_blocked', 'native_identity_mismatch']);
const COMPLETION_ISSUES = Object.freeze(['reconciliation_pending', 'processor_unavailable', 'retry_exhausted',
  'reconciliation_review', ...ORDER_ISSUES.filter(issue => issue !== 'capture_pending')]);
const ISSUES = Object.freeze({ fee_review: FEE_ISSUES, fee_pending: FEE_ISSUES,
  order_review: ORDER_ISSUES, missing_order: ORDER_ISSUES,
  completion_review: COMPLETION_ISSUES, stalled_job: COMPLETION_ISSUES });
const literalList = values => values.map(value => `'${value}'`).join(',');
const safeSqlIssue = (column, issues) => `CASE WHEN ${column} IN (${literalList(issues)}) THEN ${column} ELSE 'operator_review' END`;
const TABLES = Object.freeze({ migrations: 'mulch_schema_migrations', stores: 'mulch_app_stores',
  reviews: 'mulch_shopper_checkout_reviews', checkouts: 'mulch_shopper_checkouts', limits: 'mulch_shopper_rate_limits',
  orders: 'mulch_shopper_orders', jobs: 'mulch_shopper_completion_jobs', fees: 'mulch_fee_stores', attempts: 'mulch_fee_attempts' });
const SCHEMA = `SELECT ${Object.entries(TABLES).map(([alias, table]) => `to_regclass('${table}') AS ${alias}`).join(',')}`;

// The complete counts and limited incident projection share one statement/snapshot.
// Fee ledger store/merchant columns are text; application identities are UUIDs.
// Store-wide fee holds can prevent shopper payments even without a shopper checkout.
// Every operational relation is rooted in the CURRENT exact store/owner pair.
const STATUS = `WITH owned AS MATERIALIZED (
  SELECT s.id,s.owner_id FROM mulch_app_stores s WHERE s.id=$1::uuid AND s.owner_id=$2::uuid LIMIT 1
), fees AS MATERIALIZED (
  SELECT f.id,f.merchant_id,f.fee_review_required,f.updated_at
  FROM mulch_fee_stores f JOIN owned s ON f.id=s.id::text AND f.merchant_id=s.owner_id::text
  WHERE f.id=$1::text AND f.merchant_id=$2::text
), checkouts AS MATERIALIZED (
  SELECT c.id,c.store_id,c.owner_id FROM mulch_shopper_checkouts c
  JOIN owned s ON c.store_id=s.id AND c.owner_id=s.owner_id
  WHERE c.store_id=$1::uuid AND c.owner_id=$2::uuid
), attempts AS MATERIALIZED (
  SELECT a.id,a.store_id,a.status,a.issue,a.actual_fee_minor,a.counted_at,a.updated_at,c.id AS checkout_id
  FROM mulch_fee_attempts a JOIN fees f ON a.store_id=f.id AND f.merchant_id=$2::text
  LEFT JOIN checkouts c ON c.store_id::text=a.store_id AND c.owner_id=$2::uuid
    AND a.command_key='mulch-checkout-' || c.id::text AND a.order_reference='mulch-checkout:' || c.id::text
  WHERE a.store_id=$1::text
), orders AS MATERIALIZED (
  SELECT o.checkout_id,a.id AS attempt_id,o.state,o.issue,o.shopify_order_id,o.recorded_at,o.updated_at
  FROM mulch_shopper_orders o JOIN checkouts c ON o.checkout_id=c.id AND o.store_id=c.store_id AND o.owner_id=c.owner_id
  LEFT JOIN attempts a ON a.id=o.attempt_id AND a.checkout_id=c.id AND a.store_id=$1::text
  WHERE o.store_id=$1::uuid AND o.owner_id=$2::uuid
), jobs AS MATERIALIZED (
  SELECT j.id,j.checkout_id,a.id AS attempt_id,j.state,j.last_issue,j.updated_at,j.finished_at,j.next_attempt_at,j.lease_until
  FROM mulch_shopper_completion_jobs j JOIN checkouts c ON j.checkout_id=c.id AND j.store_id=c.store_id AND c.owner_id=$2::uuid
  LEFT JOIN attempts a ON j.attempt_id=a.id AND a.checkout_id=c.id AND a.store_id=$1::text
  WHERE j.store_id=$1::uuid
), fee_reviews AS MATERIALIZED (
  SELECT a.id,a.checkout_id,a.id AS attempt_id,'fee_review'::text AS kind,
    ${safeSqlIssue('a.issue', FEE_ISSUES)} AS issue,a.updated_at AS observed_at
  FROM attempts a WHERE a.status='review' OR (a.status<>'failed' AND a.issue IN (${literalList(FEE_ISSUES)}))
), attention AS MATERIALIZED (
  SELECT id,checkout_id,attempt_id,kind,issue,observed_at FROM fee_reviews
  UNION ALL
  SELECT f.id::uuid,NULL::uuid,NULL::uuid,'fee_review','operator_review',f.updated_at FROM fees f
    WHERE f.fee_review_required AND NOT EXISTS (SELECT 1 FROM fee_reviews)
  UNION ALL
  SELECT a.id,a.checkout_id,a.id,'fee_pending',${safeSqlIssue('a.issue', FEE_ISSUES)},a.counted_at
    FROM attempts a WHERE a.counted_at<$3::timestamptz-interval '15 minutes' AND a.actual_fee_minor IS NULL
  UNION ALL
  SELECT o.checkout_id,o.checkout_id,o.attempt_id,'order_review',${safeSqlIssue('o.issue', ORDER_ISSUES)},o.updated_at
    FROM orders o WHERE o.state IN ('review','unknown','blocked')
  UNION ALL
  SELECT a.id,a.checkout_id,a.id,'missing_order','operator_review',a.counted_at
    FROM attempts a WHERE a.checkout_id IS NOT NULL AND a.counted_at<$3::timestamptz-interval '15 minutes'
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.checkout_id=a.checkout_id AND o.attempt_id=a.id
        AND o.state='recorded' AND o.shopify_order_id IS NOT NULL AND o.recorded_at IS NOT NULL)
  UNION ALL
  SELECT j.id,j.checkout_id,j.attempt_id,'completion_review',${safeSqlIssue('j.last_issue', COMPLETION_ISSUES)},j.finished_at
    FROM jobs j WHERE j.state='review' AND j.finished_at IS NOT NULL
  UNION ALL
  SELECT j.id,j.checkout_id,j.attempt_id,'stalled_job',${safeSqlIssue('j.last_issue', COMPLETION_ISSUES)},j.updated_at
    FROM jobs j WHERE j.updated_at<$3::timestamptz-interval '5 minutes' AND
      ((j.state='pending' AND j.next_attempt_at<$3::timestamptz-interval '5 minutes')
        OR (j.state='running' AND j.lease_until<=$3::timestamptz))
), totals AS (
  SELECT jsonb_build_object(${Object.entries(COUNTS).map(([kind, count]) => `'${count}',count(*) FILTER (WHERE kind='${kind}')`).join(',')}) AS counts
  FROM attention
), limited AS (
  SELECT id,checkout_id,attempt_id,kind,issue,observed_at FROM attention
  ORDER BY observed_at ASC NULLS LAST,kind,id LIMIT ${INCIDENT_LIMIT}
)
SELECT s.id AS store_id,s.owner_id,t.counts,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('id',l.id,'checkoutId',l.checkout_id,'attemptId',l.attempt_id,
    'kind',l.kind,'issue',l.issue,'observedAt',l.observed_at) ORDER BY l.observed_at ASC NULLS LAST,l.kind,l.id)
    FROM limited l),'[]'::jsonb) AS incidents
FROM owned s CROSS JOIN totals t`;

const validId = value => typeof value === 'string' && UUID.test(value);
const sameId = (a, b) => validId(a) && validId(b) && a.toLowerCase() === b.toLowerCase();
const emptyCounts = value => Object.fromEntries(Object.values(COUNTS).map(key => [key, value]));
const safeDate = value => {
  if (!(value instanceof Date) && typeof value !== 'string') return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};
const countValue = value => {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value))) throw new Error('unavailable');
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error('unavailable');
  return number;
};

/** Read-only operations view and existing-app log observer. No constructor I/O,
 * providers, payment gates, refreshes, writes, email, migrations or new workers.
 * On unavailable evidence numeric zeros are placeholders ONLY: available=false
 * and the message explicitly forbid treating them as an all-clear. The public
 * status accepts only a trusted current store row; it rechecks DB ownership.
 * Optional logger/clock/timers are dependency-injection seams for finite fixtures.
 */
export function createShopperOperations({ pool, env = {}, logger = value => console.warn(value),
  clock = () => Date.now(), timers = { setInterval, clearInterval } } = {}) {
  const settings = Object.freeze({ ...env });
  const storeLimit = configuredStoreLimit(settings.MULCH_SHOPPER_OPERATIONS_STORE_LIMIT);
  const configured = settings.RENDER_SERVICE_ID === SERVICE_ID && ALLOWED_ORIGINS.has(settings.APP_ORIGIN)
    && typeof pool?.query === 'function';
  let timer = null, busy = null, stopped = true, rotation = 0, monitorUnavailable = false;
  const signatures = new Map(); // Bounded to the current storeLimit list.
  const query = (text, values = []) => pool.query({ text, values, query_timeout: QUERY_TIMEOUT_MS });
  const checkedAt = () => {
    try { const result = new Date(clock()).toISOString(); return result; }
    catch { return new Date().toISOString(); }
  };
  const unavailable = (storeId, time) => ({ storeId: validId(storeId) ? storeId : null, available: false,
    checkedAt: time, counts: emptyCounts(0), incidents: [], truncated: false,
    message: 'Shopper operations unavailable. No all-clear can be determined from the current database evidence.' });
  async function schemaReady() {
    if (typeof pool?.query !== 'function') return false;
    try {
      const tables = (await query(SCHEMA)).rows;
      if (tables?.length !== 1 || Object.keys(TABLES).some(key => !tables[0][key])) return false;
      const versions = (await query('SELECT version FROM mulch_schema_migrations WHERE version=ANY($1::int[])', [[6, 7, 8]])).rows;
      return versions?.length === 3 && [6, 7, 8].every(version => versions.some(row => row.version === version));
    } catch { return false; }
  }
  async function status(row) {
    const time = checkedAt();
    let storeId = null, ownerId = null;
    try {
      storeId = row?.id; ownerId = row?.owner_id;
      if (!validId(storeId) || !validId(ownerId)) return unavailable(storeId, time);
      // Snapshot IDs before any await; never let a mutable route row retarget a read.
      if (!(await schemaReady())) return unavailable(storeId, time);
      const result = (await query(STATUS, [storeId, ownerId, time])).rows;
      if (result?.length !== 1 || !sameId(result[0].store_id, storeId) || !sameId(result[0].owner_id, ownerId)) return unavailable(storeId, time);
      const found = result[0];
      const counts = Object.fromEntries(Object.values(COUNTS).map(key => [key, countValue(found.counts?.[key])]));
      const total = Object.values(counts).reduce((sum, value) => sum + value, 0);
      if (!Number.isSafeInteger(total) || !Array.isArray(found.incidents) || found.incidents.length !== Math.min(total, INCIDENT_LIMIT)) return unavailable(storeId, time);
      const seen = new Set(), projectedCounts = emptyCounts(0);
      const incidents = found.incidents.map(incident => {
        if (!incident || !Object.hasOwn(COUNTS, incident.kind) || !validId(incident.id)
          || (incident.checkoutId !== null && !validId(incident.checkoutId))
          || (incident.attemptId !== null && !validId(incident.attemptId))) throw new Error('unavailable');
        const key = `${incident.kind}:${incident.id.toLowerCase()}`;
        if (seen.has(key)) throw new Error('unavailable');
        seen.add(key); projectedCounts[COUNTS[incident.kind]]++;
        return { id: incident.id, checkoutId: incident.checkoutId, attemptId: incident.attemptId, kind: incident.kind,
          issue: ISSUES[incident.kind].includes(incident.issue) ? incident.issue : 'operator_review',
          observedAt: safeDate(incident.observedAt) };
      });
      if (Object.keys(counts).some(key => projectedCounts[key] > counts[key])) return unavailable(storeId, time);
      return { storeId, available: true, checkedAt: time, counts, incidents, truncated: total > INCIDENT_LIMIT,
        message: total ? 'Shopper operations need attention. Review the original records; do not create replacement charges or orders.'
          : 'No shopper operations attention found in the current database snapshot. This does not verify provider readiness or payment activation.' };
    } catch { return unavailable(storeId, time); }
  }
  function log(value) { try { logger(value); } catch { /* Logging must never affect the application. */ } }
  function unavailableLog() {
    if (monitorUnavailable || stopped) return;
    monitorUnavailable = true;
    log({ event: 'mulch_shopper_monitor_unavailable' });
  }
  async function scan() {
    if (stopped) return;
    if (!(await schemaReady())) { unavailableLog(); return; }
    if (stopped) return;
    let stores;
    try {
      stores = (await query(`SELECT id,owner_id FROM mulch_app_stores ORDER BY id LIMIT ${storeLimit}`)).rows;
      if (!Array.isArray(stores) || stores.length > storeLimit
        || stores.some(row => !validId(row.id) || !validId(row.owner_id))
        || new Set(stores.map(row => row.id.toLowerCase())).size !== stores.length) throw new Error('unavailable');
    } catch { unavailableLog(); return; }
    if (stopped) return;
    const current = new Set(stores.map(row => row.id.toLowerCase()));
    for (const key of signatures.keys()) if (!current.has(key)) signatures.delete(key);
    let unavailableThisScan = false;
    const count = Math.min(BATCH, stores.length), startIndex = stores.length ? rotation % stores.length : 0;
    for (let index = 0; index < count && !stopped; index++) {
      const row = stores[(startIndex + index) % stores.length];
      const result = await status(row);
      if (stopped) break;
      if (!result.available) { unavailableThisScan = true; unavailableLog(); continue; }
      const key = row.id.toLowerCase(), signature = JSON.stringify([row.owner_id.toLowerCase(), result.counts, result.truncated]);
      const previous = signatures.get(key);
      if (Object.values(result.counts).some(value => value > 0) && previous !== signature) {
        log({ event: 'mulch_shopper_attention', storeId: result.storeId, counts: result.counts, truncated: result.truncated });
      }
      // Zero replaces the prior signature: recurrence after recovery alerts again.
      signatures.set(key, signature);
    }
    rotation = stores.length ? (startIndex + count) % stores.length : 0;
    if (!unavailableThisScan && !stopped) monitorUnavailable = false;
  }
  function wake() {
    if (stopped || busy) return;
    busy = scan().catch(unavailableLog).finally(() => { busy = null; });
  }
  function start() {
    if (!configured) return false;
    // Do not restart during stop's finite in-flight scan.
    if (stopped && busy) return false;
    stopped = false;
    if (!timer) { timer = timers.setInterval(wake, INTERVAL_MS); timer?.unref?.(); }
    wake(); return true;
  }
  async function stop() {
    stopped = true;
    if (timer) timers.clearInterval(timer);
    timer = null;
    if (busy) await busy;
  }
  return Object.freeze({ status, start, stop });
}
