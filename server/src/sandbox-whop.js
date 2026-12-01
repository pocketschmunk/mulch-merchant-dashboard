import { AppError, fail } from './security.js';
import { decimalMinor } from '../../fee-service/src/policy.js';

export const SANDBOX_WHOP_BASE = 'https://sandbox-api.whop.com/api/v1';
export const SANDBOX_WHOP_VERSION = '2026-11-25';
export const SANDBOX_FLOW = 'mulch-sandbox-customer-v1';
export const SANDBOX_ORIGIN = 'https://mulch-merchant-dashboard-sandbox.onrender.com';
// Existing creating rows retain this human-readable request-version marker
// until a checkout is confirmed. This needs no schema or credential change.
export const SANDBOX_TITLE_V2_CREATING = 'Creating sandbox checkout (title limit fix).';
const PRODUCTION_ACCOUNT = 'biz_9mMz04b8KEJcd7';
const PRODUCTION_PLANS = new Set(['plan_GcWXKubnKvKib', 'plan_HchAp18dt8rm5']);
export function sandboxPurchaseUrl(value) {
  try {
    if (typeof value !== 'string' || value.length > 2048 || /[\s\\\u0000-\u001f]/.test(value)) throw new Error();
    const url = new URL(value);
    if (url.origin !== 'https://sandbox.whop.com' || url.username || url.password || url.hash) throw new Error();
    return url.href;
  } catch { fail('sandbox_checkout_invalid', 'Whop did not return a valid sandbox checkout URL.', 502); }
}
export function sandboxCustomerEnabled(env) {
  return env.MULCH_SANDBOX === 'yes' && env.MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED === 'yes'
    && env.RENDER_SERVICE_NAME === 'mulch-merchant-dashboard-sandbox'
    && env.RENDER_SERVICE_ID === 'srv-dc5ook17lnhs73cpc5t0'
    && env.APP_ORIGIN === SANDBOX_ORIGIN && env.PUBLIC_APP_ORIGIN === SANDBOX_ORIGIN
    && env.WHOP_ENVIRONMENT === 'disabled'
    && ['LIVE_PAYMENT_ACTIVATION_APPROVED','TAX_INCLUSIVE_SANDBOX_VERIFIED','ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE','BUYER_FEES_DISABLED_VERIFIED'].every(name => env[name] === 'false');
}
export function sandboxWhopConfiguration(env) {
  const accountId = env.MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID;
  const apiKey = env.MULCH_SANDBOX_CUSTOMER_API_KEY;
  const webhookSecret = env.MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET;
  const configured = sandboxCustomerEnabled(env) && /^biz_[A-Za-z0-9]+$/.test(accountId || '') && accountId !== PRODUCTION_ACCOUNT
    && accountId === env.MULCH_BILLING_ACCOUNT_ID && env.MULCH_BILLING_ENVIRONMENT === 'sandbox'
    && typeof apiKey === 'string' && apiKey.length >= 16
    && /^ws_[A-Za-z0-9_-]{16,256}$/.test(webhookSecret || '');
  return { configured, accountId, apiKey, webhookSecret };
}
export function checkoutMetadata(attempt) {
  return { mulch_flow: SANDBOX_FLOW, mulch_environment: 'sandbox', mulch_checkout_id: attempt.id, mulch_store_id: attempt.store_id };
}
export function matchingMetadata(value, attempt) {
  const expected = checkoutMetadata(attempt);
  return value && typeof value === 'object' && !Array.isArray(value) && Object.entries(expected).every(([name, field]) => value[name] === field);
}
export function validateSandboxCheckout(value, attempt) {
  const variant = value?.variant;
  if (value?.account_id !== attempt.account_id || !/^ch_[A-Za-z0-9]+$/.test(value?.id || '') || value.mode !== 'payment'
    || !matchingMetadata(value.metadata, attempt) || !/^plan_[A-Za-z0-9]+$/.test(variant?.id || '') || PRODUCTION_PLANS.has(variant.id)
    || variant.billing_type !== 'one_time' || variant.currency !== 'usd' || String(variant.initial_price) !== '10'
    || (variant.account?.id && variant.account.id !== attempt.account_id)) {
    fail('sandbox_checkout_invalid', 'Whop did not verify the exact one-time sandbox offer.', 502);
  }
  return { id: value.id, variantId: variant.id, purchaseUrl: sandboxPurchaseUrl(value.purchase_url) };
}
function money(value, expected, nullable = false) {
  if (value === null && nullable && expected === 0n) return true;
  try { return value?.currency === 'usd' && value.decimals === 2 && typeof value.amount === 'string' && decimalMinor(value.amount) === expected; }
  catch { return false; }
}
export function verifySandboxPayment(value, attempt) {
  if (!/^pay_[A-Za-z0-9]+$/.test(value?.id || '') || value.id !== attempt.payment_id || value.account_id !== attempt.account_id
    || value.checkout_configuration_id !== attempt.checkout_configuration_id || value.variant_id !== attempt.variant_id
    || value.currency !== 'usd' || value.status !== 'paid' || value.substatus !== 'succeeded'
    || value.billing_reason !== 'one_time' || !matchingMetadata(value.metadata, attempt)
    || typeof value.paid_at !== 'string' || !Number.isFinite(Date.parse(value.paid_at))
    || !money(value.total, 1000n) || !money(value.subtotal, 1000n) || !money(value.tax_amount, 0n, true)
    || !money(value.refunded_amount, 0n, true) || !money(value.amount_charged, 1000n)
    || !Array.isArray(value.line_items) || value.line_items.length !== 1 || value.line_items[0]?.variant_id !== attempt.variant_id
    || value.line_items[0]?.quantity !== 1 || !money(value.line_items[0]?.subtotal, 1000n)) {
    fail('sandbox_payment_unverified', 'The sandbox payment does not match the paid USD10.00 no-tax/no-buyer-fee test. No Shopify order was created.', 409);
  }
  return { id: value.id, amount: '10.00', currencyCode: 'USD', paidAt: new Date(value.paid_at).toISOString(), environment: 'sandbox' };
}
export function createSandboxWhop(config, fetcher = fetch) {
  async function request(method, path, body, idempotency, deadline = Date.now() + 14000) {
    if (!config.configured) fail('sandbox_checkout_unconfigured', 'The sandbox customer checkout is not configured.', 503);
    if (!((method === 'POST' && path === '/checkout_configurations') || (method === 'GET' && /^\/payments\/pay_[A-Za-z0-9]+$/.test(path)))) throw new TypeError('Unexpected sandbox API operation.');
    try {
      const signal = AbortSignal.timeout(Math.max(1, Math.min(10000, deadline - Date.now())));
      const res = await fetcher(SANDBOX_WHOP_BASE + path, { method, redirect: 'error', signal, headers: {
        Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json', 'Api-Version-Date': SANDBOX_WHOP_VERSION,
        ...(body ? { 'Content-Type': 'application/json' } : {}), ...(idempotency ? { 'Idempotency-Key': idempotency } : {}),
      }, ...(body ? { body: JSON.stringify(body) } : {}) });
      let size = 0; const chunks = [];
      if (res.body) for await (const chunk of res.body) { size += chunk.length; if (size > 262144) { await res.body.cancel(); throw new Error(); } chunks.push(chunk); }
      const text = Buffer.concat(chunks).toString('utf8');
      if (!res.ok) {
        let problem; try { problem = JSON.parse(text)?.error; } catch { /* Never display an arbitrary non-JSON response. */ }
        let reason = typeof problem?.message === 'string' ? problem.message : '';
        for (const secret of [config.apiKey, config.webhookSecret]) if (typeof secret === 'string' && secret) reason = reason.split(secret).join('[redacted]');
        reason = reason.replace(/https?:\/\/\S+/gi, '[URL omitted]').replace(/[^\s@]+@[^\s@]+/g, '[email omitted]')
          .replace(/[A-Za-z0-9_+\/=\-]{32,}/g, '[redacted]').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
        const hint = [401, 403].includes(res.status) ? ' Check sandbox authentication/permissions.' : '';
        const titleRejected = res.status === 400 && reason === 'Failed to create dynamic plan: Validation failed: Title is too long (maximum is 30 characters)';
        fail(titleRejected ? 'sandbox_checkout_title_rejected' : 'sandbox_provider_rejected', `Whop rejected the sandbox request (HTTP ${res.status})${reason ? `: ${reason}` : '.'}${hint} The existing attempt is preserved; no live fallback was used.`, res.status === 429 || res.status >= 500 ? 503 : 502);
      }
      return JSON.parse(text);
    } catch (error) { if (error instanceof AppError) throw error; fail('sandbox_provider_unavailable', 'Whop sandbox is unavailable. Retry the same checkout request; no live fallback was used.', 503); }
  }
  async function create(attempt, revision = 2) {
    if (![1, 2].includes(revision)) throw new TypeError('Unexpected sandbox checkout request revision.');
    return validateSandboxCheckout(await request('POST', '/checkout_configurations', {
      account_id: attempt.account_id, mode: 'payment',
      variant: { account_id: attempt.account_id, title: revision === 1 ? 'Mulch customer checkout sandbox test' : 'Mulch sandbox purchase', description: 'Fake payment only. No real goods, charge or fulfillment. Not a Mulch subscription.', billing_type: 'one_time', initial_price: 10, currency: 'usd', visibility: 'hidden', release_method: 'buy_now', force_create_new_plan: true, stock: 1, unlimited_stock: false },
      payment_method_configuration: { enabled: ['card'], disabled: ['shop_pay'], include_platform_defaults: false },
      metadata: checkoutMetadata(attempt), redirect_url: `${SANDBOX_ORIGIN}/dashboard/settings/shopify`,
    }, `mulch-sandbox-checkout:${attempt.id}${revision === 2 ? ':title-v2' : ''}`), attempt);
  }
  async function payment(attempt, deadline) { return verifySandboxPayment(await request('GET', `/payments/${attempt.payment_id}`, null, null, deadline), attempt); }
  return Object.freeze({ create, payment });
}
