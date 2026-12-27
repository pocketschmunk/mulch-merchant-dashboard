import type { ShopifyMoney, ShopifyOrder, ShopifyStatus, Store } from '../types';
import type { Requester } from './api';
import { describeError, storePath } from './api';
import { canSyncShopify, shopifyAmount } from './shopify';
import { parseShopifyScopes } from './shopify-access';

export type ShopifySalesStore = Pick<Store, 'id' | 'shopDomain'>;
export const SHOPIFY_SALES_REFRESH_MS = 60_000;
export const SHOPIFY_SALES_PAGE_SIZE = 50;
export const SHOPIFY_SALES_UNKNOWN = 'Not reported / Refresh required';

// Local extensions keep the existing connector and ledger types unchanged.
export interface ShopifySalesStatus extends ShopifyStatus {
  storeId?: string;
  source?: 'shopify-read-only';
  canSync?: boolean;
  sync: ShopifyStatus['sync'] & { error?: string | null; lastSuccessAt?: string | null };
}
export interface ShopifySalesOrder extends ShopifyOrder {
  test?: boolean | null;
  cancelledAt?: string | null;
  totalReceived?: ShopifyMoney | null;
  totalRefunded?: ShopifyMoney | null;
  currentShippingPrice?: ShopifyMoney | null;
  currentTotalDiscounts?: ShopifyMoney | null;
}
export interface ShopifySalesCurrency {
  currencyCode: string;
  orders: number;
  ordersWithPayments: number | null;
  currentTotal: string | null;
  subtotal: string | null;
  tax: string | null;
  shipping: string | null;
  discounts: string | null;
  received: string | null;
  refunded: string | null;
  netReceived: string | null;
  averageReceived: string | null;
}
export interface ShopifySalesDTO extends ShopifySalesStatus {
  storeId: string;
  source: 'shopify-read-only';
  /** fullHistory describes eligible dates, never proof that every order was imported. */
  coverage: { windowDays: 60 | null; maxOrders: 1000; fullHistory: boolean; partial: boolean };
  items: ShopifySalesOrder[];
  summary: {
    importedOrders: number;
    liveOrders: number;
    testOrders: number;
    unclassifiedOrders: number;
    cancelledOrders: number;
    currencies: ShopifySalesCurrency[];
  };
}

const currencyFields = ['currentTotal', 'subtotal', 'tax', 'shipping', 'discounts', 'received', 'refunded', 'netReceived', 'averageReceived'] as const;
const countFields = ['importedOrders', 'liveOrders', 'testOrders', 'unclassifiedOrders', 'cancelledOrders'] as const;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const decimal = (value: unknown): value is string => typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value);
const currency = (value: unknown): value is string => typeof value === 'string' && /^[A-Z]{3}$/.test(value);
const timestamp = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));
const optionalTimestamp = (value: unknown) => value === undefined || value === null || timestamp(value);
const money = (value: unknown): boolean => record(value) && decimal(value.amount) && currency(value.currencyCode);
const optionalMoney = (value: unknown) => value === undefined || value === null || money(value);

function invalid(message = 'Shopify sales returned a malformed payload. No new snapshot was used.'): never { throw new Error(message); }

