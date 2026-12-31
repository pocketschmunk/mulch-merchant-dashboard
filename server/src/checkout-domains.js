import { isComplimentaryStore } from './complimentary-access.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { object, uuid, fail, readBody, send } from './security.js';
import { OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL } from './owner-admin.js';
import { shopperSummary, shopperResult } from './shopper-routes.js';
import { createCheckoutDomainRenderProvider, createCheckoutDomainProbe, checkoutDomainHostname,
  checkoutDomainRenderTarget, checkoutDomainPublicIPv4, CHECKOUT_DOMAIN_RENDER_SERVICE,
  CHECKOUT_DOMAIN_RENDER_OWNER } from './checkout-domains-provider.js';

export { createCheckoutDomainRenderProvider, createCheckoutDomainProbe, CHECKOUT_DOMAIN_RENDER_SERVICE,
  CHECKOUT_DOMAIN_RENDER_OWNER } from './checkout-domains-provider.js';
export const CHECKOUT_DOMAIN_BUYER_POLICY = 'mulch-domain-checkout-2026-12-10';
export const APPLE_PAY_ASSOCIATION_PATH = '/.well-known/apple-developer-merchantid-domain-association';
export const CHECKOUT_DOMAIN_SHOP_QUERY = `query MulchCheckoutDomainOwnership {
  shop { id myshopifyDomain primaryDomain { host } }
}`;
const UUID_PATH = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const PUBLIC_API = new RegExp(`^/api/checkout-domain/(?:store|checkouts(?:/${UUID_PATH}(?:/pay)?)?)$`, 'i');
const PUBLIC_PAGE = new RegExp(`^/checkout(?:/(?:store|shopper)/${UUID_PATH})?$`, 'i');
const PORTAL_ENTRY = new RegExp(`^/customer-portal(?:/(${UUID_PATH}))?$`, 'i');
const SUBSCRIPTION_ENTRY = new RegExp(`^/customer-subscriptions/checkouts/${UUID_PATH}/offers/${UUID_PATH}$`, 'i');
const OFFER_ENTRY = new RegExp(`^/customer-offers/(?:checkouts|cancellation-intents|acceptances)/${UUID_PATH}$`, 'i');
const HANDOFF_PAGE = pathname => PORTAL_ENTRY.test(pathname) || SUBSCRIPTION_ENTRY.test(pathname) || OFFER_ENTRY.test(pathname);
const PROTECTED = new RegExp(`^/api/stores/(${UUID_PATH})/checkout-domain(?:/(claim|provision|verify|disable))?$`, 'i');
export function applePayDomainAssociation(env = {}) {
  const raw = env?.MULCH_APPLE_PAY_DOMAIN_ASSOCIATION;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 65536 || !/^[\x20-\x7e\r\n]+$/.test(trimmed)) return null;
  return trimmed;
}
/** Exact public namespace only. NEVER use startsWith('/api') as an auth bypass. */
export const publicCheckoutDomainPath = pathname => typeof pathname === 'string' && (PUBLIC_API.test(pathname) || PUBLIC_PAGE.test(pathname) || HANDOFF_PAGE(pathname));
export const checkoutDomainAssetPath = pathname => typeof pathname === 'string'
  && /^\/assets\/[A-Za-z0-9_-]+\.(?:js|css|png|jpg|jpeg|webp|svg|woff2)$/.test(pathname);
const unavailable = () => fail('checkout_domains_unavailable', 'Custom checkout domains require configured exact-service providers and the installed domain schema. No verification or live availability is implied.', 503);
const changed = () => fail('checkout_domain_binding_changed', 'The exact store or permanent domain binding changed. No domain was reassigned.', 409);
const notFound = () => fail('not_found', 'Verified checkout domain not found.', 404);
const time = value => value == null ? NaN : new Date(value).getTime();
const iso = value => value instanceof Date ? value.toISOString() : value;
const copy = value => value && { ...value };
const DOMAIN_ACTIONS = Object.freeze({
  ownership_required: 'Keep the exact TXT ownership challenge in DNS at the name shown below, then wait for propagation and verify again.',
  dns_target_mismatch: 'Use one direct CNAME to the exact target below; remove AAAA and conflicting A records, disable DNS proxying, and allow letsencrypt.org and pki.goog in restrictive CAA records.',
  domain_registration_required: 'After the operator configures explicitly scoped provisioning and verifies included/free capacity, confirm Provision domain below. No paid overage is authorized. Read-only verification never adds a hostname.',
  registration_unknown: 'The prior provider operation has an unknown outcome. An authorized operator must reconcile the existing exact-service domain; do not retry or recreate it.',
  render_unverified: 'Render has not verified this exact hostname. After DNS propagation, explicitly confirm provisioning to trigger one native verification, or run another read-only check. Acceptance is not TLS readiness.',
  tls_unhealthy: 'Wait for Render certificate issuance or renewal. The certificate must authenticate this exact hostname on every observed target address and remain valid beyond the routing lease.',
  verification_unavailable: 'A DNS, TLS or read-only provider check failed or timed out. Check provider permissions and DNS propagation, then wait at least 30 seconds before checking again.',
  binding_changed: 'The original Shopify primary domain, store owner or provider binding changed. Routing is blocked; an operator must review the permanent reservation without reassigning it.',
  verification_expired: 'The bounded routing proof expired. Run Verify DNS and SSL to obtain a fresh read-only check. No automatic polling or payment activation occurs.',
  disabled: 'This permanent reservation is disabled and cannot be reassigned. No DNS or Render domain was removed.'
});
const CLAIM_ERRORS = Object.freeze({
  checkout_domain_unrelated: [409, 'Claim only a dedicated checkout subdomain of this exact Shopify store’s verified primary domain.'],
  checkout_domain_subdomain_required: [409, 'Use one dedicated non-www checkout subdomain under the verified Shopify primary domain.'],
  checkout_domain_merchant_domain_required: [409, 'The connected Shopify store needs a merchant-owned primary domain before claiming a checkout subdomain.'],
  checkout_domain_binding_changed: [409, 'The exact store or permanent domain binding changed. No domain was reassigned.'],
  checkout_domain_unavailable: [409, 'That domain or store already has a permanent reservation. No reassignment occurred.'],
  invalid_checkout_domain: [400, 'Use a public ASCII checkout hostname, not a URL, wildcard, IP address or port.'],
  consent_required: [409, 'Current merchant checkout policy consent is required.'],
  subscription_required: [402, 'Current paid store access is required.'],
  unauthenticated: [401, 'An owned merchant session is required.'],
  not_found: [404, 'Owned paid store not found.']
});

