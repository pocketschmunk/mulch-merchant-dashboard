import { object, uuid, send, fail } from './security.js';
import { transactionFeeError } from './merchant-transaction-fees.js';

function amount(value) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail('shopper_summary_invalid', 'The checkout summary could not be verified.', 503);
  }
  return Number(value);
}
export function shopperSummary(value, row, env = {}) {
  const summary = value.summary;
  if (value.id !== row.id || summary?.currency !== 'usd' || !Array.isArray(summary.items)) fail('shopper_summary_invalid', 'The checkout summary could not be verified.', 503);
  return { id: row.id, storeName: summary.storeName, currency: 'usd', paymentAccountId: row.account_id,
    grossMinor: amount(summary.grossMinor), taxMinor: amount(summary.taxMinor), subtotalMinor: amount(summary.goodsMinor),
    shippingMinor: amount(summary.shippingMinor), discountMinor: 0, expiresAt: value.expiresAt,
    ...(env?.MULCH_EXPRESS_WALLETS_VERIFIED === 'yes' ? { expressWalletsEnabled: true } : {}),
    items: summary.items.map(item => ({ variantId: item.variantId, title: item.title, quantity: item.quantity,
      unitPriceMinor: amount(item.unitPriceMinor), lineTotalMinor: amount((BigInt(item.unitPriceMinor) * BigInt(item.quantity)).toString()) })) };
}
export function shopperResult(value, row, env = {}) {
  const statuses = { ready: 'prepared', prepared: 'prepared', quoting: 'pending', submitting: 'pending', pending: 'pending', unknown: 'unknown', review: 'review', failed: 'failed', expired: 'failed', succeeded: 'succeeded' };
  const status = statuses[value.status];
  if (!status) fail('shopper_status_invalid', 'The payment state could not be verified. Do not submit another payment.', 503);
  return { checkout: shopperSummary(value, row, env), status,
    ...(value.action?.clientSecret ? { clientSecret: value.action.clientSecret } : {}),
    ...(value.status === 'expired'
      ? { message: 'This checkout expired. No new payment was submitted.' }
      : status === 'failed'
        ? { message: 'Your card was declined or could not be charged. No order was created.' }
        : {}) };
}
export function createShopperRoutes({ checkout, env }) {
  return async function route(req, res, url) {
    if (!url.pathname.startsWith('/api/shopper/')) return false;
    if (url.search) fail('invalid_input', 'Shopper checkout accepts no query parameters.');
    const match = /^\/api\/shopper\/(stores|checkouts)\/([^/]+)(?:\/(checkouts|pay))?$/.exec(url.pathname);
    if (!match) fail('not_found', 'Checkout route not found.', 404);
    const [, resource, id, action] = match; uuid(id);
    const peer = req.socket?.remoteAddress || 'unknown'; // Do not trust caller-supplied forwarded IPs.
    const limited = async (scope, limit) => {
      // Missing/disabled schema does not create ephemeral in-memory authority.
      // No native operation is admitted when the concrete checkout is disabled.
      await checkout.rateLimit(`peer:${peer}:${scope}`, limit, 60);
    };
    if (resource === 'stores' && !action && req.method === 'GET') {
      if (checkout.configured) await limited('store-info', 120);
      const info = await checkout.storeInfo(id);
      send(res, 200, { ...info, ...(env?.MULCH_EXPRESS_WALLETS_VERIFIED === 'yes' ? { expressWalletsEnabled: true } : {}) }); return true;
    }
    if (resource === 'stores' && action === 'checkouts' && req.method === 'POST') {
      await limited('create', 30);
      const { readBody } = await import('./security.js');
      const input = await readBody(req);
      const created = await checkout.create(id, input);
      const row = await checkout.authorize(created.id, created.token);
      send(res, 201, { checkout: shopperSummary(created, row, env), token: created.token, checkoutUrl: created.checkoutUrl }); return true;
    }
    if (resource !== 'checkouts' || (action && action !== 'pay') || (!action && req.method !== 'GET') || (action && req.method !== 'POST')) {
      fail('not_found', 'Checkout route not found.', 404);
    }
    await limited(action ? 'pay' : 'status', action ? 30 : 240);
    await checkout.rateLimit(`checkout:${id}:${action || 'status'}`, action ? 10 : 60, 60);
    const token = req.headers['x-mulch-checkout-token'];
    if (typeof token !== 'string') fail('not_found', 'Buyer checkout access is required.', 404);
    const row = await checkout.authorize(id, token);
    let result;
    try {
      if (action) {
        const { readBody } = await import('./security.js');
        const input = await readBody(req); object(input, ['confirmationToken'], ['confirmationToken']);
        result = await checkout.pay(id, token, input);
      } else result = await checkout.get(id, token);
    } catch (error) { transactionFeeError(error); }
    send(res, 200, shopperResult(result, row, env)); return true;
  };
}
