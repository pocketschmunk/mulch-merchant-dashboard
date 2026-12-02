import { isDeepStrictEqual } from 'node:util';
import { AppError, fail, uuid } from './security.js';
import { SANDBOX_WHOP_BASE, SANDBOX_ORIGIN, sandboxCustomerEnabled, sandboxWhopConfiguration } from './sandbox-whop.js';

export const SANDBOX_MERCHANT_ROOT = 'biz_ErfFBxmtTYn871';
export const SANDBOX_MERCHANT_SHOP = 'mulch-integration-test.myshopify.com';
export const SANDBOX_MERCHANT_SHOP_ID = 'gid://shopify/Shop/84411351291';
export const SANDBOX_MERCHANT_OWNER = 'main@mulchcheckout.com';
export const SANDBOX_MERCHANT_VERSION = '2026-11-30';
const ACCOUNT = /^biz_[A-Za-z0-9]{1,100}$/;
const STATES = new Set(['not_started', 'pending', 'processing', 'action_required', 'manual_review', 'approved', 'rejected']);
const ACTIONS = new Set(['deposit_funds','review_held_payments','submit_information_request','update_automatic_withdrawal_method','reauthorize_payout_methods','update_payout_method','update_payout_profile','card_usage_review','verify_identity','scale_account_setup','sign_formation_documents','configure_tax_remitter','add_vat_registration','confirm_tax_details','accept_payout_terms','enable_two_factor_authentication','respond_to_abuse_report']);
const CAPABILITIES = new Set(['accept_card_payments','standard_payout','instant_payout','transfer','card_issuing','accept_bank_payments','accept_bnpl_payments','bank_deposit','crypto_deposit','crypto_payout','card_deposit','run_ads']);
const LIMIT = 262144;
const invalid = () => fail('sandbox_merchant_evidence_invalid', 'Whop did not confirm the exact sandbox merchant binding and complete evidence.', 409);
export function sandboxMerchantConfiguration(env = {}) {
  const shared = sandboxWhopConfiguration(env);
  return Object.freeze({ configured: env.MULCH_SANDBOX_MERCHANT_ONBOARDING_ENABLED === 'yes'
    && sandboxCustomerEnabled(env) && shared.configured === true && shared.accountId === SANDBOX_MERCHANT_ROOT,
    accountId: shared.accountId, apiKey: shared.apiKey });
}
export function merchantCreateBody(binding) {
  uuid(binding?.store_id);
  if (binding.parent_account_id !== SANDBOX_MERCHANT_ROOT || binding.external_id !== `mulch-store:${binding.store_id}`
    || binding.email !== SANDBOX_MERCHANT_OWNER || !/^[a-z]{2}$/.test(binding.country || '')) invalid();
  return { email: binding.email, title: `Mulch ${binding.store_id.slice(0, 8)}`, country: binding.country,
    external_id: binding.external_id, metadata: { mulch_store_id: binding.store_id }, send_customer_emails: false };
}
export function validateMerchantRoot(value) {
  if (value?.id !== SANDBOX_MERCHANT_ROOT || value.status !== 'active' || value.country?.toLowerCase() !== 'us'
    || value.parent_account != null) invalid();
  return true;
}
export function validateMerchantAccount(value, binding) {
  if (!ACCOUNT.test(value?.id || '') || value.id === SANDBOX_MERCHANT_ROOT || value.id === 'biz_9mMz04b8KEJcd7'
    || (binding.account_id != null && value.id !== binding.account_id)
    || value.parent_account?.id !== SANDBOX_MERCHANT_ROOT || binding.parent_account_id !== SANDBOX_MERCHANT_ROOT
    || value.external_id !== binding.external_id || binding.external_id !== `mulch-store:${binding.store_id}`
    || (Object.hasOwn(value, 'email') && value.email !== binding.email)) invalid();
  return value.id;
}
export function sandboxMerchantLink(value, now = Date.now()) {
  try {
    if (typeof value?.url !== 'string' || value.url.length > 2048 || /[\s\\\p{Cc}\p{Cf}]/u.test(value.url)) throw new Error();
    const url = new URL(value.url);
    if (url.origin !== 'https://sandbox.whop.com' || url.username || url.password || url.port || url.hash) throw new Error();
    // Explicit default ports are rejected as well, before URL normalization.
    if (!/^https:\/\/sandbox\.whop\.com(?:\/|\?|$)/.test(value.url)) throw new Error();
    if (typeof value.expires_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value.expires_at)
      || !Number.isFinite(Date.parse(value.expires_at)) || Date.parse(value.expires_at) <= now) throw new Error();
    return { url: url.href, expiresAt: new Date(value.expires_at).toISOString() };
  } catch { fail('sandbox_merchant_link_invalid', 'Whop did not return an unexpired sandbox onboarding link. No alternate portal was opened.', 502); }
}