export function validateShopifySalesStatus(value: unknown, store: ShopifySalesStore): ShopifySalesStatus {
  if (!record(value)) invalid();
  if (value.shopDomain !== store.shopDomain || (value.storeId !== undefined && value.storeId !== store.id) ||
      (value.source !== undefined && value.source !== 'shopify-read-only')) {
    invalid('Shopify sales identity did not match the selected store and read-only source. No new snapshot was used.');
  }
  if (typeof value.configured !== 'boolean' || typeof value.connected !== 'boolean' || typeof value.status !== 'string' ||
      typeof value.apiVersion !== 'string' || !(value.orderWindowDays === 60 || value.orderWindowDays === null) || !Array.isArray(value.scopes) ||
      !value.scopes.every(scope => typeof scope === 'string') || (value.canSync !== undefined && typeof value.canSync !== 'boolean') ||
      (value.shopId !== undefined && typeof value.shopId !== 'string') || !record(value.sync)) invalid();
  // Top-level scopes are saved native grants, not merchantApp.scopes (requested configuration).
  // A disconnected historical snapshot can retain its granted window without proving current access.
  const nativeScopes = parseShopifyScopes(value.scopes);
  if ((value.connected && !nativeScopes) || (value.orderWindowDays === null && !nativeScopes?.includes('read_all_orders')) ||
      (value.orderHistory !== undefined && value.orderHistory !== (value.orderWindowDays === null ? 'all-available' : 'last-60-days')) ||
      (value.orderWriteRequested !== undefined && typeof value.orderWriteRequested !== 'boolean')) invalid();
  const sync = value.sync;
  if (typeof sync.state !== 'string' || !(sync.lastSyncedAt === null || timestamp(sync.lastSyncedAt)) ||
      !count(sync.products) || !count(sync.orders) || !optionalTimestamp(sync.lastSuccessAt) ||
      (sync.truncated !== undefined && typeof sync.truncated !== 'boolean') ||
      (sync.message !== undefined && typeof sync.message !== 'string') ||
      (sync.error !== undefined && sync.error !== null && typeof sync.error !== 'string')) invalid();
  if (value.merchantApp !== undefined) {
    const app = value.merchantApp;
    if (!record(app) || typeof app.enabled !== 'boolean' || typeof app.ready !== 'boolean' || typeof app.saved !== 'boolean' ||
        typeof app.applicationUrl !== 'string' || typeof app.callbackUrl !== 'string' ||
        !Array.isArray(app.scopes) || !app.scopes.every(scope => typeof scope === 'string') ||
        (app.clientId !== undefined && typeof app.clientId !== 'string')) invalid();
  }
  return value as unknown as ShopifySalesStatus;
}

export function validateShopifySales(value: unknown, store: ShopifySalesStore): ShopifySalesDTO {
  validateShopifySalesStatus(value, store);
  if (!record(value) || value.storeId !== store.id || value.source !== 'shopify-read-only') {
    invalid('Shopify sales identity did not match the selected store and read-only source. No new snapshot was used.');
  }
  const coverage = value.coverage, summary = value.summary;
  if (!record(coverage) || coverage.windowDays !== value.orderWindowDays || coverage.maxOrders !== 1000 ||
      typeof coverage.fullHistory !== 'boolean' || coverage.fullHistory && coverage.windowDays !== null ||
      typeof coverage.partial !== 'boolean' || !Array.isArray(value.items) || value.items.length > 1000 ||
      !record(summary) || !countFields.every(key => count(summary[key])) || !Array.isArray(summary.currencies)) invalid();
  const ids = new Set<string>();
  for (const item of value.items) {
    if (!record(item) || typeof item.id !== 'string' || !item.id || ids.has(item.id) || typeof item.name !== 'string' ||
        !timestamp(item.createdAt) || !timestamp(item.updatedAt) || !currency(item.currencyCode) ||
        !(item.displayFinancialStatus === null || typeof item.displayFinancialStatus === 'string') ||
        typeof item.displayFulfillmentStatus !== 'string' || item.source !== 'shopify-read-only' ||
        item.mulchPaymentVerified !== false || item.shopifyFulfillmentVerified !== false ||
        !money(item.currentTotalPrice) || !money(item.currentSubtotalPrice) || !money(item.currentTotalTax) ||
        (item.test !== undefined && item.test !== null && typeof item.test !== 'boolean') || !optionalTimestamp(item.cancelledAt) ||
        !['totalReceived', 'totalRefunded', 'currentShippingPrice', 'currentTotalDiscounts'].every(key => optionalMoney(item[key]))) invalid();
    ids.add(item.id);
  }
  const codes = new Set<string>();
  const currencies: ShopifySalesCurrency[] = summary.currencies.map((group: unknown) => {
    if (!record(group) || !currency(group.currencyCode) || codes.has(group.currencyCode) || !count(group.orders) ||
        !(group.ordersWithPayments === undefined || group.ordersWithPayments === null || count(group.ordersWithPayments)) ||
        !currencyFields.every(key => group[key] === undefined || group[key] === null || decimal(group[key]))) invalid();
    codes.add(group.currencyCode);
    // An absent legacy projection is unknown, never a manufactured zero. Do not sum rows or convert currencies.
    return { ...group, ordersWithPayments: group.ordersWithPayments ?? null,
      ...Object.fromEntries(currencyFields.map(key => [key, group[key] ?? null])) } as unknown as ShopifySalesCurrency;
  });
  return { ...value, summary: { ...summary, currencies } } as unknown as ShopifySalesDTO;
}

