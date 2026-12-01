// Diagnostic-only helpers. They grant no access and never authorize a write/retry.
const STAGES = Object.freeze({ identity: 'identity read', lookup: 'order lookup', create: 'order mutation', proof: 'returned order proof' });
const REASONS = Object.freeze({
  graphql_rejected: 'GraphQL request rejected', protected_data_denied: 'protected-data access rejected',
  http_rejected: 'HTTP request rejected', transport_failed: 'transport could not be verified',
  transport_guard: 'transport guard rejected the request', api_version_unverified: 'API version could not be verified',
  content_type_unverified: 'response content type could not be verified', response_oversized: 'response exceeded the size bound',
  invalid_response: 'response shape could not be verified', deadline: 'request deadline reached',
  identity_mismatch: 'fixed shop or currency did not match', scope_missing: 'required order scope was not granted',
  contract_mismatch: 'matching order did not satisfy the fixed test contract', duplicate: 'multiple matching orders',
  user_errors: 'order-create validation rejected', no_match: 'no matching order currently returned',
});
const CODES = new Set(['ACCESS_DENIED', 'THROTTLED', 'MAX_COST_EXCEEDED', 'INTERNAL_SERVER_ERROR', 'SHOP_INACTIVE',
  'GRAPHQL_VALIDATION_FAILED', 'undefinedField', 'argumentNotAccepted', 'variableRequiresValidType', 'variableMismatch', 'missingRequiredArguments',
  'FULFILLMENT_SERVICE_INVALID', 'INVALID', 'INVENTORY_CLAIM_FAILED', 'PROCESSED_AT_INVALID',
  'REDUNDANT_CUSTOMER_FIELDS', 'SHOP_DORMANT', 'TAX_LINE_RATE_MISSING']);
const FIELDS = new Set(['shop', 'currentAppInstallation', 'accessScopes', 'orders', 'orderCreate', 'order',
  'id', 'test', 'currencyCode', 'presentmentCurrencyCode', 'sourceIdentifier', 'tags', 'displayFinancialStatus',
  'displayFulfillmentStatus', 'taxesIncluded', 'requiresShipping', 'cancelledAt', 'totalPriceSet', 'subtotalPriceSet',
  'totalTaxSet', 'currentTotalPriceSet', 'currentSubtotalPriceSet', 'currentTotalTaxSet', 'fulfillments', 'lineItems',
  'title', 'quantity', 'currentQuantity', 'taxable', 'isGiftCard', 'variant', 'originalUnitPriceSet', 'transactions',
  'kind', 'status', 'gateway', 'amountSet', 'priceSet', 'giftCard', 'shopMoney', 'presentmentMoney', 'amount',
  'currency', 'presentmentCurrency', 'financialStatus', 'options', 'inventoryBehaviour', 'sendReceipt', 'sendFulfillmentReceipt']);
const SCOPES = ['read_orders', 'write_orders', 'read_products', 'read_fulfillments',
  'read_assigned_fulfillment_orders', 'read_merchant_managed_fulfillment_orders', 'read_third_party_fulfillment_orders'];
const ERROR_CODES = new Set(['sandbox_order_uncertain', 'sandbox_shopify_input_invalid', 'sandbox_shopify_identity_invalid',
  'sandbox_shopify_scope_required', 'sandbox_shopify_deadline', 'sandbox_shopify_unavailable', 'sandbox_shopify_rejected',
  'sandbox_shopify_uncertain', 'sandbox_shopify_duplicate', 'sandbox_shopify_conflict', 'shopify_identity_invalid',
  'shopify_provider_unavailable', 'shopify_reauthorization_required', 'shopify_scope_invalid', 'shopify_sync_deadline',
  'shopify_binding_invalid', 'shopify_busy', 'shopify_not_configured', 'shopify_shop_invalid']);

