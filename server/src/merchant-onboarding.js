import { isComplimentaryStore } from './complimentary-access.js';
import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AppError, fail, uuid } from './security.js';
import { merchantWhopConfiguration, createMerchantWhop, merchantCreateBody, merchantTaxUpdateBody, merchantEvidence,
  validateMerchantRoot, validateMerchantAccount, merchantWhopLink, MERCHANT_WHOP_PARENT } from './merchant-whop.js';
import { OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL } from './owner-admin.js';
import { NATIVE_CHECKOUT_AUTHORITY_MS } from './checkout-authority-policy.js';

const FRESH_MS = 300000;
const hash = value => createHash('sha256').update(value).digest('hex');
const opaque = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
  && Buffer.from(value, 'base64url').toString('base64url') === value;
const messages = Object.freeze({
  unconfigured: 'Merchant Whop onboarding is unavailable. No customer payments are activated.',
  unconnected: 'Connect a separate Whop account for this paid-owned Shopify store.',
  provisioning: 'The permanent merchant request is retained. Connect resumes only that same request.',
  verification_pending: 'Complete Whop identity, business and bank onboarding, then explicitly refresh verification.',
  verified: 'Fresh identity and registered-country verification were observed. Customer payments remain disabled.',
  stale: 'Explicitly refresh Whop verification. Returning from Whop is not verification.',
  blocked: 'The permanent merchant mapping is blocked. It cannot be disconnected, replaced or reassigned here.'
});
const errors = Object.freeze({
  merchant_whop_unconfigured: [503, messages.unconfigured],
  merchant_whop_schema_unavailable: [503, 'Merchant onboarding schema is not ready. No provider action was performed.'],
  merchant_whop_busy: [409, 'Another onboarding action is in progress for this store. Retry the same action.'],
  merchant_whop_binding_changed: [409, messages.blocked],
  merchant_whop_binding_blocked: [409, messages.blocked],
  merchant_whop_native_required: [409, 'Fresh exact Shopify ownership is required for merchant onboarding.'],
  merchant_whop_deadline_expired: [409, 'The verified ownership deadline expired. The account mapping is retained.'],
  merchant_whop_not_connected: [409, 'Refresh and Manage payouts cannot create an account. Use Connect to resume the permanent request.'],
  merchant_whop_not_verified: [409, 'Fresh exact identity and registered-country verification are required for Manage payouts.'],
  merchant_whop_callback_invalid: [409, 'This onboarding return is invalid, already acknowledged or expired.'],
  merchant_whop_evidence_invalid: [409, 'Whop did not confirm the permanent merchant identity. No reassignment was attempted.'],
  merchant_whop_provider_conflict: [409, 'Whop rejected the permanent merchant mapping. No reassignment was attempted.'],
  merchant_whop_provider_rejected: [502, 'Whop rejected the merchant request. Check dedicated key permissions; the intent is retained.'],
  merchant_whop_provider_unavailable: [503, 'Merchant onboarding is unavailable. The permanent account mapping and request are retained.'],
  merchant_whop_link_invalid: [502, 'Whop did not return an unexpired production hosted portal.'],
  unauthenticated: [401, 'The initiating verified Mulch session is no longer active.'],
  subscription_required: [402, 'A current paid owner membership is required.'],
  not_found: [404, 'Store not found or its current paid ownership proof expired.'],
  invalid_input: [400, 'Use connect, refresh or payouts; an uppercase two-letter country declaration is allowed only on Connect.']
});
function safeError(error) {
  const code = Object.hasOwn(errors, error?.code) ? error.code : 'merchant_whop_provider_unavailable';
  const [status, message] = errors[code];
  return new AppError(code, message, code === 'merchant_whop_provider_rejected' && error?.status === 503 ? 503 : status);
}
function publicStatus(configured, ready, binding) {
  const evidence = binding?.evidence || {};
  const checked = binding?.last_checked_at ? new Date(binding.last_checked_at).getTime() : NaN;
  const fresh = ready && Number.isFinite(checked) && checked <= Date.now() && Date.now() - checked <= FRESH_MS;
  const blocked = binding?.state === 'blocked';
  const approved = fresh && !blocked && evidence.version === 1 && evidence.verifications_complete === true
    && evidence.verification_approved === true && evidence.identity_approved === true
    && evidence.registered_country_verified === true && evidence.account_active === true;
  const state = !ready ? 'unconfigured' : !binding ? 'unconnected' : blocked ? 'blocked'
    : !binding.account_id ? 'provisioning' : !fresh ? 'stale' : approved ? 'verified' : 'verification_pending';
  const required = new Set();
  if (fresh && !blocked) {
    for (const item of evidence.required_actions || []) required.add(item.action);
    if (!approved) required.add('verify_identity');
    if (evidence.tax_remitted_by_present && evidence.tax_remitted_by === 'none') required.add('configure_tax_remitter');
    if (!evidence.required_actions_present || !evidence.payment_controls_present || !evidence.merchant_of_record_present
      || evidence.card_capability === 'unknown') required.add('provider_evidence_unavailable');
  } else if (binding?.account_id && ready && !blocked) required.add('refresh_evidence');
  return { environment: 'production', configured, ready, accountCreated: Boolean(binding?.account_id), state,
    verificationApproved: Boolean(approved), ...(binding ? { registeredCountry: binding.country } : {}),
    ...(binding && fresh && !blocked && evidence.tax_remitted_by_present ? { taxRemittedBy: evidence.tax_remitted_by } : {}),
    checkedAt: Number.isFinite(checked) ? new Date(checked).toISOString() : null,
    requiredActions: [...required], readyForPayments: false, message: messages[state] };
}