/** Sanitized facts only. Account country is configuration, never proof of identity country. */
export function merchantEvidence(account, profiles, binding) {
  validateMerchantAccount(account, binding);
  if (!Array.isArray(profiles) || profiles.length > 250) invalid();
  const seen = new Set();
  const verificationProfiles = profiles.map(profile => {
    if (!/^idpf_[A-Za-z0-9]{1,100}$/.test(profile?.id || '') || seen.has(profile.id)
      || !Array.isArray(profile.account_ids) || !profile.account_ids.includes(binding.account_id)
      || profile.account_ids.length > 100 || profile.account_ids.some(id => !ACCOUNT.test(id))
      || !['individual','business'].includes(profile.kind)) invalid();
    seen.add(profile.id);
    // Missing owners/requested_information is incomplete evidence, not approval.
    const ownersApproved = Array.isArray(profile.owners) && profile.owners.length <= 100
      && profile.owners.every(owner => owner?.status === 'approved');
    const informationComplete = Array.isArray(profile.requested_information) && profile.requested_information.length <= 100
      && profile.requested_information.every(item => item?.optional === true);
    return { id: profile.id, kind: profile.kind, status: STATES.has(profile.status) ? profile.status : 'unknown',
      country: typeof profile.country === 'string' && /^[a-z]{2}$/i.test(profile.country) ? profile.country.toLowerCase() : null,
      account_ids: [binding.account_id], owners_approved: ownersApproved, information_complete: informationComplete };
  });
  const summaries = {};
  for (const kind of ['individual','business']) {
    const summary = account.verification?.[kind];
    summaries[kind] = summary === null ? null : (summary && typeof summary === 'object' && STATES.has(summary.status) ? summary.status : 'unknown');
  }
  const requiredActionsPresent = Array.isArray(account.required_actions) && account.required_actions.length <= 100;
  const requiredActions = requiredActionsPresent ? account.required_actions.map(action => {
    const validBlocks = Array.isArray(action?.blocked_capabilities) && action.blocked_capabilities.length <= 25
      && action.blocked_capabilities.every(code => CAPABILITIES.has(code));
    return { action: ACTIONS.has(action?.action) ? action.action : 'provider_action_unresolved',
      status: ['required','pending'].includes(action?.status) ? action.status : 'unknown',
      blocked_capabilities: validBlocks ? [...new Set(action.blocked_capabilities)] : ['unknown'] };
  }) : [];
  const controls = account.payment_controls;
  const controlsPresent = !!controls && Array.isArray(controls.restricted_payment_methods) && controls.restricted_payment_methods.length <= 100
    && controls.restricted_payment_methods.every(method => typeof method === 'string');
  // Native Account owns this field; it is not part of AccountPaymentControls.
  const merchantOfRecord = account.merchant_of_record;
  const merchantOfRecordPresent = Object.hasOwn(account,'merchant_of_record') && [null,'whop','account','pending'].includes(merchantOfRecord);
  const cardRestricted = controlsPresent && controls.restricted_payment_methods.some(method => typeof method !== 'string' || method.startsWith('card_'));
  const cardCapability = ['active','inactive','pending'].includes(account.capabilities?.accept_card_payments) ? account.capabilities.accept_card_payments : 'unavailable';
  const accountActive = account.status === 'active';
  const countryMatches = typeof account.country === 'string' && account.country.toLowerCase() === binding.country;
  const blocksCard = requiredActions.some(action => action.action === 'provider_action_unresolved' || action.status === 'unknown'
    || action.blocked_capabilities.includes('accept_card_payments') || action.blocked_capabilities.includes('unknown'));
  const cardTestEligible = accountActive && countryMatches && cardCapability === 'active' && requiredActionsPresent && !blocksCard
    && controlsPresent && !cardRestricted && merchantOfRecordPresent && merchantOfRecord !== 'pending';
  const verificationApproved = accountActive && verificationProfiles.length > 0
    && verificationProfiles.every(profile => profile.status === 'approved' && profile.owners_approved && profile.information_complete
      && summaries[profile.kind] === 'approved')
    && Object.entries(summaries).every(([kind,status]) => status === null || (status === 'approved' && verificationProfiles.some(profile => profile.kind === kind)));
  return { version: 1, account_active: accountActive, account_country_matches: countryMatches,
    card_capability: cardCapability, card_test_eligible: cardTestEligible, verification_approved: verificationApproved,
    required_actions_present: requiredActionsPresent, required_actions: requiredActions, verification_summaries: summaries,
    verification_profiles: verificationProfiles, verifications_complete: true,
    payment_controls_present: controlsPresent, card_methods_restricted: Boolean(cardRestricted),
    merchant_of_record_present: merchantOfRecordPresent, merchant_of_record_pending: merchantOfRecord === 'pending' };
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
      size += value.byteLength; if (size > LIMIT) throw new Error(); chunks.push(Buffer.from(value));
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch { /* canceled body may still settle */ }
  }
}

