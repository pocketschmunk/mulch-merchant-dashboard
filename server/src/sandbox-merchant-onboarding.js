import { createHash, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AppError, fail, uuid, object } from './security.js';
import { SANDBOX_ORIGIN } from './sandbox-whop.js';
import { sandboxMerchantConfiguration, createSandboxMerchantWhop, merchantCreateBody, merchantEvidence,
  validateMerchantRoot, validateMerchantAccount, sandboxMerchantLink, SANDBOX_MERCHANT_ROOT,
  SANDBOX_MERCHANT_OWNER, SANDBOX_MERCHANT_SHOP, SANDBOX_MERCHANT_SHOP_ID } from './sandbox-merchant-whop.js';

const FRESH_MS = 300000;
const hash = value => createHash('sha256').update(value).digest('hex');
const messages = Object.freeze({ unconnected: 'Connect a merchant-owned Whop sandbox account. Live payments remain disabled.',
  provisioning: 'The immutable sandbox merchant request is retained. Retry Connect to resume the same request.',
  verification_pending: 'Sandbox merchant evidence is incomplete or verification is pending. No KYC approval or payment activation is implied.',
  verified: 'Sandbox identity verification was observed. Live payments and sandbox payouts remain disabled.',
  blocked: 'Sandbox merchant evidence is blocked. The account mapping will not be replaced or reassigned.',
  stale: 'Sandbox merchant evidence expired. Explicitly refresh it before a fake payment test.',
  unconfigured: 'The isolated sandbox merchant onboarding is not configured.' });
function publicStatus(configured, binding) {
  const evidence = binding?.evidence || {};
  const checked = binding?.last_checked_at ? new Date(binding.last_checked_at).getTime() : NaN;
  const fresh = configured && Number.isFinite(checked) && checked <= Date.now() && Date.now() - checked <= FRESH_MS;
  const blocked = binding?.state === 'blocked';
  const approved = fresh && !blocked && evidence.version === 1 && evidence.verification_approved === true;
  const state = !binding ? 'unconnected' : blocked ? 'blocked' : !binding.account_id ? 'provisioning'
    : !fresh ? 'stale' : approved ? 'verified' : 'verification_pending';
  const required = [];
  if (fresh) {
    for (const action of evidence.required_actions || []) {
      if (['required','pending','unknown'].includes(action.status) && !required.includes(action.action)) required.push(action.action);
    }
    if (!approved && !required.includes('verify_identity')) required.push('verification_evidence_unavailable');
    if (!evidence.required_actions_present) required.push('provider_evidence_unavailable');
  } else if (binding?.account_id && !blocked) required.push('refresh_evidence');
  return { environment: 'sandbox', configured, accountCreated: Boolean(binding?.account_id), state,
    verificationApproved: approved, cardPaymentsStatus: fresh && !blocked
      ? (evidence.card_test_eligible === true ? 'active' : evidence.card_capability === 'inactive' ? 'inactive'
        : evidence.card_capability === 'unavailable' ? 'unavailable' : 'pending') : 'unavailable',
    accountCountryMatches: fresh && !blocked && evidence.account_country_matches === true,
    checkedAt: Number.isFinite(checked) ? new Date(checked).toISOString() : null,
    requiredActions: required, payoutStatus: 'unavailable_in_sandbox', readyForPayments: false,
    message: !configured ? messages.unconfigured : fresh && evidence.card_test_eligible && !approved
      ? 'Card acceptance was observed for a fake sandbox test; KYC is not verified. Live payments and payouts remain disabled.' : messages[state] };
}
export function requireSandboxMerchantCardEvidence(saved, current) {
  const view = publicStatus(true,saved);
  if (!saved || saved.state !== 'bound' || saved.evidence?.version !== 1 || view.cardPaymentsStatus !== 'active' || !view.accountCountryMatches
    || saved.evidence?.native_shop_id !== SANDBOX_MERCHANT_SHOP_ID || saved.evidence?.native_shop_domain !== current.shop_domain)
    fail('sandbox_merchant_test_not_ready','Fresh correctly mapped active sandbox card evidence is required. This service does not activate payments.',409);
  return view;
}
function safeFailure(error) {
  // Never forward injected provider errors/strings or arbitrary AppError messages.
  const codes = {
    sandbox_merchant_provider_conflict: ['provider_conflict',409,'Whop rejected the immutable sandbox merchant mapping. No reassignment was attempted.'],
    sandbox_merchant_evidence_invalid: ['evidence_invalid',409,'Whop did not confirm the exact sandbox merchant mapping and complete evidence.'],
    sandbox_merchant_link_invalid: ['link_invalid',502,'Whop did not return an unexpired sandbox onboarding link.'],
    sandbox_merchant_provider_rejected: ['provider_rejected',502,'Whop rejected the sandbox request. Check sandbox permissions; the intent is retained.'],
  };
  const value = codes[error?.code] || ['provider_unavailable',503,'Sandbox merchant onboarding is unavailable. The immutable intent is retained; no live fallback was used.'];
  const status = error?.code === 'sandbox_merchant_provider_rejected' && error.status === 503 ? 503 : value[1];
  return { issue: value[0], error: new AppError(Object.hasOwn(codes,error?.code) ? error.code : 'sandbox_merchant_provider_unavailable',value[2],status) };
}