export function salesAmount(amount: string | null | undefined, currencyCode: string): string {
  return amount === undefined || amount === null ? SHOPIFY_SALES_UNKNOWN : shopifyAmount(amount, currencyCode);
}
export function salesMoney(value: ShopifyMoney | null | undefined): string {
  return value ? salesAmount(value.amount, value.currencyCode) : SHOPIFY_SALES_UNKNOWN;
}
export function salesSyncError(status: ShopifySalesStatus | null): string {
  if (!status) return '';
  if (status.sync.error || ['error', 'failed'].includes(status.sync.state)) {
    return status.sync.error || status.sync.message || 'Shopify sync failed. Previously imported snapshots were preserved; this refresh did not confirm success.';
  }
  return '';
}
export function salesLastSuccess(status: ShopifySalesStatus | null): string | null {
  if (!status) return null;
  const value = status.sync.lastSuccessAt !== undefined ? status.sync.lastSuccessAt : status.sync.lastSyncedAt;
  return timestamp(value) ? value : null;
}
export function hasShopifySalesImport(status: ShopifySalesStatus | null): boolean {
  return !!salesLastSuccess(status) && !['never', 'idle'].includes(status?.sync.state ?? 'never');
}
export function isShopifySalesStale(status: ShopifySalesStatus | null, now = Date.now()): boolean {
  const last = salesLastSuccess(status);
  return !last || now - Date.parse(last) >= SHOPIFY_SALES_REFRESH_MS;
}
export function canRefreshShopifySales(status: ShopifySalesStatus | null): boolean {
  return !!status && status.canSync !== false && canSyncShopify(status);
}

export function shopifySalesPage<T>(items: readonly T[], requestedPage: number) {
  const total = items.length, pages = Math.max(1, Math.ceil(total / SHOPIFY_SALES_PAGE_SIZE));
  const page = Math.max(1, Math.min(pages, Number.isFinite(requestedPage) ? Math.floor(requestedPage) : 1));
  const offset = (page - 1) * SHOPIFY_SALES_PAGE_SIZE;
  return { items: items.slice(offset, offset + SHOPIFY_SALES_PAGE_SIZE), total, page, pages,
    start: total ? offset + 1 : 0, end: Math.min(offset + SHOPIFY_SALES_PAGE_SIZE, total),
    hasPrevious: page > 1, hasNext: page < pages };
}

export interface ShopifySalesScope {
  store: ShopifySalesStore;
  api: Requester;
  csrf: string;
  generation: number;
  active: boolean;
  pending: boolean;
  stopped: boolean;
  initialized: boolean;
  connectionConfirmed: boolean;
  nextAutoAt: number;
  snapshot: ShopifySalesDTO | null;
  error: string;
  message: string;
}
export function createShopifySalesScope(store: ShopifySalesStore, api: Requester, csrf: string): ShopifySalesScope {
  return { store: { id: store.id, shopDomain: store.shopDomain }, api, csrf, generation: 0, active: false,
    pending: false, stopped: false, initialized: false, connectionConfirmed: false, nextAutoAt: 0, snapshot: null, error: '', message: '' };
}
export function matchesShopifySalesScope(scope: ShopifySalesScope, store: ShopifySalesStore, api: Requester, csrf: string): boolean {
  return scope.store.id === store.id && scope.store.shopDomain === store.shopDomain && scope.api === api && scope.csrf === csrf;
}
export function isCurrentShopifySales(current: ShopifySalesScope, captured: ShopifySalesScope, generation: number): boolean {
  return current === captured && captured.active && captured.generation === generation;
}
export function invalidateShopifySalesScope(scope: ShopifySalesScope): void {
  scope.active = false;
  scope.generation++;
  scope.pending = false;
}
export type ShopifySalesReason = 'initial' | 'auto' | 'manual';
export function shouldRequestShopifySales(scope: ShopifySalesScope, reason: ShopifySalesReason, visible: boolean, now: number): boolean {
  if (!scope.active || scope.pending || scope.stopped || !visible) return false;
  if (reason !== 'auto') return true;
  // A deferred hidden initial load is allowed on return, but an unconfirmed connection is never polled.
  return !scope.initialized || (scope.connectionConfirmed && now >= scope.nextAutoAt && isShopifySalesStale(scope.snapshot, now));
}

