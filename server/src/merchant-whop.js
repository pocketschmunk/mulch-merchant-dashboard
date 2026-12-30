import { isDeepStrictEqual } from 'node:util';
import { AppError, fail, uuid } from './security.js';

export const MERCHANT_WHOP_PARENT = 'biz_9mMz04b8KEJcd7';
export const MERCHANT_WHOP_BASE = 'https://api.whop.com/api/v1';
const ACCOUNT = /^biz_[A-Za-z0-9]{1,100}$/;
const COUNTRY = /^[A-Z]{2}$/;
const STATES = new Set(['not_started', 'pending', 'processing', 'action_required', 'manual_review', 'approved', 'rejected']);
const ACTIONS = new Set(['deposit_funds', 'review_held_payments', 'submit_information_request', 'update_automatic_withdrawal_method',
  'reauthorize_payout_methods', 'update_payout_method', 'update_payout_profile', 'card_usage_review', 'verify_identity',
  'scale_account_setup', 'sign_formation_documents', 'configure_tax_remitter', 'add_vat_registration', 'confirm_tax_details',
  'accept_payout_terms', 'enable_two_factor_authentication', 'respond_to_abuse_report']);
const CAPABILITIES = new Set(['accept_card_payments', 'standard_payout', 'instant_payout', 'transfer', 'card_issuing',
  'accept_bank_payments', 'accept_bnpl_payments', 'bank_deposit', 'crypto_deposit', 'crypto_payout', 'card_deposit', 'run_ads']);
const TAX_REMITTERS = new Set(['whop', 'self', 'none']);
const TAX_TYPES = new Set(['exclusive', 'inclusive']);
const US_STATES = new Set(['AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA', 'KS',
  'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR',
  'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY']);
const invalid = () => fail('merchant_whop_evidence_invalid', 'Whop did not confirm the permanent merchant account identity.', 409);
const badTax = () => fail('invalid_input', 'Provide a valid Whop tax remittance mode (whop, self or none) and allowed tax fields only.');
const country = value => typeof value === 'string' && /^[a-z]{2}$/i.test(value) ? value.toUpperCase() : null;
const bounded = (value, max = 100) => Array.isArray(value) && value.length <= max;
const cleanLine = (value, max, required = false) => {
  if (value === undefined || value === null) { if (required) badTax(); return undefined; }
  if (typeof value !== 'string') badTax();
  const trimmed = value.trim();
  if ((required && !trimmed) || trimmed.length > max || /[\p{Cc}\p{Cf}]/u.test(trimmed)) badTax();
  return trimmed || undefined;
};

/** Only the dedicated new Account API key is considered. No billing/sandbox fallback. */
export function merchantWhopConfiguration(env = {}) {
  let origin = null;
  try {
    const raw = env.APP_ORIGIN;
    if (typeof raw !== 'string' || raw.length > 253 || /[\s\\\p{Cc}\p{Cf}]/u.test(raw)) throw new Error();
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.origin !== raw || url.username || url.password || url.port
      || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/.test(url.hostname)
      || url.hostname.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
      || /(?:^|\.)(?:localhost|sandbox)(?:\.|$)/.test(url.hostname)) throw new Error();
    origin = raw;
  } catch { /* An invalid trusted origin disables all native operations. */ }
  const apiKey = env.MULCH_MERCHANT_WHOP_API_KEY;
  const accountId = env.MULCH_MERCHANT_WHOP_PARENT_ACCOUNT_ID;
  const configured = env.MULCH_MERCHANT_WHOP_ONBOARDING_ENABLED === 'yes' && accountId === MERCHANT_WHOP_PARENT
    && typeof apiKey === 'string' && apiKey.length >= 16 && apiKey.length <= 4096 && !/[\s\p{Cc}\p{Cf}]/u.test(apiKey) && !!origin;
  return Object.freeze({ configured: Boolean(configured), accountId, apiKey, origin });
}