/** Parent owns HTTP authentication/CSRF and app wiring. No scheduled work or payment activation. */
export function createSandboxMerchantOnboarding({ pool, env = {}, models, shopify, entitlements, provider: suppliedProvider } = {}) {
  const config = sandboxMerchantConfiguration(env);
  const configured = config.configured === true;
  const provider = suppliedProvider || createSandboxMerchantWhop(config);
  function ready() { if (!configured) fail('sandbox_merchant_unconfigured',messages.unconfigured,503); }
  function remaining(deadline) {
    if (!Number.isFinite(deadline) || Date.now() >= deadline) fail('sandbox_merchant_deadline_expired','The native sandbox verification deadline expired.',409);
  }
  async function owned(row, client = pool, lock = false, checkAccess = true) {
    ready(); uuid(row?.id); uuid(row?.owner_id);
    const user = (await client.query('SELECT id,email,name,email_verified_at FROM mulch_users WHERE id=$1',[row.owner_id])).rows[0];
    if (user?.email !== SANDBOX_MERCHANT_OWNER || !user.email_verified_at) fail('sandbox_merchant_owner_restricted','Only the exact verified sandbox owner is allowed.',403);
    if (checkAccess && (await entitlements.access(user))?.hasAccess !== true) fail('subscription_required','A current paid owner membership is required.',402);
    const current = await models.storeRow(user.id,row.id,client,lock);
    if (current.id !== row.id || current.owner_id !== row.owner_id || current.shop_domain !== SANDBOX_MERCHANT_SHOP
      || row.shop_domain !== SANDBOX_MERCHANT_SHOP || !/^[A-Z]{2}$/.test(current.country || ''))
      fail('sandbox_merchant_store_restricted','Only the current paid-owned exact sandbox shop is allowed.',403);
    return current;
  }
  function assertBinding(binding, current) {
    if (!binding || binding.owner_id !== current.owner_id || binding.store_id !== current.id
      || binding.email !== SANDBOX_MERCHANT_OWNER || binding.parent_account_id !== SANDBOX_MERCHANT_ROOT
      || binding.external_id !== `mulch-store:${current.id}` || binding.country !== current.country.toLowerCase()
      || binding.shop_domain !== current.shop_domain || binding.shop_id !== SANDBOX_MERCHANT_SHOP_ID
      || binding.idempotency_key !== `mulch-sandbox-merchant-v1:${current.id}`
      || !isDeepStrictEqual(binding.create_request,merchantCreateBody(binding)))
      fail('sandbox_merchant_binding_changed','The permanent sandbox merchant binding no longer matches this paid-owned store. It cannot be reassigned.',409);
    return binding;
  }
  async function get(current, client = pool) {
    const binding = (await client.query('SELECT * FROM mulch_sandbox_merchant_accounts WHERE store_id=$1 AND owner_id=$2',[current.id,current.owner_id])).rows[0];
    return binding ? assertBinding(binding,current) : null;
  }
  async function transaction(client, work) {
    await client.query('BEGIN');
    try {
      await client.query("SET LOCAL lock_timeout='3s'");
      const result = await work(); await client.query('COMMIT'); return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
  }
  async function locked(row, work) {
    ready(); uuid(row?.id); const client = await pool.connect(); let acquired = false, discard = false;
    try {
      acquired = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired',[`mulch-sandbox-merchant:${row.id}`])).rows[0]?.acquired === true;
      if (!acquired) fail('sandbox_merchant_busy','This sandbox merchant is already being processed. Retry the same store request.',409);
      return await work(client);
    } finally {
      if (acquired) { try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[`mulch-sandbox-merchant:${row.id}`]); } catch { discard = true; } }
      client.release(discard);
    }
  }
  async function check(client,row,deadline) {
    // Entitlement provider/cache access is outside the short store/lease-lock transaction.
    await owned(row,client);
    return transaction(client,async () => {
      const current = await owned(row,client,true,false);
      remaining(deadline);
      return current;
    });
  }
  async function native(current, work) {
    return shopify.withSandboxCartAccess(current,async context => {
      if (context?.shop !== SANDBOX_MERCHANT_SHOP || context.shopId !== SANDBOX_MERCHANT_SHOP_ID || !Number.isFinite(context.deadline)
        || context.deadline <= Date.now()) fail('sandbox_merchant_native_required','Fresh exact native Shopify identity is required.',409);
      // Never pass the context/token to Whop, persistence, or public responses.
      return work(Math.min(context.deadline,Date.now()+24000));
    },{ quote: false });
  }
  async function status(row) {
    if (!configured) return publicStatus(false,null);
    // Models.storeRow checks the exact current paid lease in PostgreSQL. Do not
    // invoke entitlements.access here: its cache miss can perform billing I/O.
    const current = await owned(row,pool,false,false); return publicStatus(true,await get(current));
  }
  async function binding(row,client = pool) { const current = await owned(row,client); return get(current,client); }
  async function eligibleBinding(row,client,fullyVerified) {
    const current = await owned(row,client);
    const saved = await get(current,client);
    const view = requireSandboxMerchantCardEvidence(saved,current);
    if (fullyVerified && (!view.verificationApproved || current.consent !== true))
      fail('sandbox_merchant_test_not_ready','Fresh correctly mapped active sandbox card evidence is required. This service does not activate payments.',409);
    return native(current,async deadline => {
      // Re-read after native I/O so revocation or concurrent refresh cannot publish old eligibility.
      const latest = await owned(row,client); const result = await get(latest,client);
      const viewNow = requireSandboxMerchantCardEvidence(result,latest);
      if (Date.now() >= deadline
        || (fullyVerified && (!viewNow.verificationApproved || latest.consent !== true)))
        fail('sandbox_merchant_test_not_ready','Sandbox merchant evidence or the paid lease expired.',409);
      return result;
    });
  }
  const paymentTestBinding = (row,client = pool) => eligibleBinding(row,client,false);
  const verifiedBinding = (row,client = pool) => eligibleBinding(row,client,true);

  async function runConnection(row,action,onlyIfUnconnected = false) {
    ready();
    if (!['connect','refresh','payouts'].includes(action)) fail('invalid_input','Merchant onboarding action must be connect, refresh or payouts.');
    return locked(row,async client => {
      const initial = await owned(row,client);
      let saved = await get(initial,client);
      if (onlyIfUnconnected && saved) return { ...publicStatus(true,saved), skipped: true, reason: 'durable_intent_exists' };
      if (action === 'payouts') fail('sandbox_merchant_payouts_unavailable','Payouts and payout portals are unavailable in Whop sandbox.',409);
      if (action === 'refresh' && !saved?.account_id) fail('sandbox_merchant_not_connected','Refresh cannot create a merchant account. Use Connect to resume the immutable request.',409);
      if (saved?.state === 'blocked' && ['provider_conflict','evidence_invalid'].includes(saved.issue_code))
        fail('sandbox_merchant_binding_blocked',messages.blocked,409);
      return native(initial,async deadline => {
        let providerPhase = false;
        try {
          await check(client,row,deadline);
          providerPhase = true; validateMerchantRoot(await provider.root(deadline)); providerPhase = false;
          const current = await check(client,row,deadline);
          if (!saved) {
            saved = await transaction(client,async () => {
              const lockedCurrent = await owned(row,client,true,false);
              remaining(deadline);
              const intent = { store_id: current.id,owner_id: current.owner_id,parent_account_id: SANDBOX_MERCHANT_ROOT,
                external_id: `mulch-store:${current.id}`,email: SANDBOX_MERCHANT_OWNER,country: lockedCurrent.country.toLowerCase(),
                shop_domain: lockedCurrent.shop_domain,shop_id: SANDBOX_MERCHANT_SHOP_ID };
              await client.query(`INSERT INTO mulch_sandbox_merchant_accounts(store_id,owner_id,parent_account_id,external_id,email,country,shop_domain,shop_id,create_request,idempotency_key)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10) ON CONFLICT(store_id) DO NOTHING`,
                [intent.store_id,intent.owner_id,intent.parent_account_id,intent.external_id,intent.email,intent.country,intent.shop_domain,intent.shop_id,
                  JSON.stringify(merchantCreateBody(intent)),`mulch-sandbox-merchant-v1:${intent.store_id}`]);
              return get(lockedCurrent,client);
            });
          }
          assertBinding(saved,current);
          if (!saved.account_id) {
            await check(client,row,deadline); providerPhase = true;
            const created = await provider.create(saved,deadline);
            const id = validateMerchantAccount(created,saved); providerPhase = false;
            await check(client,row,deadline);
            saved = await transaction(client,async () => {
              const lockedCurrent = await owned(row,client,true,false); await get(lockedCurrent,client);
              remaining(deadline);
              const updated = (await client.query(`UPDATE mulch_sandbox_merchant_accounts SET account_id=$3,state='bound',issue_code=NULL,updated_at=clock_timestamp()
                WHERE store_id=$1 AND owner_id=$2 AND (account_id IS NULL OR account_id=$3) RETURNING *`,[current.id,current.owner_id,id])).rows[0];
              if (!updated) fail('sandbox_merchant_binding_changed','A different merchant account cannot replace this binding.',409);
              return updated;
            });
          }
          await check(client,row,deadline); providerPhase = true;
          const account = await provider.account(saved,deadline);
          validateMerchantAccount(account,saved);
          const profiles = await provider.verifications(saved,deadline);
          const evidence = { ...merchantEvidence(account,profiles,saved),native_shop_id: SANDBOX_MERCHANT_SHOP_ID,native_shop_domain: SANDBOX_MERCHANT_SHOP };
          providerPhase = false;
          await check(client,row,deadline);
          saved = await transaction(client,async () => {
            const lockedCurrent = await owned(row,client,true,false); await get(lockedCurrent,client);
            remaining(deadline);
            return (await client.query(`UPDATE mulch_sandbox_merchant_accounts SET state='bound',evidence=$3::jsonb,last_checked_at=clock_timestamp(),issue_code=NULL,updated_at=clock_timestamp()
              WHERE store_id=$1 AND owner_id=$2 RETURNING *`,[current.id,current.owner_id,JSON.stringify(evidence)])).rows[0];
          });
          if (action === 'refresh') return publicStatus(true,saved);
          // Persist only nonce hash before link I/O; no plaintext link is stored.
          const nonce = randomBytes(32).toString('base64url'); const nonceHash = hash(nonce);
          await check(client,row,deadline);
          await transaction(client,async () => {
            await owned(row,client,true,false);
            remaining(deadline);
            await client.query(`INSERT INTO mulch_sandbox_merchant_links(nonce_hash,store_id,owner_id,expires_at)
              VALUES($1,$2,$3,clock_timestamp()+interval '15 minutes')`,[nonceHash,current.id,current.owner_id]);
          });
          await check(client,row,deadline); providerPhase = true;
          const returned = await provider.link(saved,nonce,deadline);
          const link = sandboxMerchantLink({ url: returned?.url,expires_at: returned?.expiresAt ?? returned?.expires_at });
          providerPhase = false;
          await check(client,row,deadline);
          await transaction(client,async () => {
            await owned(row,client,true,false);
            remaining(deadline);
            const nonceRow = (await client.query(`UPDATE mulch_sandbox_merchant_links SET expires_at=LEAST(expires_at,$4::timestamptz)
              WHERE nonce_hash=$1 AND store_id=$2 AND owner_id=$3 AND expires_at>clock_timestamp() RETURNING expires_at`,[nonceHash,current.id,current.owner_id,link.expiresAt])).rows[0];
            if (!nonceRow || new Date(nonceRow.expires_at).getTime() <= Date.now()) fail('sandbox_merchant_callback_invalid','The sandbox onboarding return state expired.',409);
            remaining(deadline);
            sandboxMerchantLink({ url: link.url,expires_at: link.expiresAt });
          });
          return { ...publicStatus(true,saved),...link };
        } catch (error) {
          if (!providerPhase) throw error;
          const safe = safeFailure(error);
          if (saved) await client.query(`UPDATE mulch_sandbox_merchant_accounts SET evidence='{}'::jsonb,last_checked_at=NULL,issue_code=$3,
            state=CASE WHEN $3 IN ('provider_conflict','evidence_invalid') THEN 'blocked' WHEN account_id IS NULL THEN 'provisioning' ELSE 'bound' END,
            updated_at=clock_timestamp() WHERE store_id=$1 AND owner_id=$2`,[saved.store_id,saved.owner_id,safe.issue]);
          throw safe.error;
        }
      });
    });
  }
  async function callback(row,input) {
    ready(); object(input,['state','useCase'],['state']);
    if (typeof input.state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.state)
      || Buffer.from(input.state,'base64url').toString('base64url') !== input.state
      || (input.useCase != null && input.useCase !== 'account_onboarding'))
      fail('sandbox_merchant_callback_invalid','The sandbox onboarding return state is invalid or expired.',409);
    return locked(row,async client => {
      await owned(row,client);
      return transaction(client,async () => {
        const current = await owned(row,client,true,false); await get(current,client);
        const link = (await client.query(`UPDATE mulch_sandbox_merchant_links SET returned_at=COALESCE(returned_at,clock_timestamp())
          WHERE nonce_hash=$1 AND store_id=$2 AND owner_id=$3 AND use_case='account_onboarding' AND expires_at>clock_timestamp() RETURNING nonce_hash`,
          [hash(input.state),current.id,current.owner_id])).rows[0];
        if (!link) fail('sandbox_merchant_callback_invalid','The sandbox onboarding return state is invalid or expired.',409);
        // A return is navigation acknowledgement only, never KYC or payment proof.
        return { acknowledged: true,redirectUrl: `${SANDBOX_ORIGIN}/dashboard/settings/payments` };
      });
    });
  }
  const connection = (row,action) => runConnection(row,action);
  const provisionOnce = row => runConnection(row,'connect',true);
  return Object.freeze({ configured,status,connection,callback,binding,verifiedBinding,paymentTestBinding,provisionOnce });
}
