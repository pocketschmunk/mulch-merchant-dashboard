import { setTimeout as sleep } from 'node:timers/promises';
import { AppError, fail } from './security.js';
import { API_VERSION, SCOPES, PAID_ORDER_SCOPES, REQUESTED_SCOPES, REQUESTED_PAID_ORDER_SCOPES, exactShop } from './shopify-security.js';

export const SHOP_QUERY = `query MulchShopIdentity {
  shop { id myshopifyDomain }
  currentAppInstallation { accessScopes { handle } }
}`;
export const PRODUCTS_QUERY = `query MulchProducts($after: String) {
  products(first: 200, after: $after, sortKey: ID) {
    nodes { id title handle status updatedAt }
    pageInfo { hasNextPage endCursor }
  }
}`;
export const ORDERS_QUERY = `query MulchOrders($after: String, $query: String!) {
  orders(first: 200, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) {
    nodes { id name createdAt updatedAt currencyCode displayFinancialStatus displayFulfillmentStatus test cancelledAt
      currentTotalPriceSet { shopMoney { amount currencyCode } }
      currentSubtotalPriceSet { shopMoney { amount currencyCode } }
      currentTotalTaxSet { shopMoney { amount currencyCode } }
      currentShippingPriceSet { shopMoney { amount currencyCode } }
      currentTotalDiscountsSet { shopMoney { amount currencyCode } }
      totalReceivedSet { shopMoney { amount currencyCode } }
      totalRefundedSet { shopMoney { amount currencyCode } }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;
export const ORDER_DATA_ACCESS_MESSAGE = 'In the same Shopify Dev Dashboard app, request Level 1 Customer data access using Request access. Wait until Shopify approves access; Selected is not approved. Then run Sync now. Keep the existing app and credentials.';
const MESSAGES = Object.freeze({
  shopify_provider_unavailable: 'Shopify could not complete this operation. Previous completed snapshots were preserved.',
  shopify_reauthorization_required: 'Shopify authorization must be renewed before syncing.',
  shopify_sync_deadline: 'The bounded Shopify sync deadline was reached. Previous completed snapshots were preserved.',
  shopify_scope_invalid: 'Shopify must grant read_products and read_orders, with only optional read_all_orders.',
  shopify_identity_invalid: 'Shopify did not verify the exact bound shop identity.',
  shopify_order_outcome_unknown: 'The Shopify order outcome is unknown. Reconcile the original order reference; do not retry creation.',
  shopify_order_rejected: 'Shopify rejected the order without creating it. The original paid checkout requires review.',
  shopify_order_data_access_required: ORDER_DATA_ACCESS_MESSAGE,
});
export const PAID_SCOPE_MESSAGE = 'Shopify must grant read_products and write_orders for paid-order recording; write_orders includes read_orders.';
const paidProfile = expected => expected === PAID_ORDER_SCOPES || expected === REQUESTED_PAID_ORDER_SCOPES;
export function providerFail(code = 'shopify_provider_unavailable', expected) { fail(code, code === 'shopify_scope_invalid' && paidProfile(expected) ? PAID_SCOPE_MESSAGE : MESSAGES[code] || MESSAGES.shopify_provider_unavailable, code === 'shopify_provider_unavailable' ? 503 : 409); }
export function safeProviderError(error) {
  const code = error instanceof AppError && Object.hasOwn(MESSAGES, error.code) ? error.code : 'shopify_provider_unavailable';
  return new AppError(code, code === 'shopify_scope_invalid' && error.message === PAID_SCOPE_MESSAGE ? PAID_SCOPE_MESSAGE : MESSAGES[code], code === 'shopify_provider_unavailable' ? 503 : 409);
}
export function remaining(deadline) {
  const ms = deadline - Date.now();
  if (ms <= 0) providerFail('shopify_sync_deadline');
  return ms;
}
async function boundedResponse(response, limit, signal) {
  if (Number(response.headers.get('content-length')) > limit) { await response.body?.cancel(); providerFail(); }
  const reader = response.body?.getReader();
  if (!reader) providerFail();
  const chunks = []; let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) { await reader.cancel(); providerFail(); }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
  return new Response(Buffer.concat(chunks), { status: response.status, statusText: response.statusText, headers: response.headers });
}
export function createProvider(config, transport) {
  async function oauth(shop, parameters, deadline) {
    exactShop(shop, config);
    const body = { client_id: config.clientId, client_secret: config.secret, ...parameters };
    for (let attempt = 0; attempt < 2; attempt++) {
      const signal = AbortSignal.timeout(Math.min(7000, remaining(deadline)));
      try {
        if (transport?.oauth) return await transport.oauth(shop, body, { signal });
        const response = await fetch(`https://${shop}/admin/oauth/access_token`, {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          body: new URLSearchParams(body).toString(), signal, redirect: 'error',
        });
        if (response.status === 401 || response.status === 403) { await response.body?.cancel(); providerFail('shopify_reauthorization_required'); }
        if (response.status === 429 || response.status >= 500) {
          await response.body?.cancel();
          if (attempt === 0 && parameters.grant_type === 'refresh_token') { await sleep(Math.min(500, remaining(deadline))); continue; }
          providerFail();
        }
        if (!response.ok) { await response.body?.cancel(); providerFail(); }
        const bounded = await boundedResponse(response, 65536, signal);
        return await bounded.json();
      } catch (error) {
        if (error instanceof AppError) throw error;
        if (attempt === 0 && parameters.grant_type === 'refresh_token' && remaining(deadline) > 600) { await sleep(500); continue; }
        throw safeProviderError(error);
      }
    }
    providerFail();
  }
  async function graphql(shop, accessToken, query, variables, deadline) {
    exactShop(shop, config);
    const signal = AbortSignal.timeout(Math.min(7000, remaining(deadline)));
    try {
      if (transport?.graphql) return await transport.graphql({ shop, accessToken, query, variables, apiVersion: API_VERSION, signal });
      // Import lazily: configuration/status and native mocked tests need no
      // installed SDK or provider traffic. All runtime GraphQL uses this SDK.
      const { createAdminApiClient } = await import('@shopify/admin-api-client');
      const client = createAdminApiClient({
        storeDomain: shop, apiVersion: API_VERSION, accessToken, retries: 0, logger: () => {},
        customFetchApi: async (url, init) => {
          if (url !== `https://${shop}/admin/api/${API_VERSION}/graphql.json`) providerFail();
          const response = await fetch(url, { ...init, signal, redirect: 'error' });
          if (response.ok && response.headers.get('x-shopify-api-version') !== API_VERSION) { await response.body?.cancel(); providerFail(); }
          return boundedResponse(response, 2 * 1024 * 1024, signal);
        },
      });
      return await client.request(query, { variables, retries: 0 });
    } catch (error) {
      console.warn(JSON.stringify({ event: 'mulch_shopify_graphql_transport_error',
        name: typeof error?.name === 'string' ? error.name : null,
        code: typeof error?.code === 'string' ? error.code : null,
        causeCode: typeof error?.cause?.code === 'string' ? error.cause.code : null }));
      throw safeProviderError(error);
    }
  }
  async function read(shop, token, query, variables, deadline) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await graphql(shop, token, query, variables, deadline);
      const errors = result?.errors;
      if (errors && (!Array.isArray(errors) || errors.length)) {
        const status = errors.networkStatusCode;
        if (status === 401 || status === 403) providerFail('shopify_reauthorization_required');
        const gql = Array.isArray(errors) ? errors : errors.graphQLErrors;
        // Only the bounded Order query's explicit approval rejection qualifies.
        // Other ACCESS_DENIED errors are not evidence of customer-data approval.
        if (query === ORDERS_QUERY && Array.isArray(gql) && gql.length > 0 && gql.every(error =>
          error?.extensions?.code === 'ACCESS_DENIED' && Array.isArray(error.path) && error.path.length === 1 && error.path[0] === 'orders'
          && typeof error.message === 'string' && error.message.length <= 2048
          && /^This app is not approved to access the Order object\.(?: |$)/.test(error.message))) {
          providerFail('shopify_order_data_access_required');
        }
        const throttled = status === 429 || (Array.isArray(gql) && gql.length > 0 && gql.every(error => error?.extensions?.code === 'THROTTLED'));
        if (throttled && attempt < 2) { await sleep(Math.min(500 * (attempt + 1), remaining(deadline))); continue; }
        console.warn(JSON.stringify({ event: 'mulch_shopify_graphql_read_error', status: status ?? null,
          gqlCodes: Array.isArray(gql) ? gql.map(e => e?.extensions?.code ?? null).slice(0, 5) : null,
          paths: Array.isArray(gql) ? gql.map(e => Array.isArray(e?.path) ? e.path.join('.') : null).slice(0, 5) : null }));
        providerFail();
      }
      if (!result?.data || typeof result.data !== 'object') {
        console.warn(JSON.stringify({ event: 'mulch_shopify_graphql_empty_data' }));
        providerFail();
      }
      const cost = result.extensions?.cost;
      if (cost && (Number(cost.requestedQueryCost) > 1000 || Number(cost.actualQueryCost) > 1000)) {
        console.warn(JSON.stringify({ event: 'mulch_shopify_graphql_cost_exceeded',
          requestedQueryCost: Number(cost.requestedQueryCost), actualQueryCost: Number(cost.actualQueryCost) }));
        providerFail();
      }
      const throttle = cost?.throttleStatus;
      if (throttle && Number.isFinite(throttle.currentlyAvailable) && throttle.currentlyAvailable < 200 && Number.isFinite(throttle.restoreRate) && throttle.restoreRate > 0) {
        const wait = Math.min(1000, Math.ceil((200 - throttle.currentlyAvailable) / throttle.restoreRate * 1000));
        if (wait >= remaining(deadline)) providerFail('shopify_sync_deadline');
        await sleep(wait);
      }
      return result.data;
    }
    providerFail();
  }
  async function createOrder(shop, token, variables, deadline) {
    if (config.orderWriteRequested !== true) fail('shopify_order_write_disabled', 'Shopify paid-order writes require explicit configuration and owner authorization.', 409);
    const copied = paidOrderVariables(variables);
    remaining(deadline);
    // Deliberately NOT read(): one SDK request, retries:0, including timeout,
    // throttling and 5xx. Shopify may have committed before the response failed.
    let result;
    try { result = await graphql(shop, token, ORDER_CREATE_MUTATION, copied, deadline); }
    catch { providerFail('shopify_order_outcome_unknown'); }
    if (result?.errors && (!Array.isArray(result.errors) || result.errors.length)) providerFail('shopify_order_outcome_unknown');
    const payload = result?.data?.orderCreate;
    if (!payload || !Array.isArray(payload.userErrors)) providerFail('shopify_order_outcome_unknown');
    if (payload.userErrors.length) {
      if (payload.order === null) return { order: null, userErrors: [{ message: MESSAGES.shopify_order_rejected }] };
      providerFail('shopify_order_outcome_unknown');
    }
    if (!/^gid:\/\/shopify\/Order\/[1-9][0-9]{0,31}$/.test(payload.order?.id || '')) providerFail('shopify_order_outcome_unknown');
    // The fixed selection has no customer data. Drop unexpected injected fields
    // as well; neither token material nor raw provider/user error text escapes.
    const order = { id: payload.order.id };
    for (const key of ['name', 'currencyCode', 'displayFinancialStatus', 'displayFulfillmentStatus', 'sourceIdentifier']) {
      if (!Object.hasOwn(payload.order, key)) continue;
      const value = payload.order[key];
      if (value !== null && (typeof value !== 'string' || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value))) providerFail('shopify_order_outcome_unknown');
      order[key] = value;
    }
    for (const key of ['totalPriceSet', 'totalTaxSet']) {
      if (!Object.hasOwn(payload.order, key)) continue;
      const money = payload.order[key]?.shopMoney;
      if (typeof money?.amount !== 'string' || !/^[0-9]{1,20}(?:\.[0-9]{1,20})?$/.test(money.amount)
        || typeof money.currencyCode !== 'string' || !/^[A-Z]{3}$/.test(money.currencyCode)) providerFail('shopify_order_outcome_unknown');
      order[key] = { shopMoney: { amount: money.amount, currencyCode: money.currencyCode } };
    }
    return { order, userErrors: [] };
  }
  return { oauth, read, createOrder };
}
// Official 2026-10 contract: write_orders + offline token; inventory/receipt
// options are explicit because the API's default inventoryBehaviour is BYPASS.
// https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/orderCreate
// https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/OrderCreateOptionsInput
export const ORDER_CREATE_MUTATION = `mutation MulchPaidOrderCreate($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput!) {
  orderCreate(order: $order, options: $options) {
    order { id name currencyCode displayFinancialStatus displayFulfillmentStatus sourceIdentifier
      totalPriceSet { shopMoney { amount currencyCode } }
      totalTaxSet { shopMoney { amount currencyCode } }
    }
    userErrors { field code message }
  }
}`;
export function paidOrderVariables(value) {
  const invalid = () => fail('shopify_order_input_invalid', 'Use bounded orderCreate variables with inventory policy enforcement, no receipts and no fulfillment.', 400);
  const plain = item => item && Object.getPrototypeOf(item) === Object.prototype;
  if (!plain(value) || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'order') || !Object.hasOwn(value, 'options')
    || !plain(value.order) || !plain(value.options)) invalid();
  const options = value.options;
  if (Object.keys(options).length !== 3 || options.inventoryBehaviour !== 'DECREMENT_OBEYING_POLICY'
    || options.sendReceipt !== false || options.sendFulfillmentReceipt !== false) invalid();
  if (Object.hasOwn(value.order, 'fulfillment') || Object.hasOwn(value.order, 'fulfillments')
    || Object.hasOwn(value.order, 'fulfillmentStatus')) invalid();
  let copied;
  try {
    const encoded = JSON.stringify(value);
    if (encoded.length > 131072) invalid();
    copied = JSON.parse(encoded);
  } catch { invalid(); }
  // Check the serialized form too; do not trust a custom toJSON projection.
  if (!plain(copied?.order) || !plain(copied?.options) || Object.keys(copied).length !== 2
    || Object.keys(copied.options).length !== 3 || copied.options.inventoryBehaviour !== 'DECREMENT_OBEYING_POLICY'
    || copied.options.sendReceipt !== false || copied.options.sendFulfillmentReceipt !== false
    || ['fulfillment', 'fulfillments', 'fulfillmentStatus'].some(key => Object.hasOwn(copied.order, key))) invalid();
  return copied;
}
export function grantedScopes(value, expected = SCOPES) {
  // Only server-owned canonical profiles select policy, never caller arrays.
  if (![SCOPES, PAID_ORDER_SCOPES, REQUESTED_SCOPES, REQUESTED_PAID_ORDER_SCOPES].includes(expected)) providerFail('shopify_scope_invalid');
  const allowed = paidProfile(expected) ? REQUESTED_PAID_ORDER_SCOPES : REQUESTED_SCOPES;
  const list = typeof value === 'string' ? value.split(',').map(scope => scope.trim()) : value;
  if (!Array.isArray(list) || new Set(list).size !== list.length || [...list].some(scope => !allowed.includes(scope))) providerFail('shopify_scope_invalid', expected);
  // Shopify write_orders includes read_orders, which may be omitted from the
  // native grant. History never substitutes for either required core handle.
  const required = paidProfile(expected) ? ['read_products', 'write_orders'] : SCOPES;
  if (required.some(scope => !list.includes(scope))) providerFail('shopify_scope_invalid', expected);
  return allowed.filter(scope => list.includes(scope));
}
export function orderHistoryAccess(scopes) {
  // Malformed/missing/unrelated stored grants cannot imply historical access.
  try {
    const profile = Array.isArray(scopes) && scopes.includes('write_orders') ? PAID_ORDER_SCOPES : SCOPES;
    const historical = grantedScopes(scopes, profile).includes('read_all_orders');
    return { orderWindowDays: historical ? null : 60, orderHistory: historical ? 'all-available' : 'last-60-days' };
  } catch { return { orderWindowDays: 60, orderHistory: 'last-60-days' }; }
}
export function verifiedTokenPair(pair, identity) {
  // Both the offline token response and installation identity must corroborate
  // the extension. Never synthesize it merely because OAuth requested it.
  return { ...pair, scopes: pair.scopes.filter(scope => scope !== 'read_all_orders' || identity.scopes.includes(scope)) };
}
export function tokenPair(value, expected = SCOPES) {
  const token = item => typeof item === 'string' && /^[\x21-\x7e]{1,4096}$/.test(item);
  const duration = item => Number.isSafeInteger(item) && item >= 60 && item <= 366 * 86400;
  if (!value || !token(value.access_token) || !token(value.refresh_token) || !duration(value.expires_in) || !duration(value.refresh_token_expires_in) || value.associated_user || value.associated_user_scope) providerFail('shopify_reauthorization_required');
  const scopes = grantedScopes(value.scope, expected);
  const issued = Date.now();
  return { access: value.access_token, refresh: value.refresh_token, accessExpires: new Date(issued + value.expires_in * 1000), refreshExpires: new Date(issued + value.refresh_token_expires_in * 1000), scopes };
}
export function shopIdentity(data, expected, scopesExpected = SCOPES) {
  if (!data?.shop || typeof data.shop.id !== 'string' || !/^gid:\/\/shopify\/Shop\/[0-9]{1,32}$/.test(data.shop.id) || data.shop.myshopifyDomain !== expected) providerFail('shopify_identity_invalid');
  const scopes = grantedScopes(data.currentAppInstallation?.accessScopes?.map(scope => scope.handle), scopesExpected);
  return { id: data.shop.id, scopes };
}
function string(value, maximum = 300) {
  if (typeof value !== 'string' || value.length > maximum || /[\u0000-\u001f\u007f]/.test(value)) providerFail();
  return value;
}
function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value))) providerFail();
  return new Date(value).toISOString();
}
function gid(value, type) {
  if (typeof value !== 'string' || !new RegExp(`^gid://shopify/${type}/[0-9]{1,32}$`).test(value)) providerFail();
  return value;
}
function money(set) {
  const value = set?.shopMoney;
  if (!value || typeof value.amount !== 'string' || value.amount.length > 40 || !/^-?[0-9]+(?:\.[0-9]+)?$/.test(value.amount) || !/^[A-Z]{3}$/.test(value.currencyCode)) providerFail();
  return { amount: value.amount, currencyCode: value.currencyCode };
}
export function productRecord(node) {
  return { id: gid(node?.id, 'Product'), title: string(node.title), handle: string(node.handle, 255), status: string(node.status, 40), updatedAt: date(node.updatedAt), source: 'shopify-read-only' };
}
export function orderRecord(node) {
  if (!/^[A-Z]{3}$/.test(node?.currencyCode)) providerFail();
  const total = money(node.currentTotalPriceSet); const subtotal = money(node.currentSubtotalPriceSet); const tax = money(node.currentTotalTaxSet);
  if ([total, subtotal, tax].some(value => value.currencyCode !== node.currencyCode)) providerFail();
  if (node.test != null && typeof node.test !== 'boolean') providerFail();
  // Old snapshots/fixtures lack these fields. Missing evidence remains unknown,
  // never a fabricated receipt/refund amount or a presumed non-test sale.
  const reported = set => {
    if (set == null) return null;
    const result = money(set);
    if (result.currencyCode !== node.currencyCode) providerFail();
    return result;
  };
  return { id: gid(node.id, 'Order'), name: string(node.name, 255), createdAt: date(node.createdAt), updatedAt: date(node.updatedAt), currencyCode: node.currencyCode,
    displayFinancialStatus: node.displayFinancialStatus === null ? null : string(node.displayFinancialStatus, 40), displayFulfillmentStatus: string(node.displayFulfillmentStatus, 40),
    currentTotalPrice: total, currentSubtotalPrice: subtotal, currentTotalTax: tax,
    test: node.test ?? null, cancelledAt: node.cancelledAt == null ? null : date(node.cancelledAt),
    currentShippingPrice: reported(node.currentShippingPriceSet), currentTotalDiscounts: reported(node.currentTotalDiscountsSet),
    totalReceived: reported(node.totalReceivedSet), totalRefunded: reported(node.totalRefundedSet),
    source: 'shopify-read-only', mulchPaymentVerified: false, shopifyFulfillmentVerified: false };
}
export async function snapshot(provider, connection, token, kind, deadline, startedAt) {
  const isOrders = kind === 'orders';
  const query = isOrders ? ORDERS_QUERY : PRODUCTS_QUERY;
  const historical = isOrders && orderHistoryAccess(connection.scopes).orderWindowDays === null;
  const cutoff = historical ? null : new Date(startedAt - 60 * 86400000).toISOString();
  const upper = new Date(startedAt).toISOString();
  const records = []; const ids = new Set(); const cursors = new Set(); let after = null;
  for (let page = 0; page < 5; page++) {
    remaining(deadline);
    const data = await provider.read(connection.shop_domain, token, query, { after, ...(isOrders ? { query: `${cutoff ? `created_at:>=${cutoff} ` : ''}created_at:<=${upper}` } : {}) }, deadline);
    const result = data[kind];
    if (!result || !Array.isArray(result.nodes) || result.nodes.length > 200 || typeof result.pageInfo?.hasNextPage !== 'boolean') providerFail();
    for (const node of result.nodes) {
      const record = isOrders ? orderRecord(node) : productRecord(node);
      if (ids.has(record.id)) providerFail();
      if (isOrders && ((cutoff && Date.parse(record.createdAt) < Date.parse(cutoff)) || Date.parse(record.createdAt) > startedAt)) providerFail();
      ids.add(record.id); records.push(record);
    }
    if (!result.pageInfo.hasNextPage) return { records, truncated: false };
    const cursor = result.pageInfo.endCursor;
    if (typeof cursor !== 'string' || !cursor.length || cursor.length > 2048 || cursors.has(cursor) || result.nodes.length === 0) providerFail();
    cursors.add(cursor); after = cursor;
  }
  return { records, truncated: true };
}