// A finite GET → optional bounded POST → GET operation. Visibility is checked before EVERY new request.
// The synchronous pending flag and captured generation are shared by initial, timer, focus and manual actions.
export async function runShopifySales(scope: ShopifySalesScope, options: {
  reason: ShopifySalesReason;
  visible: () => boolean;
  current: () => ShopifySalesScope;
  clock?: () => number;
  onChange?: (scope: ShopifySalesScope) => void;
}): Promise<void> {
  const clock = options.clock ?? Date.now;
  if (options.current() !== scope || !shouldRequestShopifySales(scope, options.reason, options.visible(), clock())) return;
  scope.pending = true;
  scope.initialized = true;
  scope.nextAutoAt = clock() + SHOPIFY_SALES_REFRESH_MS;
  const generation = ++scope.generation;
  const current = () => isCurrentShopifySales(options.current(), scope, generation);
  const mayRequest = () => current() && options.visible() && !scope.stopped;
  const publish = () => { if (current()) options.onChange?.(scope); };
  scope.error = ''; scope.message = ''; publish();
  try {
    const raw = await scope.api<unknown>(storePath(scope.store.id, 'shopify/sales'));
    if (!current()) return;
    const initial = validateShopifySales(raw, scope.store);
    scope.snapshot = initial;
    scope.connectionConfirmed = initial.configured && initial.connected && initial.status === 'connected';
    scope.error = salesSyncError(initial);
    publish();
    if (!mayRequest() || !canRefreshShopifySales(initial) ||
        (options.reason !== 'manual' && !isShopifySalesStale(initial, clock()))) return;
    if (!scope.csrf) throw new Error('Refresh required: sign in again to obtain a CSRF token before syncing Shopify.');
    const rawStatus = await scope.api<unknown>(storePath(scope.store.id, 'shopify/sales-refresh'), { method: 'POST', csrf: scope.csrf, body: {} });
    if (!current()) return;
    const status = validateShopifySalesStatus(rawStatus, scope.store);
    const syncError = salesSyncError(status);
    scope.error = syncError;
    scope.connectionConfirmed = status.configured && status.connected && status.status === 'connected';
    publish();
    // A HTTP 200 status may carry a failed sync. Still read the saved sales snapshot, not POST as sales.
    if (!mayRequest()) return;
    const rawRefreshed = await scope.api<unknown>(storePath(scope.store.id, 'shopify/sales'));
    if (!current()) return;
    const refreshed = validateShopifySales(rawRefreshed, scope.store);
    scope.snapshot = refreshed;
    scope.connectionConfirmed = refreshed.configured && refreshed.connected && refreshed.status === 'connected';
    scope.error = syncError || salesSyncError(refreshed);
    // Never claim success from a 2xx alone, a busy/never state, or a previously saved timestamp.
    if (!scope.error && ['completed', 'partial'].includes(status.sync.state) && hasShopifySalesImport(refreshed) &&
        !isShopifySalesStale(refreshed, clock()) && options.reason === 'manual') {
      scope.message = 'Shopify reported a successful bounded import. The saved sales snapshot has been refreshed.';
    }
    publish();
  } catch (error) {
    if (!current()) return;
    // Recognize status structurally as well as ApiError so alternate Requester wrappers still fail closed.
    if (record(error) && (error.status === 401 || error.status === 402)) {
      scope.stopped = true;
      scope.connectionConfirmed = false;
      scope.snapshot = null;
    }
    const detail = describeError(error);
    scope.error = scope.error ? `${scope.error} Saved snapshot read: ${detail}` : detail;
    scope.message = '';
    publish();
  } finally {
    if (current()) {
      scope.pending = false;
      scope.nextAutoAt = clock() + SHOPIFY_SALES_REFRESH_MS;
      publish();
    }
  }
}