export async function checkoutDomainsSchemaReady(pool) {
  if (!pool?.query) return false;
  try {
    const found = (await pool.query(`SELECT to_regclass('mulch_checkout_domains') AS domains,
      to_regclass('mulch_schema_migrations') AS migrations,
      to_regclass('mulch_checkout_domain_buyer_consents') AS consents`)).rows[0];
    if (!found?.domains || !found.migrations || !found.consents) return false;
    if ((await pool.query('SELECT 1 FROM mulch_schema_migrations WHERE version=15')).rows.length !== 1) return false;
    await pool.query(`SELECT id,store_id,owner_id,shop_domain,shop_id,primary_domain,hostname,render_service_id,
      render_owner_id,canonical_target,challenge,state,issue,provider_domain_id,registration_started_at,
      verification_nonce,next_check_at,last_checked_at,verified_until,ssl_not_before,ssl_not_after,
      ssl_fingerprint,disabled_at,created_at,updated_at FROM mulch_checkout_domains LIMIT 0`);
    await pool.query(`SELECT checkout_id,domain_id,store_id,owner_id,shop_domain,policy_version,capability_hash,accepted_at
      FROM mulch_checkout_domain_buyer_consents LIMIT 0`);
    return (await pool.query(`SELECT tgname FROM pg_trigger WHERE tgrelid='mulch_checkout_domains'::regclass
      AND tgname='mulch_checkout_domain_immutable' AND tgenabled='O' AND NOT tgisinternal`)).rows.length === 1
      && (await pool.query(`SELECT tgname FROM pg_trigger WHERE tgrelid='mulch_checkout_domain_buyer_consents'::regclass
        AND tgname='mulch_checkout_domain_consent_immutable' AND tgenabled='O' AND NOT tgisinternal`)).rows.length === 1;
  } catch { return false; }
}
export async function checkoutDomainProvisioningSchemaReady(pool) {
  if (!pool?.query) return false;
  try {
    if ((await pool.query('SELECT 1 FROM mulch_schema_migrations WHERE version=29')).rows.length !== 1) return false;
    await pool.query(`SELECT id,domain_id,store_id,owner_id,shop_domain,hostname,render_service_id,render_owner_id,
      canonical_target,operation,claim_hash,dns_proof_hash,merchant_confirmed,cost_acknowledged,started_at
      FROM mulch_checkout_domain_provisioning_operations LIMIT 0`);
    await pool.query(`SELECT operation_id,domain_id,store_id,owner_id,shop_domain,hostname,render_service_id,render_owner_id,
      canonical_target,operation,provider_domain_id,outcome,observed_at FROM mulch_checkout_domain_provisioning_receipts LIMIT 0`);
    const triggers = (await pool.query(`SELECT tgname FROM pg_trigger WHERE tgenabled='O' AND NOT tgisinternal AND
      ((tgrelid='mulch_checkout_domain_provisioning_operations'::regclass AND tgname='mulch_checkout_domain_operation_immutable') OR
       (tgrelid='mulch_checkout_domain_provisioning_receipts'::regclass AND tgname='mulch_checkout_domain_receipt_immutable'))`)).rows;
    const indexes = (await pool.query(`SELECT indexrelid FROM pg_index WHERE indisunique AND indisvalid AND indisready
      AND indrelid='mulch_checkout_domains'::regclass AND indexrelid=to_regclass('mulch_checkout_domain_provisioning_binding')`)).rows;
    return triggers.length === 2 && indexes.length === 1;
  } catch { return false; }
}
function sameStore(current, original) {
  if (!current || ['id', 'owner_id', 'shop_domain', 'country'].some(key => current[key] !== original[key])) changed();
  if (current.consent !== true) fail('consent_required', 'Current merchant checkout policy consent is required.', 409);
}
function sameDomain(saved, row, target, primary, shopId) {
  if (!saved || saved.store_id !== row.id || saved.owner_id !== row.owner_id || saved.shop_domain !== row.shop_domain
    || saved.canonical_target !== target || saved.render_service_id !== CHECKOUT_DOMAIN_RENDER_SERVICE
    || saved.render_owner_id !== CHECKOUT_DOMAIN_RENDER_OWNER || (primary && saved.primary_domain !== primary)
    || (shopId && saved.shop_id !== shopId)) changed();
}
function deadline(row, user, limit) {
  const admin = row.owner_admin_access === true && user.id === OWNER_ADMIN_USER_ID && user.email === OWNER_ADMIN_EMAIL;
  const until = admin || isComplimentaryStore(row, user) ? limit : Math.min(limit, time(row.verification_expires_at), time(row.paid_until));
  if (!Number.isFinite(until) || until <= Date.now()) fail('subscription_required', 'Current paid store access is required.', 402);
  return until;
}
function merchantPrimaryDomain(value) {
  const primary = checkoutDomainHostname(value);
  if (/(?:^|\.)(?:myshopify\.com|shopify\.com|onrender\.com|mulchcheckout\.com)$/.test(primary)) {
    fail('checkout_domain_merchant_domain_required', 'The connected Shopify store needs a merchant-owned primary domain before claiming a custom checkout subdomain.', 409);
  }
  return primary.replace(/^www\./, '');
}
function scopedHostname(hostname, primary) {
  const suffix = `.${primary}`;
  if (!hostname.endsWith(suffix)) fail('checkout_domain_unrelated', 'Claim only a checkout subdomain of this exact Shopify store’s verified primary domain.', 409);
  const label = hostname.slice(0, -suffix.length);
  // Apex/www automatically create paired Render domains and can disrupt a
  // merchant's Shopify storefront. This release deliberately supports a single
  // non-www subdomain, not roots, unrelated siblings, aliases or wildcards.
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label) || ['www', 'admin', 'api', 'mail', 'smtp', 'ftp', 'autodiscover'].includes(label)) {
    fail('checkout_domain_subdomain_required', 'Use one dedicated non-www checkout subdomain under the verified Shopify primary domain.', 409);
  }
  return hostname;
}
function renderService(value, target) {
  if (value?.id !== CHECKOUT_DOMAIN_RENDER_SERVICE || value.ownerId !== CHECKOUT_DOMAIN_RENDER_OWNER
    || value.target !== target || value.type !== 'web_service' || value.suspended !== 'not_suspended') unavailable();
}
function renderDomain(value, saved) {
  if (!value || value.name !== saved.hostname || value.domainType !== 'subdomain' || value.redirectForName
    || typeof value.id !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(value.id)
    || (value.server && value.server.id !== CHECKOUT_DOMAIN_RENDER_SERVICE)
    || !['verified', 'unverified'].includes(value.verificationStatus)
    || (saved.provider_domain_id && saved.provider_domain_id !== value.id)) changed();
  return value;
}
function healthy(saved, configured) {
  return configured && saved?.state === 'verified' && !saved.disabled_at && !saved.verification_nonce
    && !saved.issue && saved.provider_domain_id && time(saved.last_checked_at) > 0 && time(saved.last_checked_at) <= Date.now()
    && time(saved.verified_until) > Date.now() && time(saved.verified_until) > time(saved.last_checked_at)
    && time(saved.verified_until) <= time(saved.last_checked_at) + 300000
    && time(saved.ssl_not_before) <= time(saved.last_checked_at) && time(saved.ssl_not_after) >= time(saved.verified_until)
    && /^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/.test(saved.ssl_fingerprint || '');
}
function view(saved, configured) {
  if (!saved) return null;
  const verified = Boolean(healthy(saved, configured));
  const issue = saved.issue || (saved.state === 'verified' && !verified ? 'verification_expired' : null);
  return { id: saved.id, hostname: saved.hostname, state: saved.state, verified,
    available: verified, issue, action: DOMAIN_ACTIONS[issue] || 'Follow the DNS instructions. Explicitly provision when configured, then check DNS and TLS readiness.',
    instructions: { ownership: { type: 'TXT', name: `_mulch-checkout.${saved.hostname}`, value: saved.challenge },
      routing: { type: 'CNAME', name: saved.hostname, value: saved.canonical_target },
      removeAAAA: true, proxyMode: 'DNS only',
      caaAuthorities: ['letsencrypt.org', 'pki.goog'],
      message: 'Keep the TXT challenge. Set the dedicated subdomain CNAME to the exact Render target, remove AAAA records, and disable DNS proxying. Do not change the Shopify storefront domain. DNS propagation and TLS issuance may take time.' },
    lastCheckedAt: iso(saved.last_checked_at), verificationExpiresAt: iso(saved.verified_until),
    ssl: { healthy: verified, validFrom: iso(saved.ssl_not_before), expiresAt: iso(saved.ssl_not_after) },
    checkoutUrl: verified ? `https://${saved.hostname}/checkout` : null };
}
function unavailableCapacity() {
  return { state: 'unavailable', scope: 'workspace', used: null, includedLimit: 2, remaining: null,
    conservative: true, extraDomainMonthlyUsd: '0.25', estimatedMonthlyOverageUsd: null,
    checkedAt: null, inventoryComplete: false, automaticUpgrade: false };
}
function capacitySnapshot(value) {
  if (!value || value.scope !== 'workspace' || value.includedLimit !== 2 || value.conservative !== true
    || !Number.isInteger(value.used) || value.used < 0 || value.inventoryComplete !== true) return unavailableCapacity();
  const remaining = Math.max(2 - value.used, 0);
  const overage = Math.max(value.used - 2, 0);
  const checkedAt = typeof value.checkedAt === 'string' && Number.isFinite(Date.parse(value.checkedAt))
    ? new Date(value.checkedAt).toISOString() : new Date().toISOString();
  return { state: remaining >= 2 ? 'ok' : remaining === 1 ? 'warning' : 'full', scope: 'workspace', used: value.used,
    includedLimit: 2, remaining, conservative: true, extraDomainMonthlyUsd: '0.25',
    estimatedMonthlyOverageUsd: `${Math.floor(overage * 25 / 100)}.${String(overage * 25 % 100).padStart(2, '0')}`, checkedAt,
    inventoryComplete: true, automaticUpgrade: false };
}