/** Native account/verification API; Legacy-only account_links. No retries or production fallback. */
export function createSandboxMerchantWhop(config, fetcher = fetch) {
  const settings = Object.freeze({ configured: config?.configured, accountId: config?.accountId, apiKey: config?.apiKey });
  function ready() {
    if (settings.configured !== true || settings.accountId !== SANDBOX_MERCHANT_ROOT || typeof settings.apiKey !== 'string' || settings.apiKey.length < 16)
      fail('sandbox_merchant_unconfigured', 'The isolated sandbox merchant onboarding is not configured.', 503);
  }
  async function request(method, path, body, idempotency, deadline = Date.now() + 14000) {
    ready();
    const allowed = (method === 'GET' && (/^\/accounts\/(?:me|biz_[A-Za-z0-9]{1,100})$/.test(path)
      || /^\/verifications\?account_id=biz_[A-Za-z0-9]{1,100}&first=25(?:&after=[A-Za-z0-9%_.~-]{1,600})?$/.test(path)))
      || (method === 'POST' && ['/accounts','/account_links'].includes(path));
    if (!allowed) throw new TypeError('Unexpected sandbox merchant API operation.');
    if (!Number.isFinite(deadline) || deadline <= Date.now()) fail('sandbox_merchant_provider_unavailable', 'The sandbox merchant request deadline expired. The durable intent is retained.', 503);
    const signal = AbortSignal.timeout(Math.max(1, Math.min(10000, Math.floor(deadline - Date.now()))));
    try {
      const res = await withAbort(fetcher(SANDBOX_WHOP_BASE + path, { method, redirect: 'error', signal,
        headers: { Authorization: `Bearer ${settings.apiKey}`, Accept: 'application/json', 'Api-Version-Date': SANDBOX_MERCHANT_VERSION,
          ...(body ? { 'Content-Type': 'application/json' } : {}), ...(idempotency ? { 'Idempotency-Key': idempotency } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) }), signal);
      if (res.redirected || (res.status >= 300 && res.status < 400)) throw new Error();
      const text = await responseText(res, signal);
      // Do not parse/render provider error messages, even after redaction.
      if (!res.ok) fail(res.status === 409 ? 'sandbox_merchant_provider_conflict' : 'sandbox_merchant_provider_rejected',
        res.status === 409 ? 'Whop rejected the immutable sandbox merchant mapping. It will not be reassigned.' : 'Whop rejected the sandbox merchant request. Check sandbox permissions; the durable intent is retained.',
        res.status === 409 ? 409 : (res.status === 429 || res.status >= 500 ? 503 : 502));
      return JSON.parse(text);
    } catch (error) {
      if (error instanceof AppError) throw error;
      fail('sandbox_merchant_provider_unavailable', 'Whop sandbox is unavailable. Retry only the same durable merchant intent; no live fallback was used.', 503);
    }
  }
  async function root(deadline) { const value = await request('GET','/accounts/me',null,null,deadline); validateMerchantRoot(value); return value; }
  async function create(binding, deadline) {
    ready(); const body = merchantCreateBody(binding);
    if (!isDeepStrictEqual(binding.create_request, body) || binding.idempotency_key !== `mulch-sandbox-merchant-v1:${binding.store_id}` || !binding.create_started_at) invalid();
    const value = await request('POST','/accounts',body,binding.idempotency_key,deadline);
    validateMerchantAccount(value,binding); return value;
  }
  async function account(binding, deadline) {
    ready(); if (!ACCOUNT.test(binding?.account_id || '') || binding.account_id === SANDBOX_MERCHANT_ROOT || binding.account_id === 'biz_9mMz04b8KEJcd7') invalid();
    const value = await request('GET',`/accounts/${binding.account_id}`,null,null,deadline); validateMerchantAccount(value,binding); return value;
  }
  async function verifications(binding, deadline) {
    ready(); if (!ACCOUNT.test(binding?.account_id || '') || binding.account_id === SANDBOX_MERCHANT_ROOT || binding.account_id === 'biz_9mMz04b8KEJcd7') invalid();
    const result = []; const cursors = new Set(); let after;
    for (let page = 0; page < 10; page++) {
      const encoded = after ? encodeURIComponent(after).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`) : '';
      const value = await request('GET',`/verifications?account_id=${binding.account_id}&first=25${after ? `&after=${encoded}` : ''}`,null,null,deadline);
      if (!Array.isArray(value?.data) || value.data.length > 25 || typeof value.page_info?.has_next_page !== 'boolean') invalid();
      result.push(...value.data);
      if (value.page_info.has_next_page === false) return result;
      after = value.page_info.end_cursor;
      if (typeof after !== 'string' || after.length < 1 || after.length > 200 || /[\s\p{Cc}\p{Cf}]/u.test(after) || cursors.has(after)) invalid();
      cursors.add(after);
    }
    invalid();
  }
  async function link(binding, nonce, deadline) {
    ready(); uuid(binding?.store_id);
    if (!ACCOUNT.test(binding.account_id || '') || binding.account_id === SANDBOX_MERCHANT_ROOT || binding.account_id === 'biz_9mMz04b8KEJcd7' || !/^[A-Za-z0-9_-]{43}$/.test(nonce || '')) invalid();
    return sandboxMerchantLink(await request('POST','/account_links', { account_id: binding.account_id, use_case: 'account_onboarding',
      return_url: `${SANDBOX_ORIGIN}/api/stores/${binding.store_id}/merchant-onboarding/return?state=${nonce}`,
      refresh_url: `${SANDBOX_ORIGIN}/api/stores/${binding.store_id}/merchant-onboarding/refresh?state=${nonce}` },null,deadline));
  }
  return Object.freeze({ root, create, account, verifications, link });
}
