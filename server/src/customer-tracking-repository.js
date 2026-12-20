import { randomUUID } from 'node:crypto';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';
import { fail } from './security.js';

export class CustomerTrackingRepository {
  constructor(pool, client = null) { this.pool = pool; this.db = client ?? pool; this.client = client; }
  async schemaReady() {
    try {
      const row = (await this.db.query(`SELECT to_regclass('mulch_schema_migrations') AS migrations,
        to_regclass('mulch_tracking_sessions') AS sessions, to_regclass('mulch_tracking_events') AS events,
        to_regclass('mulch_tracking_checkout_sessions') AS bindings, to_regclass('mulch_tracking_outbox') AS outbox,
        to_regclass('mulch_tracking_rate_limits') AS limits, to_regclass('mulch_shopper_checkouts') AS checkouts,
        to_regclass('mulch_fee_attempts') AS attempts, to_regclass('mulch_fee_stores') AS stores`)).rows[0];
      return !!row && Object.values(row).every(Boolean)
        && (await this.db.query('SELECT version FROM mulch_schema_migrations WHERE version=13')).rows.length === 1;
    } catch { return false; }
  }
  async transaction(work) {
    if (this.client) return work(this);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout='5s'");
      await client.query("SET LOCAL statement_timeout='10s'");
      const result = await work(new CustomerTrackingRepository(this.pool, client));
      await client.query('COMMIT'); return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  async rateLimit(keyHash, limit, seconds = 60) {
    const result = await this.db.query(`INSERT INTO mulch_tracking_rate_limits(key_hash,window_start,hits,expires_at)
      VALUES($1,floor(extract(epoch FROM clock_timestamp())/$2::int)::bigint,1,clock_timestamp()+($2::int*interval '2 seconds'))
      ON CONFLICT(key_hash,window_start) DO UPDATE SET hits=LEAST(mulch_tracking_rate_limits.hits+1,100001)
      RETURNING hits`, [keyHash, seconds]);
    if (!result.rows[0] || result.rows[0].hits > limit) fail('tracking_rate_limited', 'Tracking request limit exceeded.', 429);
  }
  async createSession(value) {
    const keys = Object.keys(value);
    const inserted = (await this.db.query(`INSERT INTO mulch_tracking_sessions(${keys.join(',')})
      VALUES(${keys.map((_, i) => `$${i + 1}`).join(',')}) ON CONFLICT(store_id,request_id) DO NOTHING RETURNING *`, Object.values(value))).rows[0];
    const saved = inserted ?? (await this.db.query('SELECT * FROM mulch_tracking_sessions WHERE store_id=$1 AND request_id=$2 FOR UPDATE', [value.store_id, value.request_id])).rows[0];
    const fixed = ['token_hash','origin','publication_id','policy_version','analytics','google_analytics','meta_ads','ad_user_data','ad_personalization'];
    if (!saved || fixed.some(key => saved[key] !== value[key]) || saved.revoked_at) fail('tracking_consent_conflict', 'This consent request cannot be reused with changed choices or access.', 409);
    return saved;
  }
  async sessionByToken(storeId, hash, lock = true) {
    return (await this.db.query(`SELECT * FROM mulch_tracking_sessions WHERE store_id=$1 AND token_hash=$2${lock ? ' FOR UPDATE' : ''}`, [storeId, hash])).rows[0] ?? null;
  }
  async sessionById(id, lock = true) {
    return (await this.db.query(`SELECT * FROM mulch_tracking_sessions WHERE id=$1${lock ? ' FOR UPDATE' : ''}`, [id])).rows[0] ?? null;
  }
  async knownOrigin(storeId, origin) {
    return (await this.db.query('SELECT 1 FROM mulch_tracking_sessions WHERE store_id=$1 AND origin=$2 LIMIT 1', [storeId, origin])).rows.length === 1;
  }
  async revokeSession(id) {
    await this.db.query('UPDATE mulch_tracking_sessions SET revoked_at=COALESCE(revoked_at,clock_timestamp()),user_agent=NULL WHERE id=$1', [id]);
    await this.db.query(`UPDATE mulch_tracking_outbox SET state='cancelled',last_issue='consent_revoked',updated_at=clock_timestamp()
      WHERE session_id=$1 AND state IN ('pending','sending')`, [id]);
  }
  async bindCheckout(checkoutId, session) {
    await this.db.query(`INSERT INTO mulch_tracking_checkout_sessions(checkout_id,store_id,session_id)
      VALUES($1,$2,$3) ON CONFLICT(checkout_id) DO NOTHING`, [checkoutId, session.store_id, session.id]);
    const saved = (await this.db.query('SELECT * FROM mulch_tracking_checkout_sessions WHERE checkout_id=$1', [checkoutId])).rows[0];
    if (!saved || saved.store_id !== session.store_id || saved.session_id !== session.id) fail('tracking_checkout_conflict', 'This checkout is already attributed to its original consenting session.', 409);
  }
  async checkoutBinding(checkoutId) {
    return (await this.db.query('SELECT * FROM mulch_tracking_checkout_sessions WHERE checkout_id=$1', [checkoutId])).rows[0] ?? null;
  }
  async insertEvent(value) {
    const count = (await this.db.query('SELECT count(*)::int AS count FROM mulch_tracking_events WHERE session_id=$1', [value.session_id])).rows[0]?.count;
    if (count >= 1000) fail('tracking_event_limit', 'This tracking session reached its event limit.', 429);
    const keys = Object.keys(value);
    const row = (await this.db.query(`INSERT INTO mulch_tracking_events(${keys.join(',')})
      VALUES(${keys.map((key, i) => `$${i + 1}${key === 'items' ? '::jsonb' : ''}`).join(',')})
      ON CONFLICT DO NOTHING RETURNING *`, keys.map(key => key === 'items' ? JSON.stringify(value[key]) : value[key]))).rows[0];
    return row ?? null;
  }
  async destinationsSchemaReady() {
    try { return (await this.db.query("SELECT version FROM mulch_schema_migrations WHERE version=28 AND to_regclass('mulch_tracking_destinations') IS NOT NULL AND to_regclass('mulch_tracking_browser_receipts') IS NOT NULL AND to_regclass('mulch_tracking_outbox_destinations') IS NOT NULL")).rows.length === 1; }
    catch { return false; }
  }
  async destinationRows(storeId, ownerId) {
    if (!(await this.destinationsSchemaReady())) return [];
    return (await this.db.query(`SELECT d.* FROM mulch_tracking_destinations d JOIN mulch_app_stores s ON s.id=d.store_id AND s.owner_id=d.owner_id
      WHERE d.store_id=$1 AND ($2::uuid IS NULL OR d.owner_id=$2) AND d.disconnected_at IS NULL ORDER BY d.provider`, [storeId, ownerId ?? null])).rows;
  }
  async destination(storeId, id, lock = false) {
    return (await this.db.query(`SELECT d.* FROM mulch_tracking_destinations d JOIN mulch_app_stores s ON s.id=d.store_id AND s.owner_id=d.owner_id
      WHERE d.store_id=$1 AND d.id=$2${lock ? ' FOR UPDATE OF d' : ''}`, [storeId,id])).rows[0] ?? null;
  }
  async saveDestination(row) {
    await this.db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`tracking-destination:${row.store_id}:${row.provider}`]);
    const old = (await this.db.query('SELECT * FROM mulch_tracking_destinations WHERE store_id=$1 AND request_id=$2 FOR UPDATE', [row.store_id,row.request_id])).rows[0];
    if (old) {
      if (old.owner_id !== row.owner_id || old.config_hash !== row.config_hash || old.disconnected_at) fail('tracking_destination_conflict','This configuration request cannot be reused with changed settings or after disconnect.',409);
      return old;
    }
    if ((await this.db.query('SELECT count(*)::int AS n FROM mulch_tracking_destinations WHERE store_id=$1',[row.store_id])).rows[0]?.n >= 1000) fail('tracking_destination_limit','This store reached its configuration history limit.',429);
    await this.db.query(`UPDATE mulch_tracking_destinations SET enabled=false,disconnected_at=clock_timestamp()
      WHERE store_id=$1 AND provider=$2 AND disconnected_at IS NULL`, [row.store_id,row.provider]);
    // Replacing credentials never repoints existing pending events, even when the public ID is unchanged.
    await this.db.query(`UPDATE mulch_tracking_outbox SET state='cancelled',last_issue='destination_unavailable',updated_at=clock_timestamp()
      WHERE store_id=$1 AND provider=$2 AND state='pending'`, [row.store_id,row.provider]);
    return (await this.db.query(`INSERT INTO mulch_tracking_destinations(id,store_id,owner_id,request_id,provider,destination_id,mode,config,config_hash,credentials_ciphertext)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10) RETURNING *`, [row.id,row.store_id,row.owner_id,row.request_id,row.provider,row.destination_id,row.mode,JSON.stringify(row.config),row.config_hash,row.credentials_ciphertext])).rows[0];
  }
  async disconnectDestination(storeId, id) {
    const row = await this.destination(storeId,id,true); if (!row) fail('not_found','Destination not found.',404);
    await this.db.query(`UPDATE mulch_tracking_destinations SET enabled=false,disconnected_at=COALESCE(disconnected_at,clock_timestamp()) WHERE id=$1`,[id]);
    await this.db.query(`UPDATE mulch_tracking_outbox o SET state='cancelled',last_issue='destination_unavailable',updated_at=clock_timestamp()
      FROM mulch_tracking_outbox_destinations d WHERE d.job_id=o.id AND d.destination_id=$1 AND o.state='pending'`,[id]);
    return { disconnected: true, nativeVerified: false };
  }
  async verification(storeId,id,state) {
    if (!['local_valid','verified_read','payload_valid','rejected','unknown'].includes(state)) throw new TypeError('Invalid destination verification');
    await this.db.query(`UPDATE mulch_tracking_destinations SET validation_state=$3,checked_at=clock_timestamp()
      WHERE store_id=$1 AND id=$2 AND disconnected_at IS NULL`,[storeId,id,state]);
  }
  async targets(storeId) {
    return (await this.destinationRows(storeId)).filter(row => row.enabled && ['local_valid','verified_read','payload_valid'].includes(row.validation_state))
      .map(row => ({ id: row.id, provider: row.provider, destinationId: row.destination_id, mode: row.mode }));
  }
  async saveAdsConsent(session, googleAds, browserTags = false) {
    if (!(await this.destinationsSchemaReady())) { if (googleAds || browserTags) fail('tracking_unavailable','Google Ads consent requires migration 028.',503); return; }
    await this.db.query(`INSERT INTO mulch_tracking_session_ads(session_id,store_id,google_ads,browser_tags) VALUES($1,$2,$3,$4) ON CONFLICT(session_id) DO NOTHING`,[session.id,session.store_id,googleAds,browserTags]);
    const saved = (await this.db.query('SELECT google_ads,browser_tags FROM mulch_tracking_session_ads WHERE session_id=$1',[session.id])).rows[0];
    if (saved?.google_ads !== googleAds || saved?.browser_tags !== browserTags) fail('tracking_consent_conflict','This request has different Google Ads consent.',409);
    session.google_ads = googleAds; session.browser_tags = browserTags;
  }
  async adsConsent(session) {
    if (session && await this.destinationsSchemaReady()) {
      const purpose = (await this.db.query('SELECT google_ads,browser_tags FROM mulch_tracking_session_ads WHERE session_id=$1',[session.id])).rows[0];
      session.google_ads = purpose?.google_ads === true; session.browser_tags = purpose?.browser_tags === true;
    }
    return session;
  }
  async reserveBrowser(event, target) {
    return (await this.db.query(`INSERT INTO mulch_tracking_browser_receipts(event_id,store_id,session_id,provider,destination_id)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(event_id,provider) DO NOTHING RETURNING event_id`,[event.id,event.store_id,event.session_id,target.provider,target.id])).rows.length === 1;
  }
  async checkoutEvent(checkoutId, kind) {
    return (await this.db.query('SELECT * FROM mulch_tracking_events WHERE checkout_id=$1 AND kind=$2',[checkoutId,kind])).rows[0] ?? null;
  }
  async ensureFunnel(session, kind, checkoutId) {
    if (kind === 'session') return;
    const required = kind === 'payment_attempt' ? 'checkout' : 'session';
    const found = (await this.db.query(`SELECT 1 FROM mulch_tracking_events WHERE store_id=$1 AND session_id=$2 AND kind=$3
      AND ($3='session' OR checkout_id=$4::uuid) LIMIT 1`,[session.store_id,session.id,required,checkoutId ?? null])).rows.length;
    if (!found) fail('tracking_funnel_order','Record the consenting session and checkout before its payment attempt.',409);
  }
  async enqueue(event, target) {
    await this.db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`mulch-tracking-outbox:${event.store_id}`]);
    const count = (await this.db.query("SELECT count(*)::int AS count FROM mulch_tracking_outbox WHERE store_id=$1 AND state IN ('pending','sending')", [event.store_id])).rows[0]?.count;
    if (count >= 10000) return false; // Keep first-party evidence; never create an unbounded provider backlog.
    const jobId = randomUUID();
    const inserted = await this.db.query(`INSERT INTO mulch_tracking_outbox(id,event_id,store_id,session_id,provider,destination_id)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(event_id,provider) DO NOTHING RETURNING id`,
    [jobId, event.id, event.store_id, event.session_id, target.provider, target.destinationId]);
    if (inserted.rows.length && target.id) await this.db.query(`INSERT INTO mulch_tracking_outbox_destinations(job_id,store_id,destination_id) VALUES($1,$2,$3)`,[jobId,event.store_id,target.id]);
    return inserted.rows.length === 1;
  }
  async verifiedPayment(checkoutId) {
    // Read only the immutable original Mulch checkout and shared exact-money ledger.
    // Imported Shopify orders cannot enter this source or become a second purchase.
    return (await this.db.query(`SELECT c.id AS checkout_id,c.store_id,c.owner_id,c.account_id,c.summary,
      c.price_minor::text AS checkout_price_minor,c.tax_mode AS checkout_tax_mode,
      c.gross_minor::text AS checkout_gross_minor,c.tax_minor::text AS checkout_tax_minor,
      a.id AS attempt_id,a.payment_id,a.gross_minor::text,a.tax_minor::text,a.fee_minor::text,
      a.actual_fee_minor::text,a.refunded_minor::text,a.counted_at,a.status
      FROM mulch_shopper_checkouts c JOIN mulch_fee_attempts a ON a.store_id=c.store_id::text
        AND a.command_key='mulch-checkout-'||c.id::text AND a.order_reference='mulch-checkout:'||c.id::text
        AND a.request_hash=c.command_hash
      JOIN mulch_fee_stores s ON s.id=c.store_id::text AND s.merchant_id=c.owner_id::text
        AND s.account_id=c.account_id AND s.product_id=c.product_id
      WHERE c.id=$1 AND c.provider='whop' AND c.environment='production'
        AND c.parent_account_id=$2 AND c.account_id<>$2
        AND a.status='succeeded' AND a.counted_at IS NOT NULL AND a.refunded_minor=0
        AND a.actual_fee_minor=a.fee_minor AND a.gross_minor=c.gross_minor AND a.tax_minor=c.tax_minor`, [checkoutId, MERCHANT_WHOP_PARENT])).rows[0] ?? null;
  }
  async statistics(storeId, days) {
    const result = (await this.db.query(`SELECT count(*) FILTER(WHERE kind='session')::int AS sessions,
      count(*) FILTER(WHERE kind='cart')::int AS carts,count(*) FILTER(WHERE kind='checkout')::int AS checkouts,
      count(*) FILTER(WHERE kind='payment_attempt')::int AS payment_attempts,count(*) FILTER(WHERE kind='payment')::int AS paid,
      COALESCE(sum(gross_minor) FILTER(WHERE kind='payment'),0)::text AS revenue_minor,
      COALESCE(sum(fee_minor) FILTER(WHERE kind='payment'),0)::text AS fee_minor
      FROM mulch_tracking_events WHERE store_id=$1 AND occurred_at>=clock_timestamp()-($2::int*interval '1 day')`, [storeId, days])).rows[0];
    const series = (await this.db.query(`SELECT to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS date,
      count(*) FILTER(WHERE kind='session')::int AS sessions,count(*) FILTER(WHERE kind='payment')::int AS paid,
      COALESCE(sum(gross_minor) FILTER(WHERE kind='payment'),0)::text AS revenue_minor
      FROM mulch_tracking_events WHERE store_id=$1 AND occurred_at>=clock_timestamp()-($2::int*interval '1 day')
      GROUP BY 1 ORDER BY 1 LIMIT 90`, [storeId, days])).rows;
    return { ...result, series };
  }
  async deliveryStatistics(storeId) {
    return (await this.db.query(`SELECT provider,state,last_issue AS issue,count(*)::int AS count,
      max(attempts)::int AS maximum_attempts,max(updated_at) AS last_updated_at FROM mulch_tracking_outbox
      WHERE store_id=$1 AND created_at>=clock_timestamp()-interval '90 days'
      GROUP BY provider,state,last_issue ORDER BY provider,state,last_issue LIMIT 128`, [storeId])).rows;
  }
  async claim() {
    return this.transaction(async repository => {
      // A crash can lose a successful response. Both providers are terminal unknown, never replayed.
      await repository.db.query(`WITH expired AS (SELECT id FROM mulch_tracking_outbox
        WHERE state='sending' AND started_at<clock_timestamp()-interval '2 minutes'
        ORDER BY started_at LIMIT 10 FOR UPDATE SKIP LOCKED)
        UPDATE mulch_tracking_outbox o SET state='unknown',
        last_issue='provider_unknown',updated_at=clock_timestamp() FROM expired WHERE o.id=expired.id`);
      // No previously-attempted Google conversion or Meta retry outside its deduplication window.
      await repository.db.query(`WITH invalid AS (SELECT id FROM mulch_tracking_outbox WHERE state='pending'
        AND (last_issue='provider_unknown' OR (provider='google' AND attempts>0)
          OR (provider='meta' AND attempts>0 AND created_at<clock_timestamp()-interval '47 hours'))
        ORDER BY created_at LIMIT 10 FOR UPDATE SKIP LOCKED)
        UPDATE mulch_tracking_outbox o SET state='unknown',last_issue='provider_unknown',updated_at=clock_timestamp()
        FROM invalid WHERE o.id=invalid.id`);
      const job = (await repository.db.query(`SELECT * FROM mulch_tracking_outbox WHERE state='pending' AND attempts<5
        AND (last_issue IS NULL OR last_issue='provider_retry')
        AND (provider='meta' OR attempts=0)
        AND (attempts=0 OR created_at>=clock_timestamp()-interval '47 hours')
        AND next_attempt_at<=clock_timestamp() AND NOT EXISTS(SELECT 1 FROM mulch_tracking_outbox prior JOIN mulch_tracking_events pe ON pe.id=prior.event_id
          JOIN mulch_tracking_events ce ON ce.id=mulch_tracking_outbox.event_id
          WHERE prior.session_id=mulch_tracking_outbox.session_id AND prior.provider=mulch_tracking_outbox.provider AND prior.state IN ('pending','sending')
          AND CASE pe.kind WHEN 'session' THEN 0 WHEN 'cart' THEN 1 WHEN 'checkout' THEN 2 WHEN 'payment_attempt' THEN 3 ELSE 4 END
            < CASE ce.kind WHEN 'session' THEN 0 WHEN 'cart' THEN 1 WHEN 'checkout' THEN 2 WHEN 'payment_attempt' THEN 3 ELSE 4 END)
        ORDER BY next_attempt_at,created_at LIMIT 1 FOR UPDATE SKIP LOCKED`)).rows[0];
      if (!job) return null;
      return (await repository.db.query(`UPDATE mulch_tracking_outbox SET state='sending',attempts=attempts+1,
        started_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [job.id])).rows[0];
    });
  }
  async job(id) {
    if (!(await this.destinationsSchemaReady())) return (await this.db.query('SELECT * FROM mulch_tracking_outbox WHERE id=$1 FOR UPDATE',[id])).rows[0] ?? null;
    return (await this.db.query(`SELECT o.*,d.destination_id AS destination_record_id FROM mulch_tracking_outbox o
      LEFT JOIN mulch_tracking_outbox_destinations d ON d.job_id=o.id WHERE o.id=$1 FOR UPDATE OF o`,[id])).rows[0] ?? null;
  }
  async event(id) { return (await this.db.query('SELECT * FROM mulch_tracking_events WHERE id=$1', [id])).rows[0] ?? null; }
  async finishJob(id, state, issue = null, delaySeconds = 0) {
    const states = ['pending','received','rejected','unknown','cancelled','exhausted'];
    const issues = ['consent_revoked','publication_unavailable','destination_unavailable','expired','provider_rejected','provider_unknown','provider_retry','retry_exhausted'];
    if (!states.includes(state) || (issue !== null && !issues.includes(issue)) || !Number.isInteger(delaySeconds)
      || delaySeconds < 0 || delaySeconds > 3600 || (state === 'pending' && issue !== 'provider_retry')) throw new TypeError('Invalid tracking receipt');
    const result = await this.db.query(`UPDATE mulch_tracking_outbox SET state=$2,last_issue=$3,
      next_attempt_at=clock_timestamp()+($4::int*interval '1 second'),updated_at=clock_timestamp()
      WHERE id=$1 AND state='sending' AND ($2<>'pending' OR (provider='meta' AND attempts<5)) RETURNING id`, [id, state, issue, delaySeconds]);
    return result.rows.length === 1;
  }
}