/** Source adapter only. Parent owns HTTP auth, CSRF/origin checks and same-tab UI.
 * No implicit Connect, background refresh, checkout activation or money movement.
 */
export function createMerchantOnboarding({ pool, env = {}, models, shopify, entitlements, provider: suppliedProvider } = {}) {
  if (!pool?.query || !pool?.connect || !models?.storeRow) throw new TypeError('A PostgreSQL pool and paid-owned store models are required.');
  const config = merchantWhopConfiguration(env);
  const configured = config.configured;
  const provider = suppliedProvider || createMerchantWhop(config);
  function enabled() { if (!configured) fail('merchant_whop_unconfigured', messages.unconfigured, 503); }
  async function schemaReady(client = pool) {
    try {
      const tables = await client.query(`SELECT to_regclass('mulch_merchant_whop_accounts') AS accounts,
        to_regclass('mulch_merchant_whop_links') AS links,to_regclass('mulch_schema_migrations') AS migrations`);
      if (!tables.rows[0]?.accounts || !tables.rows[0]?.links || !tables.rows[0]?.migrations) return false;
      const marker = await client.query('SELECT 1 FROM mulch_schema_migrations WHERE version=5');
      if (marker.rows.length !== 1) return false;
      await client.query(`SELECT store_id,owner_id,parent_account_id,external_id,email,country,store_country,shop_domain,shop_id,app_origin,
        account_id,state,create_request,idempotency_key,create_started_at,issue_code,evidence,last_checked_at,created_at,updated_at
        FROM mulch_merchant_whop_accounts LIMIT 0`);
      await client.query('SELECT nonce_hash,store_id,owner_id,session_hash,use_case,created_at,expires_at,returned_at FROM mulch_merchant_whop_links LIMIT 0');
      const triggers = await client.query(`SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O' AND
        ((tgrelid='mulch_merchant_whop_accounts'::regclass AND tgname='mulch_merchant_whop_binding_immutable') OR
        (tgrelid='mulch_merchant_whop_links'::regclass AND tgname='mulch_merchant_whop_link_immutable'))`);
      return triggers.rows.length === 2;
    } catch { return false; }
  }
  async function requireReady() { enabled(); if (!await schemaReady()) fail('merchant_whop_schema_unavailable', errors.merchant_whop_schema_unavailable[1], 503); }
  function remaining(deadline) {
    if (!Number.isFinite(deadline) || deadline <= Date.now()) fail('merchant_whop_deadline_expired', errors.merchant_whop_deadline_expired[1], 409);
  }
  async function paid(row, client = pool, lock = false) {
    uuid(row?.id); uuid(row?.owner_id);
    const current = await models.storeRow(row.owner_id, row.id, client, lock);
    if (current?.id !== row.id || current.owner_id !== row.owner_id || current.shop_domain !== row.shop_domain
      || !/^[A-Z]{2}$/.test(current.country || '')) fail('merchant_whop_binding_changed', messages.blocked, 409);
    return current;
  }
  async function owned(session, row, client = pool, lock = false, access = true) {
    if (!session?.user?.id || session.user.id !== row?.owner_id || !opaque(session.csrfToken))
      fail('unauthenticated', errors.unauthenticated[1], 401);
    uuid(session.user.id);
    const result = await client.query(`SELECT u.id,u.email,s.expires_at FROM mulch_auth_sessions s JOIN mulch_users u ON u.id=s.user_id
      WHERE s.user_id=$1 AND s.csrf_token=$2 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
        AND u.auth_provider='email' AND u.email_verified_at IS NOT NULL${lock ? ' FOR SHARE OF s,u' : ''}`,
    [session.user.id, session.csrfToken]);
    const user = result.rows[0];
    if (result.rows.length !== 1 || new Date(user?.expires_at).getTime() <= Date.now()) fail('unauthenticated', errors.unauthenticated[1], 401);
    if (access && (!entitlements?.access || (await entitlements.access({ id: user.id, email: user.email }))?.hasAccess !== true))
      fail('subscription_required', errors.subscription_required[1], 402);
    return { current: await paid(row, client, lock), email: user.email, sessionHash: hash(session.csrfToken),
      sessionExpiresAt: new Date(user.expires_at).getTime() };
  }
  function assertBinding(binding, current, native) {
    if (!binding || binding.store_id !== current.id || binding.owner_id !== current.owner_id
      || binding.parent_account_id !== MERCHANT_WHOP_PARENT || binding.external_id !== `mulch-store:${current.id}`
      || binding.store_country !== current.country || binding.shop_domain !== current.shop_domain || binding.app_origin !== config.origin
      || !/^gid:\/\/shopify\/Shop\/[0-9]+$/.test(binding.shop_id || '')
      || (native && (binding.shop_id !== native.shopId || binding.shop_domain !== native.shop))
      || binding.idempotency_key !== `mulch-merchant-whop-v1:${current.id}`
      || !isDeepStrictEqual(binding.create_request, merchantCreateBody(binding))) fail('merchant_whop_binding_changed', messages.blocked, 409);
    return binding;
  }
  async function get(current, client = pool) {
    // Look up by store alone so a changed owner cannot disguise an existing binding.
    return (await client.query('SELECT * FROM mulch_merchant_whop_accounts WHERE store_id=$1', [current.id])).rows[0] || null;
  }
  async function transaction(client, work) {
    await client.query('BEGIN');
    try {
      await client.query("SET LOCAL lock_timeout='3s'");
      await client.query("SET LOCAL statement_timeout='5s'");
      const result = await work(); await client.query('COMMIT'); return result;
    } catch (error) { try { await client.query('ROLLBACK'); } catch { /* Preserve sanitized result. */ } throw error; }
  }
  async function locked(row, work) {
    uuid(row?.id); const client = await pool.connect(); let acquired = false, discard = false;
    try {
      acquired = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [`mulch-merchant-whop:${row.id}`])).rows[0]?.acquired === true;
      if (!acquired) fail('merchant_whop_busy', errors.merchant_whop_busy[1], 409);
      return await work(client);
    } finally {
      if (acquired) { try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [`mulch-merchant-whop:${row.id}`]); } catch { discard = true; } }
      client.release(discard);
    }
  }
  async function check(client, session, row, deadline, saved, native) {
    await owned(session, row, client);
    return transaction(client, async () => {
      const context = await owned(session, row, client, true, false); remaining(deadline);
      if (saved) assertBinding(saved, context.current, native);
      return context;
    });
  }
  async function invalidate(client, saved, error) {
    if (!saved) return;
    const issue = ({ merchant_whop_provider_conflict: 'provider_conflict', merchant_whop_evidence_invalid: 'evidence_invalid',
      merchant_whop_binding_changed: 'binding_changed', merchant_whop_link_invalid: 'link_invalid',
      merchant_whop_provider_rejected: 'provider_rejected', unauthenticated: 'access_changed', not_found: 'access_changed',
      subscription_required: 'access_changed' })[error.code] || 'provider_unavailable';
    try {
      await client.query(`UPDATE mulch_merchant_whop_accounts SET evidence='{}'::jsonb,last_checked_at=NULL,issue_code=$2,
        state=CASE WHEN state='blocked' OR $2 IN ('provider_conflict','evidence_invalid','binding_changed') THEN 'blocked'
          WHEN account_id IS NULL THEN 'provisioning' ELSE 'bound' END,updated_at=clock_timestamp() WHERE store_id=$1`, [saved.store_id, issue]);
    } catch { /* Never leak database errors or remove a permanent mapping. */ }
  }
  async function status(row) {
    try {
      // No entitlement provider/cache, Shopify or Whop I/O, even on cache misses.
      const current = await paid(row);
      if (!configured) return publicStatus(false, false, null);
      if (!await schemaReady()) return publicStatus(true, false, null);
      const saved = await get(current);
      if (saved) {
        try { assertBinding(saved, current); }
        catch { return publicStatus(true, true, { ...saved, state: 'blocked' }); }
      }
      return publicStatus(true, true, saved);
    } catch (error) { throw safeError(error); }
  }
  // Internal fee bridge only. Requires the caller's current native Shopify scope;
  // does not create, refresh, return raw provider evidence or activate payments.
  async function paymentBinding(session, row, native) {
    try {
      await requireReady();
      const { current, sessionExpiresAt } = await owned(session, row);
      if (native?.shop !== current.shop_domain || !/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(native?.shopId || '')
        || !Number.isFinite(native.deadline) || native.deadline <= Date.now()) {
        fail('merchant_whop_native_required', errors.merchant_whop_native_required[1], 409);
      }
      const saved = await get(current);
      assertBinding(saved, current, native);
      const state = publicStatus(true, true, saved);
      const evidence = saved.evidence || {};
      if (current.consent !== true || !state.verificationApproved || evidence.card_capability !== 'active'
        || evidence.required_actions_present !== true || !Array.isArray(evidence.required_actions)
        || evidence.required_actions.some(action => action?.blocks_card !== false)
        || evidence.payment_controls_present !== true || evidence.card_restricted !== false
        || evidence.merchant_of_record_present !== true || evidence.merchant_of_record_pending !== false
        || !['account', 'whop'].includes(evidence.merchant_of_record)) {
        fail('merchant_whop_not_verified', errors.merchant_whop_not_verified[1], 409);
      }
      const expiresAt = Math.min(native.deadline, new Date(saved.last_checked_at).getTime() + FRESH_MS,
        ...(isComplimentaryStore(current) ? [] : [new Date(current.verification_expires_at).getTime(), new Date(current.paid_until).getTime()]), sessionExpiresAt);
      remaining(expiresAt);
      return Object.freeze({ storeId: current.id, ownerId: current.owner_id, shopDomain: saved.shop_domain,
        shopId: saved.shop_id, parentAccountId: saved.parent_account_id, accountId: saved.account_id,
        email: saved.email, registeredCountry: saved.country, expiresAt });
    } catch (error) { throw safeError(error); }
  }
  /** Separate private shopper bridge. The authorization closure belongs to the
   * server's durable store authority, not a browser user/session. Fresh bounded
   * GET evidence avoids requiring the owner to explicitly refresh every five
   * minutes. No account/link creation, KYC/bank submission, evidence mutation,
   * payment activation or money movement is performed by this path.
   */
  async function checkoutPaymentBinding(row, native, authorize) {
    try {
      await requireReady();
      if (typeof authorize !== 'function') throw new TypeError('Trusted server checkout authorization is required.');
      let deadline = Math.min(native?.deadline, Date.now() + NATIVE_CHECKOUT_AUTHORITY_MS), saved;
      const immutable = ['store_id', 'owner_id', 'parent_account_id', 'external_id', 'email', 'country', 'store_country',
        'shop_domain', 'shop_id', 'app_origin', 'account_id', 'idempotency_key', 'create_request'];
      const checkCheckout = async () => {
        remaining(deadline);
        const trusted = await authorize();
        if (trusted?.user?.id !== row.owner_id || trusted.row?.id !== row.id || trusted.row?.owner_id !== row.owner_id
          || trusted.row?.shop_domain !== row.shop_domain || typeof trusted.user.email !== 'string') {
          fail('merchant_whop_binding_changed', messages.blocked, 409);
        }
        deadline = Math.min(deadline, trusted.deadline); remaining(deadline);
        const current = await paid(row);
        if (current.consent !== true) fail('merchant_whop_not_verified', errors.merchant_whop_not_verified[1], 409);
        if (native?.shop !== current.shop_domain || !/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(native?.shopId || '')
          || !Number.isFinite(native.deadline) || native.deadline <= Date.now()) {
          fail('merchant_whop_native_required', errors.merchant_whop_native_required[1], 409);
        }
        const administrator = current.owner_admin_access === true && trusted.user.id === OWNER_ADMIN_USER_ID
          && trusted.user.email === OWNER_ADMIN_EMAIL;
        if (!administrator && !isComplimentaryStore(current, trusted.user)) deadline = Math.min(deadline, new Date(current.verification_expires_at).getTime(), new Date(current.paid_until).getTime());
        remaining(deadline);
        const latest = await get(current);
        if (!latest?.account_id) fail('merchant_whop_not_connected', errors.merchant_whop_not_connected[1], 409);
        assertBinding(latest, current, native);
        if (latest.state === 'blocked') fail('merchant_whop_binding_blocked', messages.blocked, 409);
        if (latest.state !== 'bound' || !/^biz_[A-Za-z0-9]{1,100}$/.test(latest.account_id)
          || latest.account_id === MERCHANT_WHOP_PARENT) fail('merchant_whop_not_verified', errors.merchant_whop_not_verified[1], 409);
        if (saved && immutable.some(key => !isDeepStrictEqual(latest[key], saved[key]))) {
          fail('merchant_whop_binding_changed', messages.blocked, 409);
        }
        saved ||= latest;
        remaining(deadline);
        return current;
      };
      await checkCheckout();
      // Always validate checkout with fresh provider evidence. Existing dashboard
      // status/paymentBinding retain their explicit cached-evidence semantics.
      // These are independent read-only requests on the already pinned binding.
      // Start together to retain the same bounded deadline without spending it
      // on serial provider latency. No result authorizes work until all current
      // ownership, root, account and verification checks below have passed.
      const [root, account, profiles] = await Promise.all([
        provider.root(deadline), provider.account(saved, deadline), provider.verifications(saved, deadline),
      ]);
      validateMerchantRoot(root);
      await checkCheckout();
      validateMerchantAccount(account, saved);
      await checkCheckout();
      const evidence = merchantEvidence(account, profiles, saved);
      const current = await checkCheckout();
      const checkedAt = Date.now();
      const state = publicStatus(true, true, { ...saved, evidence, last_checked_at: new Date(checkedAt) });
      if (!state.verificationApproved || evidence.card_capability !== 'active'
        || evidence.required_actions_present !== true || !Array.isArray(evidence.required_actions)
        || evidence.required_actions.some(action => action?.blocks_card !== false)
        || evidence.payment_controls_present !== true || evidence.card_restricted !== false
        || evidence.merchant_of_record_present !== true || evidence.merchant_of_record_pending !== false
        || !['account', 'whop'].includes(evidence.merchant_of_record)) {
        fail('merchant_whop_not_verified', errors.merchant_whop_not_verified[1], 409);
      }
      const expiresAt = Math.min(deadline, checkedAt + FRESH_MS); remaining(expiresAt);
      return Object.freeze({ storeId: current.id, ownerId: current.owner_id, shopDomain: saved.shop_domain,
        shopId: saved.shop_id, parentAccountId: saved.parent_account_id, accountId: saved.account_id,
        email: saved.email, registeredCountry: saved.country,
        ...(evidence.tax_remitted_by_present ? { taxRemittedBy: evidence.tax_remitted_by } : {}), expiresAt });
    } catch (error) {
      if (error instanceof AppError && ['shopper_binding_changed', 'shopper_owner_unverified', 'consent_required', 'shopper_authority_expired'].includes(error.code)) throw error;
      throw safeError(error);
    }
  }
  async function connection(session, row, action, selectedCountry) {
    try {
      await requireReady();
      if (!['connect', 'refresh', 'payouts'].includes(action) || (selectedCountry !== undefined
        && (action !== 'connect' || typeof selectedCountry !== 'string' || !/^[A-Z]{2}$/.test(selectedCountry))))
        fail('invalid_input', errors.invalid_input[1]);
      return await locked(row, async client => {
        let saved;
        try {
          const initial = await owned(session, row, client);
          saved = await get(initial.current, client);
          if (saved) assertBinding(saved, initial.current);
          if (saved?.state === 'blocked') fail('merchant_whop_binding_blocked', messages.blocked, 409);
          if (saved && selectedCountry !== undefined && selectedCountry !== saved.country) fail('invalid_input', errors.invalid_input[1]);
          if (action !== 'connect' && !saved?.account_id) fail('merchant_whop_not_connected', errors.merchant_whop_not_connected[1], 409);
          if (typeof shopify?.withVerifiedOwnership !== 'function') fail('merchant_whop_native_required', errors.merchant_whop_native_required[1], 409);
          return await shopify.withVerifiedOwnership(session, initial.current, async native => {
            if (native?.shop !== initial.current.shop_domain || !/^gid:\/\/shopify\/Shop\/[0-9]+$/.test(native?.shopId || '')
              || !Number.isFinite(native.deadline) || native.deadline <= Date.now()) fail('merchant_whop_native_required', errors.merchant_whop_native_required[1], 409);
            const deadline = Math.min(native.deadline, Date.now() + 24000);
            if (saved) assertBinding(saved, initial.current, native);
            await check(client, session, row, deadline, saved, native);
            if (!saved) {
              saved = await transaction(client, async () => {
                const latest = await owned(session, row, client, true, false); remaining(deadline);
                const intent = { store_id: latest.current.id, owner_id: latest.current.owner_id, parent_account_id: MERCHANT_WHOP_PARENT,
                  external_id: `mulch-store:${latest.current.id}`, email: latest.email, country: selectedCountry || latest.current.country,
                  store_country: latest.current.country, shop_domain: native.shop, shop_id: native.shopId, app_origin: config.origin };
                await client.query(`INSERT INTO mulch_merchant_whop_accounts(store_id,owner_id,parent_account_id,external_id,email,country,store_country,shop_domain,shop_id,app_origin,create_request,idempotency_key)
                  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12)`,
                [intent.store_id,intent.owner_id,intent.parent_account_id,intent.external_id,intent.email,intent.country,intent.store_country,
                  intent.shop_domain,intent.shop_id,intent.app_origin,JSON.stringify(merchantCreateBody(intent)),`mulch-merchant-whop-v1:${intent.store_id}`]);
                const result = await get(latest.current, client); remaining(deadline); return result;
              });
            }
            await check(client, session, row, deadline, saved, native);
            validateMerchantRoot(await provider.root(deadline));
            await check(client, session, row, deadline, saved, native);
            if (!saved.account_id) {
              const created = await provider.create(saved, deadline);
              const id = validateMerchantAccount(created, saved, { creation: true });
              // Retain a validated native mapping even if paid proof/session expires
              // during creation. It is NOT evidence or a public success until rechecked.
              try {
                saved = (await client.query(`UPDATE mulch_merchant_whop_accounts SET account_id=$2,state='bound',updated_at=clock_timestamp()
                  WHERE store_id=$1 AND state<>'blocked' AND (account_id IS NULL OR account_id=$2) RETURNING *`, [saved.store_id, id])).rows[0] || saved;
              } catch (error) {
                if (error?.code === '23505') fail('merchant_whop_provider_conflict', errors.merchant_whop_provider_conflict[1], 409);
                throw error;
              }
              if (saved.account_id !== id) fail('merchant_whop_binding_changed', messages.blocked, 409);
              await check(client, session, row, deadline, saved, native);
              // Whop initializes newly created connected subaccounts with tax_remitted_by='none'.
              // Configure Whop-remitted tax immediately after binding so US quotes calculate tax.
              if (typeof provider.updateTax === 'function') {
                await provider.updateTax(saved, { tax_remitted_by: 'whop' }, deadline);
                await check(client, session, row, deadline, saved, native);
              }
            }
            await check(client, session, row, deadline, saved, native);
            const account = await provider.account(saved, deadline);
            validateMerchantAccount(account, saved);
            await check(client, session, row, deadline, saved, native);
            const profiles = await provider.verifications(saved, deadline);
            const evidence = merchantEvidence(account, profiles, saved);
            await check(client, session, row, deadline, saved, native);
            saved = await transaction(client, async () => {
              const latest = await owned(session, row, client, true, false);
              assertBinding(saved, latest.current, native); remaining(deadline);
              const result = (await client.query(`UPDATE mulch_merchant_whop_accounts SET evidence=$2::jsonb,last_checked_at=clock_timestamp(),
                issue_code=NULL,updated_at=clock_timestamp() WHERE store_id=$1 AND state='bound' RETURNING *`, [saved.store_id, JSON.stringify(evidence)])).rows[0];
              await owned(session, row, client, true, false);
              remaining(deadline); return result;
            });
            if (action === 'refresh') return publicStatus(true, true, saved);
            if (action === 'payouts' && !publicStatus(true, true, saved).verificationApproved) fail('merchant_whop_not_verified', errors.merchant_whop_not_verified[1], 409);
            const nonce = randomBytes(32).toString('base64url');
            const useCase = action === 'payouts' ? 'payouts_portal' : 'account_onboarding';
            const latest = await check(client, session, row, deadline, saved, native);
            await transaction(client, async () => {
              const bound = await owned(session, row, client, true, false);
              assertBinding(saved, bound.current, native); remaining(deadline);
              await client.query(`WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS at)
                INSERT INTO mulch_merchant_whop_links(nonce_hash,store_id,owner_id,session_hash,use_case,created_at,expires_at)
                SELECT $1,$2,$3,$4,$5,at,at+interval '15 minutes' FROM stamp`, [hash(nonce), saved.store_id, saved.owner_id, latest.sessionHash, useCase]);
              await owned(session, row, client, true, false);
              remaining(deadline);
            });
            await check(client, session, row, deadline, saved, native);
            const returned = await provider.link(saved, nonce, useCase, deadline);
            const link = merchantWhopLink({ url: returned?.url, expires_at: returned?.expiresAt ?? returned?.expires_at });
            await check(client, session, row, deadline, saved, native);
            await transaction(client, async () => {
              const latest = await owned(session, row, client, true, false);
              assertBinding(saved, latest.current, native); remaining(deadline);
              const result = await client.query(`UPDATE mulch_merchant_whop_links SET expires_at=LEAST(expires_at,$2::timestamptz)
                WHERE nonce_hash=$1 AND returned_at IS NULL AND expires_at>clock_timestamp() RETURNING expires_at`, [hash(nonce), link.expiresAt]);
              if (!result.rows[0] || new Date(result.rows[0].expires_at).getTime() <= Date.now()) fail('merchant_whop_callback_invalid', errors.merchant_whop_callback_invalid[1], 409);
              await owned(session, row, client, true, false);
              remaining(deadline); merchantWhopLink({ url: link.url, expires_at: link.expiresAt });
            });
            return { ...publicStatus(true, true, saved), ...link };
          });
        } catch (error) { const safe = safeError(error); await invalidate(client, saved, safe); throw safe; }
      });
    } catch (error) { throw safeError(error); }
  }
  async function configureTax(session, row, input) {
    try {
      await requireReady();
      if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype) {
        fail('invalid_input', 'Provide a valid Whop tax remittance mode.');
      }
      const allowed = new Set(['taxRemittedBy', 'taxType', 'taxCollectionEnabledStates', 'businessAddress']);
      for (const key of Object.keys(input)) if (!allowed.has(key)) fail('invalid_input', 'Provide only allowed Whop tax settings.');
      const taxBody = merchantTaxUpdateBody({
        tax_remitted_by: input.taxRemittedBy,
        ...(input.taxType !== undefined ? { tax_type: input.taxType } : {}),
        ...(input.taxCollectionEnabledStates !== undefined ? { tax_collection_enabled_states: input.taxCollectionEnabledStates } : {}),
        ...(input.businessAddress !== undefined ? { business_address: input.businessAddress } : {}),
      });
      if (typeof provider.updateTax !== 'function') fail('merchant_whop_unconfigured', messages.unconfigured, 503);
      return await locked(row, async client => {
        let saved;
        try {
          const initial = await owned(session, row, client);
          saved = await get(initial.current, client);
          if (saved) assertBinding(saved, initial.current);
          if (saved?.state === 'blocked') fail('merchant_whop_binding_blocked', messages.blocked, 409);
          if (!saved?.account_id) fail('merchant_whop_not_connected', errors.merchant_whop_not_connected[1], 409);
          if (typeof shopify?.withVerifiedOwnership !== 'function') fail('merchant_whop_native_required', errors.merchant_whop_native_required[1], 409);
          return await shopify.withVerifiedOwnership(session, initial.current, async native => {
            if (native?.shop !== initial.current.shop_domain || !/^gid:\/\/shopify\/Shop\/[0-9]+$/.test(native?.shopId || '')
              || !Number.isFinite(native.deadline) || native.deadline <= Date.now()) fail('merchant_whop_native_required', errors.merchant_whop_native_required[1], 409);
            const deadline = Math.min(native.deadline, Date.now() + 24000);
            assertBinding(saved, initial.current, native);
            await check(client, session, row, deadline, saved, native);
            validateMerchantRoot(await provider.root(deadline));
            await check(client, session, row, deadline, saved, native);
            await provider.updateTax(saved, taxBody, deadline);
            await check(client, session, row, deadline, saved, native);
            const account = await provider.account(saved, deadline);
            validateMerchantAccount(account, saved);
            await check(client, session, row, deadline, saved, native);
            const profiles = await provider.verifications(saved, deadline);
            const evidence = merchantEvidence(account, profiles, saved);
            await check(client, session, row, deadline, saved, native);
            saved = await transaction(client, async () => {
              const latest = await owned(session, row, client, true, false);
              assertBinding(saved, latest.current, native); remaining(deadline);
              const result = (await client.query(`UPDATE mulch_merchant_whop_accounts SET evidence=$2::jsonb,last_checked_at=clock_timestamp(),
                issue_code=NULL,updated_at=clock_timestamp() WHERE store_id=$1 AND state='bound' RETURNING *`, [saved.store_id, JSON.stringify(evidence)])).rows[0];
              await owned(session, row, client, true, false);
              remaining(deadline); return result;
            });
            return publicStatus(true, true, saved);
          });
        } catch (error) { const safe = safeError(error); await invalidate(client, saved, safe); throw safe; }
      });
    } catch (error) { throw safeError(error); }
  }
  async function callback(session, row, input) {
    try {
      await requireReady();
      if (!input || Object.getPrototypeOf(input) !== Object.prototype || Object.keys(input).some(key => key !== 'state') || !opaque(input.state))
        fail('merchant_whop_callback_invalid', errors.merchant_whop_callback_invalid[1], 409);
      return await locked(row, async client => {
        await owned(session, row, client);
        return transaction(client, async () => {
          const latest = await owned(session, row, client, true, false);
          const saved = await get(latest.current, client); assertBinding(saved, latest.current);
          const result = await client.query(`UPDATE mulch_merchant_whop_links SET returned_at=clock_timestamp()
            WHERE nonce_hash=$1 AND store_id=$2 AND owner_id=$3 AND session_hash=$4
              AND use_case IN ('account_onboarding','payouts_portal') AND returned_at IS NULL AND expires_at>clock_timestamp() RETURNING nonce_hash`,
          [hash(input.state), row.id, row.owner_id, latest.sessionHash]);
          if (result.rows.length !== 1) fail('merchant_whop_callback_invalid', errors.merchant_whop_callback_invalid[1], 409);
          await owned(session, row, client, true, false);
          // A one-time return acknowledgement is navigation only; no provider I/O or KYC mutation.
          return { acknowledged: true, redirectUrl: `${config.origin}/dashboard/settings/payments` };
        });
      });
    } catch (error) { throw safeError(error); }
  }
  return Object.freeze({ configured, status, connection, configureTax, callback, paymentBinding, checkoutPaymentBinding });
}