// Only for native userErrors from the fixed no-customer order input. Scrub the
// actual access token BEFORE bounding text, never headers or a raw response.
export function safeOrderValidationMessage(value, token = '') {
  if (typeof value !== 'string' || !value.trim()) return '';
  if (value.length > 8192) return 'Validation message exceeded the safe size bound.';
  let text = value;
  if (typeof token === 'string' && token) {
    for (const secret of new Set([token, encodeURIComponent(token), JSON.stringify(token).slice(1, -1)])) {
      text = text.split(secret).join('[redacted credential]');
    }
  }
  text = text.replace(/https?:\/\/[^\s<>]+/gi, '[redacted URL]')
    .replace(/\b(?:shp[a-z]*_|(?:sk|rk|ws)_)[A-Za-z0-9_-]+/gi, '[redacted credential]')
    .replace(/\b(?:authorization|access[_ -]?token|client[_ -]?secret|api[_ -]?key|password)\s*[:=]\s*[^\s,;]+/gi, '[redacted credential]')
    .replace(/[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[redacted email]')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, value => FIELDS.has(value) || CODES.has(value) || SCOPES.includes(value) ? value : '[redacted identifier]')
    .replace(/\+?\d[\d .()-]{6,}\d/g, '[redacted number]')
    .replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, 1024);
}

export function safeShopifyDiagnostic(value = {}) {
  if (!value || typeof value !== 'object') return {};
  const out = {};
  if (Object.hasOwn(STAGES, value.stage)) out.stage = value.stage;
  if (Object.hasOwn(REASONS, value.reason)) out.reason = value.reason;
  if (Number.isInteger(value.httpStatus) && value.httpStatus >= 100 && value.httpStatus <= 599) out.httpStatus = value.httpStatus;
  if (CODES.has(value.providerCode)) out.providerCode = value.providerCode;
  if (FIELDS.has(value.field)) out.field = value.field;
  if (Array.isArray(value.requiredScopes)) {
    const scopes = SCOPES.filter(scope => value.requiredScopes.includes(scope));
    if (scopes.length) out.requiredScopes = scopes;
  }
  if (out.stage === 'create' && out.reason === 'user_errors') {
    const text = safeOrderValidationMessage(value.validationMessage);
    if (text) out.validationMessage = text;
  }
  return out;
}
export function nativeShopifyDiagnostic(result, stage, observed = {}) {
  const raw = result?.errors;
  const errors = (Array.isArray(raw) ? raw : Array.isArray(raw?.graphQLErrors) ? raw.graphQLErrors : []).slice(0, 4);
  const first = errors[0];
  const message = typeof first?.message === 'string' ? first.message.slice(0, 2048) : '';
  const path = Array.isArray(first?.path) ? first.path.slice(0, 16).reverse() : [];
  const reason = /protected.?customer.?data|not approved to access the (?:Order|LineItem) object/i.test(message)
    ? 'protected_data_denied' : errors.length ? 'graphql_rejected' : observed.reason
      || (raw?.networkStatusCode >= 400 || observed.httpStatus >= 400 ? 'http_rejected' : 'invalid_response');
  return safeShopifyDiagnostic({ ...observed, stage, reason,
    httpStatus: observed.httpStatus ?? raw?.networkStatusCode,
    providerCode: first?.extensions?.code ?? first?.code,
    field: FIELDS.has(first?.extensions?.fieldName) ? first.extensions.fieldName : path.find(part => FIELDS.has(part)),
    requiredScopes: SCOPES.filter(scope => new RegExp(`\\b${scope}\\b`).test(message)),
  });
}
export function sandboxShopifyDiagnosticMessage(error) {
  if (!ERROR_CODES.has(error?.code)) return '';
  const d = safeShopifyDiagnostic(error.details);
  const parts = [error.code];
  if (d.stage) parts.push(STAGES[d.stage]);
  if (d.reason) parts.push(REASONS[d.reason]);
  if (d.httpStatus) parts.push(`HTTP ${d.httpStatus}`);
  if (d.providerCode) parts.push(d.providerCode);
  if (d.field) parts.push(`field ${d.field}`);
  if (d.requiredScopes) parts.push(`required scope ${d.requiredScopes.join(', ')}`);
  if (d.validationMessage) parts.push(`validation: ${d.validationMessage}`);
  return `Shopify diagnostic: ${parts.join('; ')}.`;
}