export function merchantCreateBody(binding) {
  uuid(binding?.store_id);
  if (binding.parent_account_id !== MERCHANT_WHOP_PARENT || binding.external_id !== `mulch-store:${binding.store_id}`
    || typeof binding.email !== 'string' || binding.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(binding.email)
    || /[\p{Cc}\p{Cf}]/u.test(binding.email) || !COUNTRY.test(binding.country || '')) invalid();
  return { email: binding.email, title: `Mulch ${binding.store_id.slice(0, 8)}`, country: binding.country,
    external_id: binding.external_id, metadata: { mulch_store_id: binding.store_id }, send_customer_emails: false };
}
export function merchantTaxUpdateBody(input) {
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype) badTax();
  const allowedKeys = new Set(['tax_remitted_by', 'tax_type', 'tax_collection_enabled_states', 'business_address']);
  for (const key of Object.keys(input)) if (!allowedKeys.has(key)) badTax();
  if (!TAX_REMITTERS.has(input.tax_remitted_by)) badTax();
  const body = { tax_remitted_by: input.tax_remitted_by };
  if (input.tax_type !== undefined) {
    if (!TAX_TYPES.has(input.tax_type)) badTax();
    body.tax_type = input.tax_type;
  }
  if (input.tax_collection_enabled_states !== undefined) {
    if (input.tax_remitted_by !== 'self' || !Array.isArray(input.tax_collection_enabled_states)
      || input.tax_collection_enabled_states.length < 1 || input.tax_collection_enabled_states.length > US_STATES.size
      || input.tax_collection_enabled_states.some(code => typeof code !== 'string' || !US_STATES.has(code))
      || new Set(input.tax_collection_enabled_states).size !== input.tax_collection_enabled_states.length) badTax();
    body.tax_collection_enabled_states = [...input.tax_collection_enabled_states].sort();
  }
  if (input.business_address !== undefined) {
    if (input.tax_remitted_by !== 'self' || !input.business_address || typeof input.business_address !== 'object'
      || Object.getPrototypeOf(input.business_address) !== Object.prototype) badTax();
    const addressKeys = new Set(['country', 'line1', 'line2', 'city', 'state', 'postal_code']);
    for (const key of Object.keys(input.business_address)) if (!addressKeys.has(key)) badTax();
    if (!COUNTRY.test(input.business_address.country || '')) badTax();
    const address = { country: input.business_address.country, line1: cleanLine(input.business_address.line1, 200, true) };
    for (const [key, max] of [['line2', 200], ['city', 100], ['state', 100], ['postal_code', 40]]) {
      const normalized = cleanLine(input.business_address[key], max, false);
      if (normalized !== undefined) address[key] = normalized;
    }
    body.business_address = address;
  }
  return body;
}
export function validateMerchantRoot(value) {
  if (value?.id !== MERCHANT_WHOP_PARENT || value.parent_account !== null) invalid();
  if (value.status !== 'active' || !country(value.country))
    fail('merchant_whop_provider_unavailable', 'Whop parent account is inactive or its evidence is incomplete.', 503);
  return true;
}
export function validateMerchantAccount(value, binding, { creation = false } = {}) {
  merchantCreateBody(binding);
  if (!ACCOUNT.test(value?.id || '') || value.id === MERCHANT_WHOP_PARENT
    || (binding.account_id != null && value.id !== binding.account_id)
    || value.parent_account?.id !== binding.parent_account_id || value.external_id !== binding.external_id
    || (Object.hasOwn(value, 'email') && value.email !== binding.email)
    || country(value.country) !== binding.country) invalid();
  // Native writes may return status:null. Approval is evaluated only from GET.
  if (!['active', 'suspended'].includes(value.status) && !(creation && value.status === null))
    fail('merchant_whop_provider_unavailable', 'Whop account status evidence is incomplete.', 503);
  return value.id;
}

/** Only exact production Whop hosted portals, never provider profile/session URLs. */
export function merchantWhopLink(value, now = Date.now()) {
  try {
    const raw = value?.url;
    if (typeof raw !== 'string' || raw.length > 2048 || /[\s\\\p{Cc}\p{Cf}]/u.test(raw)
      || !/^https:\/\/whop\.com(?:\/|\?|$)/.test(raw)) throw new Error();
    const url = new URL(raw);
    if (url.origin !== 'https://whop.com' || url.username || url.password || url.port || url.hash) throw new Error();
    const decoded = decodeURIComponent(url.pathname + url.search);
    if (/[\\\p{Cc}\p{Cf}]/u.test(decoded)) throw new Error();
    const expiry = value.expires_at;
    if (typeof expiry !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(expiry)
      || !Number.isFinite(Date.parse(expiry)) || Date.parse(expiry) <= now) throw new Error();
    return { url: url.href, expiresAt: new Date(expiry).toISOString() };
  } catch { fail('merchant_whop_link_invalid', 'Whop did not return an unexpired production hosted portal.', 502); }
}

