import { createHash } from 'node:crypto';
import { AppError } from './security.js';
import { exactShop } from './shopify-security.js';
import { nativeShopifyDiagnostic, safeShopifyDiagnostic, safeOrderValidationMessage } from './sandbox-shopify-diagnostics.js';

// Wired only through the strictly guarded sandbox customer checkout service. No production configuration,
// credential lookup, payment call, fulfillment mutation or generic order input.
export const SANDBOX_ORDER_CONTRACT = Object.freeze({
  shop: 'mulch-integration-test.myshopify.com',
  shopId: 'gid://shopify/Shop/84411351291',
  apiVersion: '2026-10',
  amount: '10.00', currencyCode: 'USD',
  title: 'Mulch Whop sandbox test', quantity: 1,
  requiresShipping: false, taxable: false,
  gateway: 'mulch_whop_sandbox_external',
});
const CONTRACT = SANDBOX_ORDER_CONTRACT;
const MAX_REQUEST_MS = 7000;
const MAX_OPERATION_MS = 20000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MARKER_TAG = 'mulch-whop-sandbox';
const MESSAGES = Object.freeze({
  sandbox_shopify_input_invalid: 'Only the fixed no-money sandbox order contract is allowed.',
  sandbox_shopify_identity_invalid: 'Shopify did not verify the fixed sandbox shop and USD currency.',
  sandbox_shopify_scope_required: 'The sandbox Shopify installation must grant the required order scope.',
  sandbox_shopify_deadline: 'The bounded sandbox Shopify deadline was reached.',
  sandbox_shopify_unavailable: 'The sandbox Shopify read could not be verified. No order success is implied.',
  sandbox_shopify_rejected: 'Shopify rejected the sandbox order. No order success is implied.',
  sandbox_shopify_uncertain: 'The sandbox Shopify order outcome is uncertain. Reconcile the same checkout reference; do not resend the mutation.',
  sandbox_shopify_duplicate: 'Multiple Shopify orders match the sandbox reference. Stop for manual review.',
  sandbox_shopify_conflict: 'A Shopify order conflicts with the fixed sandbox contract. Stop for manual review.',
});
function error(code, details) {
  const status = code === 'sandbox_shopify_input_invalid' ? 400
    : code === 'sandbox_shopify_rejected' ? 422
      : ['sandbox_shopify_unavailable', 'sandbox_shopify_deadline'].includes(code) ? 503 : 409;
  return new AppError(code, MESSAGES[code], status, details);
}
function fail(code, details) { throw error(code, details); }
function plain(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}
function validRef(value) {
  // The parent must generate an opaque server reference, never use email/name.
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) fail('sandbox_shopify_input_invalid');
  return value;
}
export function sandboxCheckoutReference(checkoutId) {
  const digest = createHash('sha256').update(`mulch:sandbox-shopify-order:v1:${CONTRACT.shopId}:${validRef(checkoutId)}`).digest('hex');
  return `mulch-sandbox-checkout-${digest}`;
}
// Order tags have a smaller length limit than the third-party reference field.
// Keep the full digest as sourceIdentifier; the short tag is not a unique key.
function referenceTag(reference) { return `mulch-sbx-${reference.split('-').at(-1).slice(0, 24)}`; }
export function sandboxCheckoutOrderTag(checkoutId) { return referenceTag(sandboxCheckoutReference(checkoutId)); }
function input(value) {
  const required = ['shop', 'shopId', 'token', 'checkoutId', 'deadline'];
  const allowed = [...required, 'paymentId'];
  if (!plain(value) || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value, key))) fail('sandbox_shopify_input_invalid');
  // The parent already verifies the Whop event. Correlation metadata is allowed
  // here only for interface compatibility, never sent to or proven by Shopify.
  if (Object.hasOwn(value, 'paymentId') && (typeof value.paymentId !== 'string' || !/^pay_[A-Za-z0-9]{1,120}$/.test(value.paymentId))) fail('sandbox_shopify_input_invalid');
  // Validate before constructing any transport, even when a caller supplies one.
  try { exactShop(value.shop); } catch { fail('sandbox_shopify_input_invalid'); }
  if (value.shop !== CONTRACT.shop || value.shopId !== CONTRACT.shopId
    || typeof value.token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(value.token)
    || !Number.isSafeInteger(value.deadline)) fail('sandbox_shopify_input_invalid');
  const reference = sandboxCheckoutReference(value.checkoutId);
  if (value.deadline <= Date.now()) fail('sandbox_shopify_deadline');
  return { ...value, reference, deadline: Math.min(value.deadline, Date.now() + MAX_OPERATION_MS) };
}
function moneyBag(amount) {
  return { shopMoney: { amount, currencyCode: CONTRACT.currencyCode }, presentmentMoney: { amount, currencyCode: CONTRACT.currencyCode } };
}
function variables(reference) {
  return {
    order: {
      test: true, currency: CONTRACT.currencyCode, presentmentCurrency: CONTRACT.currencyCode,
      financialStatus: 'PAID', taxesIncluded: false,
      sourceIdentifier: reference, tags: [MARKER_TAG, referenceTag(reference)],
      lineItems: [{ title: CONTRACT.title, quantity: CONTRACT.quantity, priceSet: moneyBag(CONTRACT.amount), requiresShipping: false, taxable: false, giftCard: false }],
      transactions: [{ test: true, kind: 'SALE', status: 'SUCCESS', gateway: CONTRACT.gateway, amountSet: moneyBag(CONTRACT.amount) }],
    },
    options: { sendReceipt: false, sendFulfillmentReceipt: false, inventoryBehaviour: 'BYPASS' },
  };
}
export const SANDBOX_IDENTITY_QUERY = `query MulchSandboxOrderIdentity {
  shop { id myshopifyDomain currencyCode }
  currentAppInstallation { accessScopes { handle } }
}`;
const MONEY_SELECTION = 'shopMoney { amount currencyCode } presentmentMoney { amount currencyCode }';
// No customer, address, email, phone, note, order name, receipt or payment details.
const ORDER_SELECTION = `
  id test currencyCode presentmentCurrencyCode sourceIdentifier tags
  displayFinancialStatus displayFulfillmentStatus taxesIncluded requiresShipping cancelledAt
  totalPriceSet { ${MONEY_SELECTION} }
  subtotalPriceSet { ${MONEY_SELECTION} }
  totalTaxSet { ${MONEY_SELECTION} }
  currentTotalPriceSet { ${MONEY_SELECTION} }
  currentSubtotalPriceSet { ${MONEY_SELECTION} }
  currentTotalTaxSet { ${MONEY_SELECTION} }
  fulfillments(first: 1) { id }
  lineItems(first: 2) {
    nodes { title quantity currentQuantity requiresShipping taxable isGiftCard variant { id }
      originalUnitPriceSet { ${MONEY_SELECTION} }
    }
    pageInfo { hasNextPage }
  }
  transactions(first: 2) { test kind status gateway amountSet { ${MONEY_SELECTION} } }
`;
export const SANDBOX_ORDER_CREATE_MUTATION = `mutation MulchSandboxOrderCreate($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput!) {
  orderCreate(order: $order, options: $options) {
    order { ${ORDER_SELECTION} }
    userErrors { code field message }
  }
}`;
export const SANDBOX_ORDER_RECONCILE_QUERY = `query MulchSandboxOrderReconcile($query: String!) {
  orders(first: 2, query: $query) {
    nodes { ${ORDER_SELECTION} }
    pageInfo { hasNextPage }
  }
}`;
function hasErrors(result) {
  // SDK error objects and raw GraphQL arrays are both failure, even with data.
  return result?.errors !== undefined && result.errors !== null
    && (!Array.isArray(result.errors) || result.errors.length > 0);
}
function requireData(result, stage) {
  if (hasErrors(result)) fail('sandbox_shopify_unavailable', nativeShopifyDiagnostic(result, stage));
  if (!plain(result?.data)) fail('sandbox_shopify_unavailable', { stage, reason: 'invalid_response' });
  return result.data;
}
async function boundedResponse(response, signal, note) {
  if (!(response instanceof Response)) throw new Error('Invalid response');
  if (!response.ok) {
    note('http_rejected');
    void response.body?.cancel().catch(() => {});
    return new Response(null, { status: response.status, headers: response.headers });
  }
  if (response.headers.get('x-shopify-api-version') !== CONTRACT.apiVersion
    || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')
    || Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    note(response.headers.get('x-shopify-api-version') !== CONTRACT.apiVersion ? 'api_version_unverified'
      : Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES ? 'response_oversized' : 'content_type_unverified');
    void response.body?.cancel().catch(() => {});
    throw new Error('Unverified response');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing response');
  const chunks = []; let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE_BYTES) { note('response_oversized'); cancel(); throw new Error('Oversized response'); }
      chunks.push(Buffer.from(value));
    }
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
  return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
}
async function defaultTransportFactory(options) {
  const { createAdminApiClient } = await import('@shopify/admin-api-client');
  return createAdminApiClient(options);
}
function remaining(deadline) {
  const ms = deadline - Date.now();
  if (ms <= 0) fail('sandbox_shopify_deadline');
  return Math.min(ms, MAX_REQUEST_MS);
}
// The injected factory is a trusted, server-only SDK-shaped test seam. The
// default always uses the installed official SDK, never createProvider.read.
export function createSandboxShopifyOrders({ transportFactory = defaultTransportFactory } = {}) {
  if (typeof transportFactory !== 'function') fail('sandbox_shopify_input_invalid');
  async function request(context, operation, operationVariables, mutation = false) {
    const ms = remaining(context.deadline);
    const controller = new AbortController();
    const signal = controller.signal;
    const code = mutation ? 'sandbox_shopify_uncertain' : 'sandbox_shopify_unavailable';
    const stage = mutation ? 'create' : operation === SANDBOX_IDENTITY_QUERY ? 'identity' : 'lookup';
    const details = mutation ? { reference: context.reference, uncertain: true } : {};
    const observed = { stage };
    let timer; let networkCalls = 0;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(error(mutation ? code : 'sandbox_shopify_deadline', { ...details, stage, reason: 'deadline' }));
      }, ms);
    });
    try {
      return await Promise.race([timeout, (async () => {
        const client = await transportFactory({
          storeDomain: CONTRACT.shop, apiVersion: CONTRACT.apiVersion,
          accessToken: context.token, retries: 0, logger: () => {},
          customFetchApi: async (url, init) => {
            // A second fetch is forbidden even if SDK retry behavior changes.
            if (++networkCalls !== 1 || url !== `https://${CONTRACT.shop}/admin/api/${CONTRACT.apiVersion}/graphql.json` || init?.method !== 'POST') {
              observed.reason = 'transport_guard'; throw new Error('Invalid transport');
            }
            signal.throwIfAborted();
            const response = await fetch(url, { ...init, signal, redirect: 'error' });
            observed.httpStatus = response.status;
            return boundedResponse(response, signal, reason => { observed.reason = reason; });
          },
        }, { signal, deadline: context.deadline });
        signal.throwIfAborted();
        if (typeof client?.request !== 'function') throw new Error('Invalid transport');
        const result = await client.request(operation, { variables: operationVariables, retries: 0 });
        signal.throwIfAborted();
        if (hasErrors(result)) fail(code, { ...details, ...nativeShopifyDiagnostic(result, stage, observed) });
        return result;
      })()]);
    } catch (caught) {
      // Never propagate provider text, headers, token, request, stack or cause.
      if (caught instanceof AppError && caught.code === 'sandbox_shopify_deadline') throw caught;
      const diagnostic = safeShopifyDiagnostic(caught instanceof AppError ? caught.details : observed);
      fail(code, { ...details, stage, reason: diagnostic.reason || 'transport_failed', ...diagnostic });
    } finally { clearTimeout(timer); controller.abort(); }
  }
  async function verifyIdentity(context, write) {
    const data = requireData(await request(context, SANDBOX_IDENTITY_QUERY, {}), 'identity');
    if (data.shop?.id !== CONTRACT.shopId || data.shop.myshopifyDomain !== CONTRACT.shop || data.shop.currencyCode !== CONTRACT.currencyCode) fail('sandbox_shopify_identity_invalid', { stage: 'identity', reason: 'identity_mismatch' });
    const scopes = data.currentAppInstallation?.accessScopes;
    if (!Array.isArray(scopes) || scopes.some(scope => typeof scope?.handle !== 'string')) fail('sandbox_shopify_scope_required', { stage: 'identity', reason: 'scope_missing' });
    const handles = scopes.map(scope => scope.handle);
    if (write ? !handles.includes('write_orders') : !handles.some(handle => ['read_orders', 'write_orders'].includes(handle))) fail('sandbox_shopify_scope_required', { stage: 'identity', reason: 'scope_missing' });
  }
  async function lookup(context) {
    // OR catches either marker surviving an edit; do not filter test/status/money
    // since doing so could hide a conflicting real or changed order.
    const query = `tag:${referenceTag(context.reference)} OR tag:${context.reference} OR source_identifier:${context.reference}`;
    const data = requireData(await request(context, SANDBOX_ORDER_RECONCILE_QUERY, { query }), 'lookup');
    const connection = data.orders;
    if (!plain(connection) || !Array.isArray(connection.nodes) || connection.nodes.length > 2 || typeof connection.pageInfo?.hasNextPage !== 'boolean') fail('sandbox_shopify_unavailable', { stage: 'lookup', reason: 'invalid_response' });
    if (connection.nodes.length > 1 || connection.pageInfo.hasNextPage) fail('sandbox_shopify_duplicate', { reference: context.reference, stage: 'lookup', reason: 'duplicate' });
    if (!connection.nodes.length) return null;
    try { return normalize(connection.nodes[0], context.reference); }
    catch { fail('sandbox_shopify_conflict', { reference: context.reference, stage: 'proof', reason: 'contract_mismatch' }); }
  }
  async function reconcile(value) {
    const context = input(value);
    await verifyIdentity(context, false);
    return lookup(context);
  }
  async function create(value) {
    const context = input(value);
    await verifyIdentity(context, true);
    const prior = await lookup(context);
    if (prior) return prior;
    // An empty search after an ambiguous attempt does not prove non-creation.
    // The parent must call reconcile, not create, after a previous write began.
    // Only a brand-new persisted intent (or known noCreation rejection) may
    // normally reach this mutation. The separately owner-approved exact one-use
    // recovery also may do so, accepting residual duplicate risk; it never resets
    // the original marker. All calls are serialized by the per-shop advisory lock.
    const result = await request(context, SANDBOX_ORDER_CREATE_MUTATION, variables(context.reference), true);
    const uncertain = () => fail('sandbox_shopify_uncertain', { reference: context.reference, uncertain: true, stage: 'proof', reason: 'invalid_response' });
    if (hasErrors(result)) uncertain();
    const payload = result?.data?.orderCreate;
    if (!plain(payload) || !Array.isArray(payload.userErrors) || payload.userErrors.length > 250) uncertain();
    if (payload.userErrors.some(item => !plain(item) || typeof item.message !== 'string'
      || !(item.field === null || (Array.isArray(item.field) && item.field.every(part => typeof part === 'string'))))) uncertain();
    if (payload.userErrors.length) {
      if (payload.order !== null) uncertain();
      const diagnostic = nativeShopifyDiagnostic({ errors: payload.userErrors.map(item => ({ path: item.field, code: item.code, message: item.message })) }, 'create');
      const validationMessage = payload.userErrors.slice(0, 4).map(item => safeOrderValidationMessage(item.message, context.token)).filter(Boolean).join(' | ');
      fail('sandbox_shopify_rejected', { reference: context.reference, userErrorCount: payload.userErrors.length, noCreation: true,
        ...safeShopifyDiagnostic({ ...diagnostic, reason: 'user_errors', validationMessage }) });
    }
    let order;
    try { order = normalize(payload.order, context.reference); } catch { uncertain(); }
    return order;
  }
  return Object.freeze({ create, reconcile });
}
function exactMoney(set, amount) {
  for (const key of ['shopMoney', 'presentmentMoney']) {
    const money = set?.[key];
    const pattern = amount === '10.00' ? /^10(?:\.0{1,8})?$/ : /^0(?:\.0{1,8})?$/;
    if (money?.currencyCode !== CONTRACT.currencyCode || typeof money.amount !== 'string' || !pattern.test(money.amount)) throw new Error('Money mismatch');
  }
  return { amount, currencyCode: CONTRACT.currencyCode };
}
function normalize(node, reference) {
  if (!plain(node) || typeof node.id !== 'string' || !/^gid:\/\/shopify\/Order\/[1-9][0-9]{0,31}$/.test(node.id)
    || node.test !== true || node.currencyCode !== CONTRACT.currencyCode || node.presentmentCurrencyCode !== CONTRACT.currencyCode
    || node.sourceIdentifier !== reference || !Array.isArray(node.tags) || (!node.tags.includes(referenceTag(reference)) && !node.tags.includes(reference)) || !node.tags.includes(MARKER_TAG)
    || node.displayFinancialStatus !== 'PAID' || node.displayFulfillmentStatus !== 'UNFULFILLED' || node.requiresShipping !== false
    || node.taxesIncluded !== false || node.cancelledAt !== null || !Array.isArray(node.fulfillments) || node.fulfillments.length !== 0) throw new Error('Order mismatch');
  const line = node.lineItems?.nodes?.[0];
  if (!Array.isArray(node.lineItems?.nodes) || node.lineItems.nodes.length !== 1 || node.lineItems.pageInfo?.hasNextPage !== false
    || line.title !== CONTRACT.title || line.quantity !== 1 || line.currentQuantity !== 1 || line.requiresShipping !== false || line.taxable !== false
    || line.isGiftCard !== false || line.variant !== null) throw new Error('Line mismatch');
  exactMoney(line.originalUnitPriceSet, CONTRACT.amount);
  const transaction = node.transactions?.[0];
  if (!Array.isArray(node.transactions) || node.transactions.length !== 1 || transaction.test !== true || transaction.kind !== 'SALE'
    || transaction.status !== 'SUCCESS' || transaction.gateway !== CONTRACT.gateway) throw new Error('Transaction mismatch');
  const transactionAmount = exactMoney(transaction.amountSet, CONTRACT.amount);
  return {
    id: node.id, shop: CONTRACT.shop, shopId: CONTRACT.shopId, reference,
    // A safe display label, not the provider's potentially customer-bearing name.
    name: `Sandbox order ${node.id.split('/').at(-1)}`, total: CONTRACT.amount,
    sourceIdentifier: reference, test: true, currencyCode: CONTRACT.currencyCode,
    displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED',
    totalPrice: exactMoney(node.totalPriceSet, CONTRACT.amount),
    subtotalPrice: exactMoney(node.subtotalPriceSet, CONTRACT.amount),
    totalTax: exactMoney(node.totalTaxSet, '0.00'),
    currentTotalPrice: exactMoney(node.currentTotalPriceSet, CONTRACT.amount),
    currentSubtotalPrice: exactMoney(node.currentSubtotalPriceSet, CONTRACT.amount),
    currentTotalTax: exactMoney(node.currentTotalTaxSet, '0.00'),
    lineItem: { title: CONTRACT.title, quantity: 1, requiresShipping: false, taxable: false },
    transaction: { test: true, kind: 'SALE', status: 'SUCCESS', gateway: CONTRACT.gateway, amount: transactionAmount },
    source: 'shopify-sandbox-test', noMoney: true, mulchPaymentVerified: false, shopifyFulfillmentVerified: false,
  };
}
