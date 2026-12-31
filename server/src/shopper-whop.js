import { WhopProvider } from '@mulch/merchant-fees/src/whop.js';
import { fail } from './security.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';

const account = /^biz_[A-Za-z0-9]{1,100}$/;
const product = /^prod_[A-Za-z0-9]{1,100}$/;
const token = /^ctok_[A-Za-z0-9]{1,512}$/;
const unavailable = () => fail('shopper_provider_unavailable', 'The dedicated shopper payment provider is not configured or could not be verified. No replacement payment was created.', 503);

/** Charges retain the original Whop transport guards. Additional methods here
 * are narrowly allowlisted reads, never account creation, charges or settings.
 * The merchant onboarding and Mulch subscription keys cannot be used here.
 */
export class ShopperWhopProvider extends WhopProvider {
  constructor(env = {}, fetcher = fetch) {
    super({ ...env, PUBLIC_APP_ORIGIN: env.APP_ORIGIN }, fetcher);
  }
  readConfigured(productReview = false) {
    // Catalog review must not require enabling the financial provider environment.
    const readEnvironment = this.mode === 'production' || (productReview && this.mode === 'disabled'
      && this.env.MULCH_SHOPPER_PRODUCT_REVIEW_READS_ENABLED === 'true');
    return readEnvironment && this.env.WHOP_PLATFORM_ACCOUNT_ID === MERCHANT_WHOP_PARENT
      && typeof this.env.WHOP_API_KEY === 'string' && this.env.WHOP_API_KEY.length >= 16
      && this.env.WHOP_API_KEY !== this.env.MULCH_MERCHANT_WHOP_API_KEY
      && this.env.WHOP_API_KEY !== this.env.MULCH_BILLING_API_KEY;
  }
  async shopperRead(path, deadline) {
    if (!this.readConfigured(typeof path === 'string' && path.startsWith('/products/')) || !Number.isFinite(deadline) || deadline <= Date.now()
      || !/^\/(?:products\/prod_[A-Za-z0-9]{1,100}|confirmation_tokens\/ctok_[A-Za-z0-9]{1,512}\?account_id=biz_[A-Za-z0-9]{1,100})$/.test(path)) unavailable();
    const signal = AbortSignal.timeout(Math.max(1, Math.min(10000, Math.floor(deadline - Date.now()))));
    let response;
    try {
      response = await this.fetcher(`https://api.whop.com/api/v1${path}`, { method: 'GET', redirect: 'error', signal,
        headers: { Authorization: `Bearer ${this.env.WHOP_API_KEY}`, Accept: 'application/json',
          'Api-Version-Date': path.startsWith('/confirmation_tokens/') ? '2026-11-25' : '2026-12-03-3' } });
      if (!response.ok || Number(response.headers.get('content-length') || 0) > 524288) unavailable();
      const chunks = []; let bytes = 0;
      for await (const chunk of response.body) {
        signal.throwIfAborted(); bytes += chunk.length;
        if (bytes > 524288) unavailable();
        chunks.push(Buffer.from(chunk));
      }
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value) || deadline <= Date.now()) unavailable();
      return value;
    } catch { unavailable(); }
  }
  async readProduct(productId, accountId, deadline) {
    if (!product.test(productId || '') || !account.test(accountId || '') || accountId === MERCHANT_WHOP_PARENT) unavailable();
    const value = await this.shopperRead(`/products/${productId}`, deadline);
    if (value.id !== productId || value.account?.id !== accountId || value.visibility === 'archived'
      || !/^ptc_[A-Za-z0-9]{1,100}$/.test(value.product_tax_code?.id || '')
      || typeof value.collect_shipping_address !== 'boolean') {
      fail('shopper_product_not_verified', 'The reviewed product, merchant account and native tax classification could not be verified.', 409);
    }
    return Object.freeze({ id: value.id, accountId: value.account.id, taxCodeId: value.product_tax_code.id,
      collectShippingAddress: value.collect_shipping_address });
  }
  async verifyToken(confirmationToken, accountId, billingAddress, deadline) {
    if (!token.test(confirmationToken || '') || !account.test(accountId || '') || accountId === MERCHANT_WHOP_PARENT) unavailable();
    // Whop's exact account_id query is authoritative: a token for another account
    // returns 404. The token object does not itself contain an account_id field.
    const value = await this.shopperRead(`/confirmation_tokens/${confirmationToken}?account_id=${accountId}`, deadline);
    const preview = value.payment_method_preview;
    const cardToken = preview?.type === 'card' && preview?.category === 'card';
    const expressWalletToken = this.env.MULCH_EXPRESS_WALLETS_VERIFIED === 'yes'
      && (preview?.type === 'apple_pay' || preview?.type === 'google_pay')
      && preview?.category === 'wallet';
    if (value.id !== confirmationToken || value.object !== 'confirmation_token' || value.status !== 'pending'
      || typeof value.expires_at !== 'string' || !Number.isFinite(Date.parse(value.expires_at))
      || Date.parse(value.expires_at) <= Date.now() || !(cardToken || expressWalletToken) || !value.billing_address) {
      fail('shopper_token_invalid', 'The buyer confirmation token is not an unexpired card token for this merchant.', 409);
    }
    for (const field of ['country', 'state', 'postal_code', 'city', 'line1', 'line2']) {
      const expected = field === 'line2' ? billingAddress?.[field] ?? '' : billingAddress?.[field];
      const actual = field === 'line2' ? value.billing_address[field] ?? '' : value.billing_address[field];
      if (typeof expected !== 'string' || actual !== expected) {
        fail('shopper_token_location_mismatch', 'The payment billing location does not match the immutable checkout. No payment was submitted.', 409);
      }
    }
    return Object.freeze({ id: value.id, expiresAt: value.expires_at });
  }
}