/** Sanitized scalar facts only; never retain names, documents, owner IDs or raw profiles. */
export function merchantEvidence(account, profiles, binding) {
  validateMerchantAccount(account, binding);
  if (!binding.account_id || account.id !== binding.account_id || !bounded(profiles, 250)) invalid();
  const seen = new Set();
  const summaries = {};
  for (const kind of ['individual', 'business']) {
    const summary = account.verification?.[kind];
    summaries[kind] = summary === null ? null : STATES.has(summary?.status) ? summary.status : 'unknown';
  }
  const facts = profiles.map(profile => {
    if (!/^idpf_[A-Za-z0-9]{1,100}$/.test(profile?.id || '') || seen.has(profile.id)
      || !bounded(profile.account_ids) || !profile.account_ids.includes(binding.account_id)
      || profile.account_ids.some(id => !ACCOUNT.test(id)) || !['individual', 'business'].includes(profile.kind)) invalid();
    seen.add(profile.id);
    const documentsComplete = value => bounded(value) && value.every(item => item?.status === 'submitted');
    const ownersComplete = bounded(profile.owners) && profile.owners.every(owner =>
      /^own_[A-Za-z0-9]{1,100}$/.test(owner?.id || '') && owner.status === 'approved'
      && documentsComplete(owner.required_documents) && bounded(owner.rejected_checks) && owner.rejected_checks.length === 0);
    const informationComplete = bounded(profile.requested_information) && profile.requested_information.every(item => item?.optional === true);
    const individualChecks = (!Object.hasOwn(profile, 'identity_document') || profile.identity_document === null || profile.identity_document?.status === 'approved')
      && (!Object.hasOwn(profile, 'selfie') || profile.selfie === null || profile.selfie?.status === 'approved')
      && (!Object.hasOwn(profile, 'required_documents') || documentsComplete(profile.required_documents));
    return { kind: profile.kind, country: country(profile.country), approved: profile.status === 'approved'
      && ownersComplete && informationComplete && individualChecks && summaries[profile.kind] === 'approved' };
  });
  const identityApproved = facts.length > 0 && facts.every(item => item.approved)
    && Object.entries(summaries).every(([kind, status]) => status === null ? !facts.some(item => item.kind === kind)
      : status === 'approved' && facts.some(item => item.kind === kind));
  const businesses = facts.filter(item => item.kind === 'business');
  const relevant = businesses.length ? businesses : facts.filter(item => item.kind === 'individual');
  // Account.country is a creation declaration, NOT proof of business/individual country.
  const countryVerified = relevant.length > 0 && relevant.every(item => item.approved && item.country === binding.country);
  const actionsPresent = bounded(account.required_actions);
  const actions = actionsPresent ? account.required_actions.map(item => ({
    action: ACTIONS.has(item?.action) ? item.action : 'provider_action_unresolved',
    status: ['required', 'pending'].includes(item?.status) ? item.status : 'unknown',
    blocks_card: !bounded(item?.blocked_capabilities, 25) || item.blocked_capabilities.some(code => !CAPABILITIES.has(code) || code === 'accept_card_payments')
  })) : [];
  const controls = account.payment_controls;
  const controlsPresent = !!controls && bounded(controls.restricted_payment_methods)
    && controls.restricted_payment_methods.every(method => typeof method === 'string' && method.length <= 100);
  const morPresent = Object.hasOwn(account, 'merchant_of_record') && [null, 'whop', 'account', 'pending'].includes(account.merchant_of_record);
  const tax = account.tax && typeof account.tax === 'object' && !Array.isArray(account.tax) ? account.tax : null;
  const rawRemitter = Object.hasOwn(account, 'tax_remitted_by') ? account.tax_remitted_by
    : tax && Object.hasOwn(tax, 'remitted_by') ? tax.remitted_by : undefined;
  const taxRemitterPresent = rawRemitter === null || TAX_REMITTERS.has(rawRemitter);
  const taxRemittedBy = TAX_REMITTERS.has(rawRemitter) ? rawRemitter : null;
  const rawTaxType = Object.hasOwn(account, 'tax_type') ? account.tax_type : tax?.price_behavior;
  const taxPriceBehavior = TAX_TYPES.has(rawTaxType) ? rawTaxType : null;
  const rawTaxStates = Object.hasOwn(account, 'tax_collection_enabled_states')
    ? account.tax_collection_enabled_states : tax?.collection_enabled_states;
  const taxStatesCount = bounded(rawTaxStates, 60)
    && rawTaxStates.every(code => typeof code === 'string' && US_STATES.has(code))
    ? rawTaxStates.length : 0;
  return { version: 1, verifications_complete: true, identity_approved: identityApproved, registered_country_verified: countryVerified,
    account_active: account.status === 'active', account_country_matches: country(account.country) === binding.country,
    verification_approved: account.status === 'active' && identityApproved && countryVerified,
    required_actions_present: actionsPresent, required_actions: actions,
    card_capability: ['active', 'inactive', 'pending'].includes(account.capabilities?.accept_card_payments) ? account.capabilities.accept_card_payments : 'unknown',
    payment_controls_present: controlsPresent, card_restricted: controlsPresent && controls.restricted_payment_methods.some(method => method.startsWith('card_')),
    merchant_of_record_present: morPresent, merchant_of_record_pending: account.merchant_of_record === 'pending',
    // Whop's explicit null means non-switchable Whop MOR, not missing evidence.
    // Missing, undefined, unknown and pending values still normalize to unknown.
    merchant_of_record: morPresent && account.merchant_of_record === null ? 'whop'
      : ['account', 'whop'].includes(account.merchant_of_record) ? account.merchant_of_record : null,
    tax_remitted_by_present: taxRemitterPresent, tax_remitted_by: taxRemittedBy,
    tax_price_behavior: taxPriceBehavior, tax_collection_states_count: taxStatesCount };
}

function withAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
async function responseText(res, signal) {
  if (!res.body) throw new Error();
  const reader = res.body.getReader(); const chunks = []; let size = 0, complete = false;
  try {
    while (true) {
      const { done, value } = await withAbort(reader.read(), signal);
      if (done) { complete = true; return Buffer.concat(chunks).toString('utf8'); }
      size += value.byteLength;
      if (size > 262144) throw new Error();
      chunks.push(Buffer.from(value));
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch { /* Bounded cancelled stream. */ }
  }
}

/** Account API key: company:create_child, company:update and read permissions, including identity:read.
 * Current Accounts 2026-12-01, Verifications 2026-11-30; Legacy-only links 2026-11-25.
 * Construction is inert. The caller must authorize each explicit service action.
 */
export function createMerchantWhop(config, fetcher = globalThis.fetch) {
  const settings = Object.freeze({ ...config });
  const checked = merchantWhopConfiguration({ APP_ORIGIN: settings.origin,
    MULCH_MERCHANT_WHOP_ONBOARDING_ENABLED: settings.configured === true ? 'yes' : '',
    MULCH_MERCHANT_WHOP_PARENT_ACCOUNT_ID: settings.accountId, MULCH_MERCHANT_WHOP_API_KEY: settings.apiKey });
  function ready() { if (!checked.configured) fail('merchant_whop_unconfigured', 'Merchant Whop onboarding is not configured.', 503); }
  async function request(method, path, body, idempotency, deadline) {
    ready();
    const allowed = (method === 'GET' && (/^\/accounts\/(?:me|biz_[A-Za-z0-9]{1,100})$/.test(path)
      || /^\/verifications\?account_id=biz_[A-Za-z0-9]{1,100}&first=25(?:&after=[A-Za-z0-9%_.~-]{1,600})?$/.test(path)))
      || (method === 'POST' && ['/accounts', '/account_links'].includes(path))
      || (method === 'PATCH' && /^\/accounts\/biz_[A-Za-z0-9]{1,100}$/.test(path));
    if (!allowed) throw new TypeError('Unexpected merchant API operation.');
    if (!Number.isFinite(deadline) || deadline <= Date.now()) fail('merchant_whop_provider_unavailable', 'The merchant request deadline expired. The intent is retained.', 503);
    const signal = AbortSignal.timeout(Math.max(1, Math.min(10000, Math.floor(deadline - Date.now()))));
    const version = path === '/account_links' ? '2026-11-25' : path.startsWith('/verifications?') ? '2026-11-30' : '2026-12-01';
    try {
      const res = await withAbort(fetcher(MERCHANT_WHOP_BASE + path, { method, redirect: 'error', signal,
        headers: { Authorization: `Bearer ${settings.apiKey}`, Accept: 'application/json', 'Api-Version-Date': version,
          ...(body ? { 'Content-Type': 'application/json' } : {}), ...(idempotency ? { 'Idempotency-Key': idempotency } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) }), signal);
      if (res.redirected || (res.status >= 300 && res.status < 400)) throw new Error();
      if (!res.ok) {
        void res.body?.cancel().catch(() => {});
        fail(res.status === 409 ? 'merchant_whop_provider_conflict' : 'merchant_whop_provider_rejected',
          res.status === 409 ? 'Whop rejected the permanent merchant mapping. It will not be reassigned.' : 'Whop rejected the merchant request. The intent is retained.',
          res.status === 409 ? 409 : res.status === 429 || res.status >= 500 ? 503 : 502);
      }
      return JSON.parse(await responseText(res, signal));
    } catch (error) {
      if (error instanceof AppError) throw error;
      fail('merchant_whop_provider_unavailable', 'Whop is unavailable. Retry only the retained merchant intent.', 503);
    }
  }
  async function root(deadline) { const value = await request('GET', '/accounts/me', null, null, deadline); validateMerchantRoot(value); return value; }
  async function create(binding, deadline) {
    ready(); const body = merchantCreateBody(binding);
    if (!isDeepStrictEqual(binding.create_request, body) || binding.idempotency_key !== `mulch-merchant-whop-v1:${binding.store_id}` || !binding.create_started_at) invalid();
    const value = await request('POST', '/accounts', body, binding.idempotency_key, deadline);
    validateMerchantAccount(value, binding, { creation: true }); return value;
  }
  function bound(binding) { if (!ACCOUNT.test(binding?.account_id || '') || binding.account_id === MERCHANT_WHOP_PARENT) invalid(); merchantCreateBody(binding); }
  async function account(binding, deadline) {
    ready(); bound(binding);
    const value = await request('GET', `/accounts/${binding.account_id}`, null, null, deadline); validateMerchantAccount(value, binding); return value;
  }
  async function updateTax(binding, input, deadline) {
    ready(); bound(binding);
    const body = merchantTaxUpdateBody(input);
    const value = await request('PATCH', `/accounts/${binding.account_id}`, body, null, deadline);
    validateMerchantAccount(value, binding, { creation: true });
    return value;
  }
  async function verifications(binding, deadline) {
    ready(); bound(binding); const result = [], cursors = new Set(); let after;
    for (let page = 0; page < 10; page++) {
      const encoded = after ? encodeURIComponent(after).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`) : '';
      const value = await request('GET', `/verifications?account_id=${binding.account_id}&first=25${after ? `&after=${encoded}` : ''}`, null, null, deadline);
      if (!bounded(value?.data, 25) || typeof value.page_info?.has_next_page !== 'boolean')
        fail('merchant_whop_provider_unavailable', 'Whop verification pagination is incomplete.', 503);
      result.push(...value.data);
      if (value.page_info.has_next_page === false) return result;
      after = value.page_info.end_cursor;
      if (typeof after !== 'string' || !after || after.length > 200 || /[\s\p{Cc}\p{Cf}]/u.test(after) || cursors.has(after))
        fail('merchant_whop_provider_unavailable', 'Whop verification pagination is incomplete.', 503);
      cursors.add(after);
    }
    fail('merchant_whop_provider_unavailable', 'Whop verification pagination exceeds the bounded read.', 503);
  }
  async function link(binding, nonce, useCase, deadline) {
    ready(); bound(binding); uuid(binding.store_id);
    if (!['account_onboarding', 'payouts_portal'].includes(useCase) || !/^[A-Za-z0-9_-]{43}$/.test(nonce || '')
      || binding.app_origin !== settings.origin) invalid();
    const route = `${settings.origin}/api/stores/${binding.store_id}/merchant-onboarding`;
    return merchantWhopLink(await request('POST', '/account_links', { account_id: binding.account_id, use_case: useCase,
      return_url: `${route}/return?state=${nonce}`, refresh_url: `${route}/refresh?state=${nonce}` }, null, deadline));
  }
  return Object.freeze({ root, create, account, updateTax, verifications, link });
}