/** Integration contract:
 * - Parent retains session, exact APP_ORIGIN/CSRF, paid access and owned row gates
 *   before handle(...,{session,row}) on protected routes. Domain code rechecks
 *   models.storeRow and exact Shopify ownership; it never manufactures a session.
 * - Before dispatching ANY request, parent calls guardHost(req,url). Unknown hosts
 *   and merchant APIs on a custom hostname are rejected; no forwarded host trust.
 * - Only publicCheckoutDomainPath routes are invoked without a merchant row.
 *   serveStatic is still parent-owned for the two existing shopper page paths.
 * - shopperCheckout is the existing exact-money/child-binding/completion/order
 *   runtime. Domain routes delegate unchanged; no alternate payment engine.
 * - No constructor I/O, no migrations or background work. Registration/Render
 *   verify writes require separate credentials, operator approvals, schema 29
 *   and the merchant's explicit confirmed provision action. Verify is read-only.
 */
export function createCheckoutDomains({ pool, env = {}, models, shopify, entitlements, shopperCheckout,
  provider = createCheckoutDomainRenderProvider({ env }), probe = createCheckoutDomainProbe(), verificationTimeoutMs = 20000 } = {}) {
  const settings = Object.freeze({ ...env });
  const target = checkoutDomainRenderTarget(settings.MULCH_CHECKOUT_DOMAINS_RENDER_TARGET);
  const appHost = (() => { try {
    const url = new URL(settings.APP_ORIGIN);
    return url.protocol === 'https:' && url.origin === settings.APP_ORIGIN && !url.username && !url.password && !url.port ? url.hostname : null;
  } catch { return null; } })();
  const configured = settings.MULCH_CHECKOUT_DOMAINS_ENABLED === 'yes' && !!target && !!appHost
    && !!pool?.query && !!pool?.connect && !!models?.storeRow && !!shopify?.withCheckoutOwnership
    && provider?.configured === true && typeof provider.service === 'function' && typeof provider.domain === 'function'
    && typeof probe?.dns === 'function' && typeof probe?.certificate === 'function';
  const timeoutMs = Number.isInteger(verificationTimeoutMs) && verificationTimeoutMs > 0 && verificationTimeoutMs <= 20000 ? verificationTimeoutMs : 20000;
  const mutationsApproved = settings.MULCH_CHECKOUT_DOMAINS_PROVIDER_MUTATIONS_APPROVED === 'yes'
    && settings.MULCH_CHECKOUT_DOMAINS_COST_APPROVED === 'yes' && provider?.mutationsApproved === true;
  async function ready() { if (!configured || !(await checkoutDomainsSchemaReady(pool))) unavailable(); }
  async function transaction(work) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='5s'");
      const value = await work(client); await client.query('COMMIT'); return value;
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }
  async function current(session, original, client = pool, lock = false) {
    if (!session?.user || session.user.id !== original?.owner_id) fail('unauthenticated', 'Owned merchant session is required.', 401);
    const row = await models.storeRow(session.user.id, original.id, client, lock);
    sameStore(row, original); return row;
  }
  async function savedForStore(row, client = pool) {
    const saved = (await client.query('SELECT * FROM mulch_checkout_domains WHERE store_id=$1', [row.id])).rows[0];
    if (saved) sameDomain(saved, row, target);
    return copy(saved);
  }
  async function bounded(work) {
    const abort = new AbortController(); let timer;
    try {
      return await Promise.race([Promise.resolve().then(() => work(abort.signal)), new Promise((_, reject) => {
        timer = setTimeout(() => { abort.abort(); reject(new Error('Checkout domain verification timed out')); }, timeoutMs);
      })]);
    } finally { clearTimeout(timer); abort.abort(); }
  }
  async function nativeStore(session, original, signal, work) {
    let limit = Date.now() + timeoutMs;
    const authorize = async () => {
      signal.throwIfAborted(); const row = await current(session, original);
      limit = deadline(row, session.user, limit); return { row, user: session.user, deadline: limit };
    };
    await authorize();
    return shopify.withCheckoutOwnership(original, authorize, async native => {
      if (native?.shop !== original.shop_domain || !/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(native?.shopId || '')
        || typeof native.read !== 'function' || !Number.isFinite(native.deadline)) changed();
      limit = Math.min(limit, native.deadline);
      const inspect = async () => {
        await authorize();
        const data = await native.read(CHECKOUT_DOMAIN_SHOP_QUERY, {});
        await authorize();
        if (data?.shop?.id !== native.shopId || data.shop.myshopifyDomain !== original.shop_domain) changed();
        return merchantPrimaryDomain(data.shop.primaryDomain?.host);
      };
      const primary = await inspect();
      const assertCurrent = async () => { if (await inspect() !== primary) changed(); await authorize(); };
      const value = await work({ primary, shopId: native.shopId, assertCurrent, until: () => limit });
      await authorize(); return value;
    });
  }
  async function status(session, row) {
    const currentRow = await current(session, row);
    deadline(currentRow, session.user, Date.now() + 300000);
    const capacityAuthorized = currentRow.owner_admin_access === true && session.user.id === OWNER_ADMIN_USER_ID
      && session.user.email === OWNER_ADMIN_EMAIL;
    let capacity = null;
    if (capacityAuthorized && provider?.configured === true && typeof provider.capacity === 'function') {
      try { capacity = capacitySnapshot(await provider.capacity()); } catch { capacity = unavailableCapacity(); }
    }
    const schemaReady = await checkoutDomainsSchemaReady(pool);
    const provisioningSchemaReady = schemaReady && await checkoutDomainProvisioningSchemaReady(pool);
    const registrationApproved = configured && schemaReady && mutationsApproved && provisioningSchemaReady;
    const saved = schemaReady ? await savedForStore(row) : null;
    deadline(await current(session, row), session.user, Date.now() + 300000);
    const requirements = [
      ...(settings.MULCH_CHECKOUT_DOMAINS_ENABLED !== 'yes' ? ['runtime_disabled'] : []),
      ...(!appHost ? ['canonical_https_origin_required'] : []),
      ...(!target ? ['render_target_required'] : []),
      ...(!schemaReady ? ['domain_schema_required'] : []),
      ...(!shopify?.withCheckoutOwnership ? ['shopify_ownership_provider_required'] : []),
      ...(provider?.configured !== true ? ['separate_render_read_provider_required'] : []),
      ...(!provisioningSchemaReady ? ['domain_provisioning_schema_required'] : []),
      ...((provider?.provisioningRequirements || []).filter(code => ['separate_render_provision_key_required',
        'provision_key_reuse_forbidden','exact_provision_service_pin_required','provision_permissions_confirmation_required',
        'domain_mutations_approval_required','domain_cost_approval_required','domain_capacity_exclusive_writer_required'].includes(code))),
      ...((provider?.requirements || []).filter(code => ['render_target_required', 'separate_render_read_key_required',
        'deployment_key_reuse_forbidden', 'exact_service_key_pin_required', 'read_only_key_confirmation_required'].includes(code)))
    ];
    return { storeId: row.id, sourceImplemented: true, nativeVerified: Boolean(healthy(saved, configured && schemaReady)), configured, schemaReady, capacity,
      domain: view(saved, configured && schemaReady), available: Boolean(healthy(saved, configured && schemaReady)),
      registrationApproved, provisioningSchemaReady,
      configuration: { readOnly: !registrationApproved, requirements: [...new Set(requirements)],
        hostnameRequired: !saved, hostnameRule: 'Use one dedicated non-www checkout subdomain of this exact connected Shopify store’s verified merchant-owned primary domain. Do not change the Shopify storefront, canonical merchant origin or customer account hostname.' },
      message: !schemaReady ? 'Checkout domain schema is not installed. Existing checkout service is unchanged.'
        : !configured ? 'Exact-service Render and Shopify verification providers are not configured.'
        : !saved ? 'No custom domain was supplied or claimed. Claim a dedicated checkout subdomain of the connected store’s verified primary domain.'
        : healthy(saved, true) ? 'DNS ownership, exact Render target and TLS health have a current bounded verification lease. Each checkout retains its own payment and store gates.'
        : 'This domain is not currently verified for routing. Follow the DNS instructions and run verification.' };
  }
  async function claim(session, row, input) {
    object(input, ['hostname', 'confirmed'], ['hostname', 'confirmed']);
    if (input.confirmed !== true) fail('invalid_input', 'Explicit confirmation of permanent exact-store domain reservation is required.');
    const hostname = checkoutDomainHostname(input.hostname); await ready();
    try {
      await bounded(signal => nativeStore(session, row, signal, async native => {
        scopedHostname(hostname, native.primary);
        if (hostname === appHost || hostname === target) changed();
        renderService(await provider.service({ signal }), target);
        await native.assertCurrent();
        await transaction(async client => {
          const fresh = await current(session, row, client, true);
          const existing = await savedForStore(fresh, client);
          if (existing) { sameDomain(existing, fresh, target, native.primary, native.shopId); if (existing.hostname !== hostname) changed(); return; }
          const id = randomUUID(); const challenge = `mulch-checkout-v1=${id}:${randomBytes(32).toString('base64url')}`;
          signal.throwIfAborted();
          const added = await client.query(`INSERT INTO mulch_checkout_domains
            (id,store_id,owner_id,shop_domain,shop_id,primary_domain,hostname,render_service_id,render_owner_id,canonical_target,challenge)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING id`,
          [id, row.id, row.owner_id, row.shop_domain, native.shopId, native.primary, hostname,
            CHECKOUT_DOMAIN_RENDER_SERVICE, CHECKOUT_DOMAIN_RENDER_OWNER, target, challenge]);
          if (added.rows.length !== 1) fail('checkout_domain_unavailable', 'That domain or this store already has a permanent reservation. No reassignment occurred.', 409);
          signal.throwIfAborted(); await current(session, row, client);
          deadline(fresh, session.user, native.until());
        });
      }));
    } catch (error) {
      const safe = Object.hasOwn(CLAIM_ERRORS, error?.code) ? CLAIM_ERRORS[error.code] : null;
      if (safe) fail(error.code, safe[1], safe[0]);
      unavailable();
    }
    return status(session, row);
  }
  async function verify(session, row, input) {
    object(input, []); return check(session, row, false);
  }
  async function provision(session, row, input) {
    object(input, ['confirmed', 'costAcknowledged'], ['confirmed', 'costAcknowledged']);
    if (input.confirmed !== true || input.costAcknowledged !== true) {
      fail('checkout_domain_provision_consent_required', 'Explicit provisioning confirmation and acknowledgment of the included-capacity-only, no-paid-overage restriction are required.', 409);
    }
    await current(session, row);
    if (!mutationsApproved || !(await checkoutDomainProvisioningSchemaReady(pool))) {
      fail('checkout_domain_provisioning_unavailable', 'Separate exact-service provisioning credentials, operator mutation/cost approvals and immutable provisioning schema are required.', 503);
    }
    // Session advisory lock serializes all application domain additions against
    // the same WORKSPACE allowance across processes/stores, not just this row.
    // No provider request occurs while a reservation transaction is uncommitted.
    const lock = await pool.connect(); let acquired = false;
    try {
      acquired = (await lock.query(`SELECT pg_try_advisory_lock(hashtext($1)) AS acquired`,
        [`mulch-domains:${CHECKOUT_DOMAIN_RENDER_OWNER}`])).rows[0]?.acquired === true;
      if (!acquired) fail('checkout_domain_provisioning_busy', 'Another workspace domain operation is in progress. No provider operation was started.', 409);
      return await check(session, row, true);
    } finally {
      try { if (acquired) await lock.query('SELECT pg_advisory_unlock(hashtext($1))', [`mulch-domains:${CHECKOUT_DOMAIN_RENDER_OWNER}`]); }
      finally { lock.release(); }
    }
  }
  async function beginOperation(session, row, saved, nonce, operation, dns, signal, native, domainId = null) {
    await native.assertCurrent(); signal.throwIfAborted();
    const freshDns = await probe.dns({ hostname: saved.hostname, challenge: saved.challenge, target,
      primaryDomain: native.primary, signal });
    if (freshDns?.ownership !== true || freshDns.target !== true || !Array.isArray(freshDns.addresses)
      || !freshDns.addresses.length || freshDns.addresses.length > 32 || freshDns.addresses.some(ip => !checkoutDomainPublicIPv4(ip))
      || new Set(freshDns.addresses).size !== new Set(dns.addresses).size
      || freshDns.addresses.some(ip => !dns.addresses.includes(ip))) {
      fail('checkout_domain_dns_changed', 'Ownership or exact target DNS changed before provisioning. No native operation was started.', 409);
    }
    signal.throwIfAborted();
    return transaction(async client => {
      const fresh = await current(session, row, client, true);
      deadline(fresh, session.user, native.until());
      const latest = await savedForStore(fresh, client); sameDomain(latest, row, target, native.primary, native.shopId);
      if (latest.verification_nonce !== nonce || latest.disabled_at || latest.hostname !== saved.hostname) changed();
      if (operation === 'register' && latest.registration_started_at) return null;
      const operationId = randomUUID();
      const proof = createHash('sha256').update(JSON.stringify({ hostname: saved.hostname, target,
        challenge: saved.challenge, addresses: [...new Set(dns.addresses)].sort() })).digest('hex');
      const started = await client.query(`INSERT INTO mulch_checkout_domain_provisioning_operations
        (id,domain_id,store_id,owner_id,shop_domain,hostname,render_service_id,render_owner_id,canonical_target,
         operation,claim_hash,dns_proof_hash,merchant_confirmed,cost_acknowledged)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,true)
        ON CONFLICT DO NOTHING RETURNING id`, [operationId,saved.id,row.id,row.owner_id,row.shop_domain,saved.hostname,
        CHECKOUT_DOMAIN_RENDER_SERVICE,CHECKOUT_DOMAIN_RENDER_OWNER,target,operation,
        createHash('sha256').update(saved.challenge).digest('hex'),proof]);
      if (started.rows.length !== 1) return null;
      if (operation === 'register') {
        const marked = await client.query(`UPDATE mulch_checkout_domains SET registration_started_at=clock_timestamp(),updated_at=clock_timestamp()
          WHERE id=$1 AND verification_nonce=$2 AND disabled_at IS NULL AND registration_started_at IS NULL RETURNING id`, [saved.id, nonce]);
        if (marked.rows.length !== 1) changed();
      } else {
        if (typeof domainId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(domainId)
          || (latest.provider_domain_id && latest.provider_domain_id !== domainId)) changed();
        const bound = await client.query(`UPDATE mulch_checkout_domains SET provider_domain_id=COALESCE(provider_domain_id,$3),updated_at=clock_timestamp()
          WHERE id=$1 AND verification_nonce=$2 AND disabled_at IS NULL RETURNING id`, [saved.id,nonce,domainId]);
        if (bound.rows.length !== 1) changed();
      }
      signal.throwIfAborted(); await current(session, row, client); return operationId;
    });
  }
  async function acceptOperation(session, row, saved, nonce, operationId, operation, domain, signal, native) {
    domain = renderDomain(domain, saved);
    await native.assertCurrent(); signal.throwIfAborted();
    await transaction(async client => {
      const fresh = await current(session, row, client, true); deadline(fresh, session.user, native.until());
      const latest = await savedForStore(fresh, client);
      if (latest.verification_nonce !== nonce || latest.disabled_at) changed();
      sameDomain(latest, row, target, native.primary, native.shopId); renderDomain(domain, latest);
      const receipt = await client.query(`INSERT INTO mulch_checkout_domain_provisioning_receipts
        (operation_id,domain_id,store_id,owner_id,shop_domain,hostname,render_service_id,render_owner_id,
         canonical_target,operation,provider_domain_id,outcome)
        SELECT id,domain_id,store_id,owner_id,shop_domain,hostname,render_service_id,render_owner_id,
          canonical_target,operation,$2,$3 FROM mulch_checkout_domain_provisioning_operations
        WHERE id=$1 AND domain_id=$4 AND store_id=$5 AND owner_id=$6 AND hostname=$7 AND operation=$8
        ON CONFLICT DO NOTHING RETURNING operation_id`, [operationId,domain.id,
        operation === 'register' ? 'registered' : 'verification_triggered',saved.id,row.id,row.owner_id,saved.hostname,operation]);
      if (receipt.rows.length !== 1) changed();
      // Commit native identity even if later TLS issuance or a DNS refresh fails.
      // Neither this receipt nor a 202 response grants a routing lease.
      const bound = await client.query(`UPDATE mulch_checkout_domains SET provider_domain_id=COALESCE(provider_domain_id,$3),updated_at=clock_timestamp()
        WHERE id=$1 AND verification_nonce=$2 AND disabled_at IS NULL RETURNING id`, [saved.id,nonce,domain.id]);
      if (bound.rows.length !== 1) changed();
      signal.throwIfAborted(); await current(session, row, client);
    });
  }
  async function check(session, row, provisionIntent) {
    await ready(); await current(session, row);
    const nonce = randomUUID();
    const saved = await transaction(async client => {
      await current(session, row, client, true);
      const prior = await savedForStore(row, client);
      if (!prior) notFound(); if (prior.disabled_at) fail('checkout_domain_disabled', 'This permanent domain reservation is disabled and cannot be reassigned.', 409);
      const started = (await client.query(`UPDATE mulch_checkout_domains SET state='pending',issue=NULL,
        verified_until=NULL,verification_nonce=$2,next_check_at=clock_timestamp()+interval '30 seconds',updated_at=clock_timestamp()
        WHERE store_id=$1 AND disabled_at IS NULL AND next_check_at<=clock_timestamp() RETURNING *`, [row.id, nonce])).rows[0];
      if (!started) fail('checkout_domain_rate_limited', 'Wait at least 30 seconds before repeating domain verification.', 429);
      return copy(started);
    });
    let issue = 'verification_unavailable'; let certificate = null; let domain = null; let until = null;
    let nativeWriteStarted = false; let freeCapacityBlocked = false;
    try {
      await bounded(signal => nativeStore(session, row, signal, async native => {
        sameDomain(saved, row, target, native.primary, native.shopId); scopedHostname(saved.hostname, native.primary);
        if (saved.hostname === appHost || saved.hostname === target) changed();
        renderService(await provider.service({ signal }), target);
        const dnsInput = { hostname: saved.hostname, challenge: saved.challenge, target, primaryDomain: native.primary, signal };
        const dns = await probe.dns(dnsInput);
        if (dns?.ownership !== true) { issue = 'ownership_required'; return; }
        if (dns.target !== true || !Array.isArray(dns.addresses) || !dns.addresses.length || dns.addresses.length > 32
          || dns.addresses.some(ip => !checkoutDomainPublicIPv4(ip))) { issue = 'dns_target_mismatch'; return; }
        await native.assertCurrent();
        domain = await provider.domain(saved.hostname, { signal });
        if (!domain) {
          if (saved.registration_started_at) { issue = 'registration_unknown'; return; }
          if (!provisionIntent || !mutationsApproved || typeof provider.register !== 'function') { issue = 'domain_registration_required'; return; }
          if (typeof provider.capacity !== 'function' || (await provider.capacity({ signal }))?.canAdd !== true) {
            freeCapacityBlocked = true; issue = 'domain_registration_required'; return;
          }
          // Commit a permanent write-attempt marker BEFORE external registration.
          // Unknown outcomes are read/reconcile-only; never blindly recreate.
          const operationId = await beginOperation(session,row,saved,nonce,'register',dns,signal,native);
          if (!operationId) { issue = 'registration_unknown'; return; }
          signal.throwIfAborted(); await native.assertCurrent();
          nativeWriteStarted = true;
          domain = await provider.register(saved.hostname, { signal, beforeMutation: native.assertCurrent });
          await acceptOperation(session,row,saved,nonce,operationId,'register',domain,signal,native);
        }
        domain = renderDomain(domain, saved);
        if (domain.verificationStatus !== 'verified') {
          if (provisionIntent && mutationsApproved && typeof provider.verify === 'function') {
            const operationId = await beginOperation(session,row,saved,nonce,'verify',dns,signal,native,domain.id);
            if (operationId) {
              await native.assertCurrent(); nativeWriteStarted = true;
              const accepted = await provider.verify(saved.hostname, { signal, domainId: domain.id, beforeMutation: native.assertCurrent });
              if (accepted?.triggered !== true || accepted.domainId !== domain.id) changed();
              await acceptOperation(session,row,saved,nonce,operationId,'verify',domain,signal,native);
            }
            domain = renderDomain(await provider.domain(saved.hostname, { signal }), { ...saved, provider_domain_id: domain.id });
          }
          if (domain.verificationStatus !== 'verified') { issue = 'render_unverified'; return; }
        }
        // The Render API exposes DNS verification, NOT certificate health.
        // Require a separate authenticated, hostname-checked TLS handshake.
        try { certificate = await probe.certificate({ hostname: saved.hostname, addresses: dns.addresses, signal }); }
        catch (error) { signal.throwIfAborted(); issue = 'tls_unhealthy'; certificate = null; return; }
        const now = Date.now();
        if (certificate?.authorized !== true || certificate.hostname !== saved.hostname
          || !Number.isFinite(time(certificate.notBefore)) || time(certificate.notBefore) > now
          || !Number.isFinite(time(certificate.notAfter)) || time(certificate.notAfter) <= now + 300000
          || !/^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/.test(certificate.fingerprint || '')) {
          issue = 'tls_unhealthy'; certificate = null; return;
        }
        // DNS changes during a handshake must not turn into a routing lease.
        // Keep sockets pinned to the first observation and compare a fresh proof;
        // do not reconnect to a new address or retry an unknown native operation.
        const finalDns = await probe.dns(dnsInput);
        if (finalDns?.ownership !== true) { issue = 'ownership_required'; certificate = null; return; }
        if (finalDns.target !== true || !Array.isArray(finalDns.addresses) || !finalDns.addresses.length
          || finalDns.addresses.length > 32
          || finalDns.addresses.some(ip => !checkoutDomainPublicIPv4(ip))
          || new Set(finalDns.addresses).size !== new Set(dns.addresses).size
          || finalDns.addresses.some(ip => !dns.addresses.includes(ip))) {
          issue = 'dns_target_mismatch'; certificate = null; return;
        }
        renderService(await provider.service({ signal }), target);
        const finalDomain = renderDomain(await provider.domain(saved.hostname, { signal }), { ...saved, provider_domain_id: domain.id });
        if (finalDomain.verificationStatus !== 'verified') { issue = 'render_unverified'; certificate = null; return; }
        await native.assertCurrent(); signal.throwIfAborted();
        // Native's 24s operation lease is NOT a 5m domain routing proof. The
        // durable routing lease is separately capped by current paid dates.
        const fresh = await current(session, row);
        until = deadline(fresh, session.user, Math.min(Date.now() + 300000, time(certificate.notAfter)));
        issue = null;
      }));
    } catch (error) {
      certificate = null; until = null; domain = null;
      issue = error?.code === 'checkout_domain_dns_changed' ? 'dns_target_mismatch'
        : error?.code === 'checkout_domain_binding_changed' || error?.code === 'checkout_domain_unrelated' ? 'binding_changed'
        : nativeWriteStarted || saved.registration_started_at || (await savedForStore(row))?.registration_started_at ? 'registration_unknown' : 'verification_unavailable';
    }
    await transaction(async client => {
      const fresh = await current(session, row, client, true);
      const latest = await savedForStore(fresh, client); sameDomain(latest, row, target);
      if (latest.verification_nonce !== nonce || latest.disabled_at) changed();
      if (!issue) until = deadline(fresh, session.user, until);
      if (domain) renderDomain(domain, latest);
      const updated = await client.query(`UPDATE mulch_checkout_domains SET state=$3,issue=$4,
        provider_domain_id=COALESCE(provider_domain_id,$5),verification_nonce=NULL,last_checked_at=clock_timestamp(),
        verified_until=$6,ssl_not_before=$7,ssl_not_after=$8,ssl_fingerprint=$9,updated_at=clock_timestamp()
        WHERE id=$1 AND verification_nonce=$2 AND disabled_at IS NULL RETURNING id`,
      [saved.id, nonce, issue ? 'blocked' : 'verified', issue, domain?.id || null, issue ? null : new Date(until),
        certificate ? new Date(certificate.notBefore) : null, certificate ? new Date(certificate.notAfter) : null, certificate?.fingerprint || null]);
      if (updated.rows.length !== 1) changed();
      await current(session, row, client);
    });
    if (freeCapacityBlocked) fail('checkout_domain_free_capacity_exhausted', 'Included/free domain capacity could not authorize another hostname. No native add was attempted and no paid overage is authorized.', 409);
    return status(session, row);
  }
  async function disable(session, row, input) {
    object(input, ['confirmed'], ['confirmed']); if (input.confirmed !== true) fail('invalid_input', 'Explicit disable confirmation is required.');
    await ready();
    await transaction(async client => {
      await current(session, row, client, true); const saved = await savedForStore(row, client); if (!saved) notFound();
      await client.query(`UPDATE mulch_checkout_domains SET state='disabled',issue='disabled',disabled_at=COALESCE(disabled_at,clock_timestamp()),
        verified_until=NULL,verification_nonce=NULL,updated_at=clock_timestamp() WHERE store_id=$1`, [row.id]);
      await current(session, row, client);
    });
    return status(session, row);
  }
  function requestHost(req) {
    const raw = req.headers?.host;
    if (typeof raw !== 'string' || !/^[a-zA-Z0-9.-]+(?::443)?$/.test(raw)) notFound();
    try { return checkoutDomainHostname(raw.replace(/:443$/, '')); } catch { notFound(); }
  }
  async function resolveHost(hostname) {
    await ready(); hostname = checkoutDomainHostname(hostname);
    const saved = copy((await pool.query('SELECT * FROM mulch_checkout_domains WHERE hostname=$1', [hostname])).rows[0]);
    if (!healthy(saved, configured) || saved.hostname !== hostname || saved.canonical_target !== target
      || saved.render_service_id !== CHECKOUT_DOMAIN_RENDER_SERVICE || saved.render_owner_id !== CHECKOUT_DOMAIN_RENDER_OWNER) notFound();
    if (typeof entitlements?.access !== 'function') unavailable();
    // A durable verified owner, never a forged session/client-selected store ID.
    const user = (await pool.query(`SELECT id,email FROM mulch_users WHERE id=$1 AND auth_provider='email'
      AND email_verified_at IS NOT NULL`, [saved.owner_id])).rows[0];
    if (!user || user.id !== saved.owner_id || typeof user.email !== 'string') notFound();
    if ((await entitlements.access(user))?.hasAccess !== true) fail('subscription_required', 'Current store owner access is required.', 402);
    const row = await models.storeRow(user.id, saved.store_id);
    sameDomain(saved, row, target); if (row.consent !== true) notFound();
    deadline(row, user, time(saved.verified_until));
    const latest = copy((await pool.query('SELECT * FROM mulch_checkout_domains WHERE hostname=$1', [hostname])).rows[0]);
    if (!healthy(latest, configured) || latest.id !== saved.id || latest.provider_domain_id !== saved.provider_domain_id
      || latest.challenge !== saved.challenge) notFound();
    sameDomain(latest, row, target);
    const verifiedUser = (await pool.query(`SELECT id,email FROM mulch_users WHERE id=$1 AND auth_provider='email'
      AND email_verified_at IS NOT NULL`, [saved.owner_id])).rows[0];
    if (verifiedUser?.id !== user.id || verifiedUser.email !== user.email) notFound();
    const finalRow = await models.storeRow(user.id, saved.store_id);
    sameStore(finalRow, row); sameDomain(latest, finalRow, target); deadline(finalRow, verifiedUser, time(latest.verified_until));
    // Do not expose owner/account information in the public projection.
    return Object.freeze({ id: saved.id, hostname, storeId: row.id, ownerId: row.owner_id,
      shopDomain: row.shop_domain, verifiedUntil: iso(latest.verified_until) });
  }
  async function guardHost(req, url) {
    const host = requestHost(req);
    if (host === appHost) return Object.freeze({ custom: false });
    // The canonical routing target is not a second merchant/customer origin.
    // Keep Render's health check available without exposing merchant namespaces.
    if (host === target) {
      if (req.method === 'GET' && url.pathname === '/healthz' && !url.search) return Object.freeze({ custom: false });
      notFound();
    }
    const binding = await resolveHost(host);
    if (url.pathname === APPLE_PAY_ASSOCIATION_PATH) {
      if (req.method !== 'GET' || url.search || !applePayDomainAssociation(settings)) notFound();
      return Object.freeze({ custom: true, binding });
    }
    if (!publicCheckoutDomainPath(url.pathname) && !checkoutDomainAssetPath(url.pathname)) notFound();
    const pageStore = new RegExp(`^/checkout/store/(${UUID_PATH})$`, 'i').exec(url.pathname);
    if (pageStore && pageStore[1].toLowerCase() !== binding.storeId) notFound();
    const portalMatch = PORTAL_ENTRY.exec(url.pathname);
    if (portalMatch) {
      if (req.method && req.method !== 'GET') notFound();
      if (portalMatch[1] && portalMatch[1].toLowerCase() !== binding.storeId) notFound();
    }
    if ((SUBSCRIPTION_ENTRY.test(url.pathname) || OFFER_ENTRY.test(url.pathname)) && req.method && req.method !== 'GET') notFound();
    if (url.search) fail('invalid_input', 'Custom checkout routes accept no query parameters.');
    return Object.freeze({ custom: true, binding });
  }
  const capabilityHash = token => createHash('sha256').update(token).digest('hex');
  async function buyerConsent(id, token, binding, client = pool) {
    const receipt = (await client.query('SELECT * FROM mulch_checkout_domain_buyer_consents WHERE checkout_id=$1', [id])).rows[0];
    if (!receipt || receipt.domain_id !== binding.id || receipt.store_id !== binding.storeId || receipt.owner_id !== binding.ownerId
      || receipt.shop_domain !== binding.shopDomain || receipt.policy_version !== CHECKOUT_DOMAIN_BUYER_POLICY
      || receipt.capability_hash !== capabilityHash(token)) {
      fail('buyer_consent_required', 'A genuine checkout capability and the original domain-specific buyer consent are required.', 409);
    }
  }
  async function handle(req, res, url, context = {}) {
    const match = PROTECTED.exec(url.pathname);
    if (match) {
      if (url.search) fail('invalid_input', 'Checkout domain management accepts no query parameters.');
      const host = requestHost(req); if (host !== appHost) notFound();
      if (!context.session?.user || !context.row || context.row.id !== match[1].toLowerCase()) notFound();
      if (req.method === 'POST' && req.headers.origin !== settings.APP_ORIGIN) {
        fail('csrf_invalid', 'Domain management mutations require the exact canonical merchant origin.', 403);
      }
      const [, , action] = match; let result;
      if (req.method === 'GET' && !action) result = await status(context.session, context.row);
      else if (req.method === 'POST' && action === 'claim') result = await claim(context.session, context.row, await readBody(req));
      else if (req.method === 'POST' && action === 'provision') result = await provision(context.session, context.row, await readBody(req));
      else if (req.method === 'POST' && action === 'verify') result = await verify(context.session, context.row, await readBody(req));
      else if (req.method === 'POST' && action === 'disable') result = await disable(context.session, context.row, await readBody(req));
      else notFound();
      send(res, req.method === 'POST' && action === 'claim' ? 201 : 200, result); return true;
    }
    if (url.pathname === APPLE_PAY_ASSOCIATION_PATH) {
      const association = applePayDomainAssociation(settings);
      if (req.method !== 'GET' || url.search || !association) notFound();
      await resolveHost(requestHost(req));
      const body = Buffer.from(association, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'public, max-age=300',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer'
      });
      res.end(body); return true;
    }
    if (!publicCheckoutDomainPath(url.pathname)) return false;
    if (url.search) fail('invalid_input', 'Custom checkout routes accept no query parameters.');
    const binding = await resolveHost(requestHost(req));
    if (HANDOFF_PAGE(url.pathname)) {
      if (req.method !== 'GET') notFound();
      const portalMatch = PORTAL_ENTRY.exec(url.pathname);
      if (portalMatch && portalMatch[1] && portalMatch[1].toLowerCase() !== binding.storeId) notFound();
      const targetPath = portalMatch ? `/customer-portal/${binding.storeId}` : url.pathname;
      res.writeHead(303, { Location: `${settings.APP_ORIGIN}${targetPath}`, 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
      res.end(); return true;
    }
    if (url.pathname === '/checkout' && req.method === 'GET') {
      res.writeHead(303, { Location: `/checkout/store/${binding.storeId}`, 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
      res.end(); return true;
    }
    if (PUBLIC_PAGE.test(url.pathname)) {
      await guardHost(req, url); if (req.method !== 'GET') notFound();
      return false; // Parent serves the existing shopper SPA, not a draft editor.
    }
    if (!shopperCheckout?.configured || !['storeInfo', 'rateLimit', 'create', 'authorize', 'get', 'pay'].every(key => typeof shopperCheckout[key] === 'function')) {
      fail('shopper_checkout_unavailable', 'The exact-store shopper checkout runtime is not configured. Domain verification does not activate payments.', 503);
    }
    const peer = req.socket?.remoteAddress || 'unknown';
    await shopperCheckout.rateLimit(`domain:${binding.id}:peer:${peer}`, req.method === 'POST' ? 30 : 120, 60);
    if (req.method === 'POST' && req.headers.origin !== `https://${binding.hostname}`) fail('csrf_invalid', 'Custom checkout mutations require the exact verified HTTPS origin.', 403);
    if (url.pathname === '/api/checkout-domain/store' && req.method === 'GET') {
      const result = await shopperCheckout.storeInfo(binding.storeId); await resolveHost(binding.hostname);
      send(res, 200, { ...result, ...(settings.MULCH_EXPRESS_WALLETS_VERIFIED === 'yes' ? { expressWalletsEnabled: true } : {}),
        storeId: binding.storeId, hostname: binding.hostname, buyerPolicyVersion: CHECKOUT_DOMAIN_BUYER_POLICY }); return true;
    }
    const token = req.headers['x-mulch-checkout-token'];
    if (url.pathname === '/api/checkout-domain/checkouts' && req.method === 'POST') {
      const input = await readBody(req); object(input, ['checkout', 'consent'], ['checkout', 'consent']);
      object(input.consent, ['accepted', 'policyVersion'], ['accepted', 'policyVersion']);
      if (input.consent.accepted !== true || input.consent.policyVersion !== CHECKOUT_DOMAIN_BUYER_POLICY) {
        fail('buyer_consent_required', 'Explicit current buyer checkout consent is required.', 409);
      }
      // Do not accept store, owner, account or fee overrides. Native create
      // independently validates the complete cart and exact paid-store binding.
      await resolveHost(binding.hostname);
      const created = await shopperCheckout.create(binding.storeId, input.checkout);
      const authorized = await shopperCheckout.authorize(created.id, created.token);
      if (authorized.store_id !== binding.storeId || authorized.owner_id !== binding.ownerId || authorized.shop_domain !== binding.shopDomain) notFound();
      await resolveHost(binding.hostname);
      await transaction(async client => {
        // The durable verified mapping is checked by SQL again at receipt insert.
        await client.query(`INSERT INTO mulch_checkout_domain_buyer_consents
          (checkout_id,domain_id,store_id,owner_id,shop_domain,policy_version,capability_hash)
          SELECT $1,id,store_id,owner_id,shop_domain,$6,$7 FROM mulch_checkout_domains
          WHERE id=$2 AND store_id=$3 AND owner_id=$4 AND shop_domain=$5 AND state='verified'
            AND disabled_at IS NULL AND verified_until>clock_timestamp()
          ON CONFLICT(checkout_id) DO NOTHING`,
        [created.id, binding.id, binding.storeId, binding.ownerId, binding.shopDomain, CHECKOUT_DOMAIN_BUYER_POLICY, capabilityHash(created.token)]);
        await buyerConsent(created.id, created.token, binding, client);
      });
      send(res, 201, { checkout: shopperSummary(created, authorized, settings), token: created.token,
        checkoutUrl: `https://${binding.hostname}/checkout/shopper/${created.id}#token=${created.token}` }); return true;
    }
    const checkout = new RegExp(`^/api/checkout-domain/checkouts/(${UUID_PATH})(/pay)?$`, 'i').exec(url.pathname);
    if (!checkout || typeof token !== 'string' || (checkout[2] ? req.method !== 'POST' : req.method !== 'GET')) notFound();
    const id = uuid(checkout[1].toLowerCase());
    await shopperCheckout.rateLimit(`domain:${binding.id}:checkout:${id}`, checkout[2] ? 10 : 60, 60);
    const authorized = await shopperCheckout.authorize(id, token);
    if (authorized.store_id !== binding.storeId || authorized.owner_id !== binding.ownerId || authorized.shop_domain !== binding.shopDomain) notFound();
    await buyerConsent(id, token, binding);
    await resolveHost(binding.hostname);
    let result;
    if (checkout[2]) {
      const input = await readBody(req); object(input, ['confirmationToken'], ['confirmationToken']);
      result = await shopperCheckout.pay(id, token, input);
    } else result = await shopperCheckout.get(id, token);
    await resolveHost(binding.hostname);
    send(res, 200, shopperResult(result, authorized, settings)); return true;
  }
  return Object.freeze({ configured, handle, guardHost, resolveHost, status, claim, provision, verify, disable,
    schemaReady: () => checkoutDomainsSchemaReady(pool), provisioningSchemaReady: () => checkoutDomainProvisioningSchemaReady(pool) });
}
