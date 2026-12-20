import type { Requester } from './api';
import { ApiError, storePath } from './api';
import type { Resource } from '../types';

export type SubscriptionCadence = 'weekly' | 'monthly' | 'quarterly';
export type SubscriptionTaxMode = 'inclusive' | 'exclusive';
export interface SubscriptionProduct { id: string; title: string; status: string }
export interface SubscriptionConfig {
  name: string; productId: string; cadence: SubscriptionCadence; discountPercent: number;
  trialDays: number; priceMinor: string; currency: 'usd'; taxMode: SubscriptionTaxMode; deliveryLeadDays?: number;
}
export interface SubscriptionPreview {
  currency: 'usd'; basePriceMinor: string; renewalPriceMinor: string; firstChargeMinor: string;
  billingPeriodDays: 7 | 30 | 90; taxMode: SubscriptionTaxMode; additionalInitialChargeMinor: '0';
  trialDays: number; cancelAtPeriodEnd: true; selfServiceRefunds: false; whopPlanId: null; canEnroll: false;
}
export interface SubscriptionOffer { item: Resource; preview: SubscriptionPreview | null; issues: string[] }
export interface SubscriberSetupDTO {
  storeId: string; currency: 'usd';
  shopify: { connected: boolean; shopDomain: string | null; lastSyncedAt: string | null; truncated: boolean };
  products: SubscriptionProduct[];
  whop: { accountCreated: boolean; verificationApproved: boolean; state: string; readyForSubscriptions: false };
  offers: SubscriptionOffer[]; liveEnrollment: false; message: string;
}
export interface SubscriptionDraft {
  title: string; name: string; productId: string; cadence: string; price: string;
  discountPercent: string; currency: string; taxMode: string;
  // null retains missing/invalid legacy values until an explicit bounded trial edit.
  trialDays: number | null;
  deliveryLeadDays?: string;
}
export interface SubscriberSetupScope { storeId: string; csrf: string; api: Requester; generation: number }
export interface SavedSubscriptionSelection { id: string; version: number }
export class SubscriberSetupReloadRequiredError extends Error {}
export const subscriptionCadences: ReadonlyArray<{ value: SubscriptionCadence; label: string; days: 7 | 30 | 90 }> = [
  { value: 'weekly', label: 'Every 7 days', days: 7 },
  { value: 'monthly', label: 'Every 30 days', days: 30 },
  { value: 'quarterly', label: 'Every 90 days', days: 90 },
];

/** USD decimal text to canonical cents. No floating-point monetary conversions. */
export function parseSubscriptionPrice(value: string): string | null {
  if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const minor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  return minor >= 100n && minor <= 100000000n ? minor.toString() : null;
}
function discountBasisPoints(value: string): bigint | null {
  if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  const basisPoints = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  return basisPoints <= 10000n ? basisPoints : null;
}
function validMinor(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d{0,8}$/.test(value) && BigInt(value) >= 100n && BigInt(value) <= 100000000n;
}
function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 100 && !/[<>\u0000-\u001f\u007f]/.test(value);
}
export function activeSubscriptionProducts(products: SubscriptionProduct[]): SubscriptionProduct[] {
  return products.filter(product => product.status === 'ACTIVE' && /^gid:\/\/shopify\/Product\/[1-9]\d{0,19}$/.test(product.id));
}
export function previewSubscription(config: SubscriptionConfig): SubscriptionPreview {
  const period = subscriptionCadences.find(item => item.value === config.cadence);
  const basisPoints = discountBasisPoints(String(config.discountPercent));
  if (!validMinor(config.priceMinor) || basisPoints === null || !period || config.currency !== 'usd' ||
      !['inclusive', 'exclusive'].includes(config.taxMode) || !Number.isSafeInteger(config.trialDays) || config.trialDays < 0 || config.trialDays > 90) {
    throw new Error('This offer does not match the supported USD controlled subscription terms (trial 0–90 days).');
  }
  const base = BigInt(config.priceMinor);
  // Match the shared order contract: round the aggregate discount half up in cents.
  const renewal = base - (base * basisPoints + 5000n) / 10000n;
  if (renewal < 100n) throw new Error('The discounted renewal price must be at least $1.00 USD.');
  return {
    currency: 'usd', basePriceMinor: base.toString(), renewalPriceMinor: renewal.toString(), firstChargeMinor: renewal.toString(),
    billingPeriodDays: period.days, taxMode: config.taxMode, additionalInitialChargeMinor: '0', trialDays: config.trialDays,
    cancelAtPeriodEnd: true, selfServiceRefunds: false, whopPlanId: null, canEnroll: false,
  };
}
export function validateSubscriptionConfig(config: SubscriptionConfig, products: SubscriptionProduct[]): string | null {
  const keys = ['name', 'productId', 'cadence', 'discountPercent', 'trialDays', 'priceMinor', 'currency', 'taxMode', 'deliveryLeadDays'];
  if (Object.keys(config).some(key => !keys.includes(key))) return 'Unsupported subscription configuration field.';
  if (!validText(config.name)) return 'Enter a subscription name of at most 100 plain-text characters.';
  if (!activeSubscriptionProducts(products).some(product => product.id === config.productId)) return 'Select a real ACTIVE product from this store’s saved Shopify products.';
  if (!subscriptionCadences.some(item => item.value === config.cadence)) return 'Choose Every 7 days, Every 30 days or Every 90 days.';
  if (typeof config.discountPercent !== 'number' || !Number.isFinite(config.discountPercent) || discountBasisPoints(String(config.discountPercent)) === null) return 'Discount must be 0–100 percent with at most two decimal places.';
  if (!Number.isSafeInteger(config.trialDays) || config.trialDays < 0 || config.trialDays > 90) return 'Trial days must be a whole number from 0 to 90.';
  if (!validMinor(config.priceMinor)) return 'Price must be canonical USD cents from 100 to 100000000.';
  if (config.currency !== 'usd') return 'Only USD is supported in this first recipe.';
  if (!['inclusive', 'exclusive'].includes(config.taxMode)) return 'Choose tax-inclusive or tax-exclusive pricing.';
  if (config.deliveryLeadDays !== undefined && (!Number.isSafeInteger(config.deliveryLeadDays) || config.deliveryLeadDays < 1 || config.deliveryLeadDays > 90)) return 'Requested dispatch lead days must be a whole number from 1 to 90, or omitted.';
  try { previewSubscription(config); } catch (error) { return error instanceof Error ? error.message : 'Invalid subscription price.'; }
  return null;
}
export function newSubscriptionDraft(): SubscriptionDraft {
  return { title: '', name: '', productId: '', cadence: 'monthly', price: '', discountPercent: '0', currency: 'usd', taxMode: 'exclusive', trialDays: 0 };
}
export function draftFromSubscriptionOffer(offer: SubscriptionOffer): SubscriptionDraft {
  const config = offer.item.config;
  const text = (key: string) => typeof config[key] === 'string' ? config[key] as string : '';
  const price = validMinor(config.priceMinor) ? `${BigInt(config.priceMinor) / 100n}.${String(BigInt(config.priceMinor) % 100n).padStart(2, '0')}` : '';
  return {
    title: offer.item.title, name: text('name'), productId: text('productId'), cadence: text('cadence'), price,
    discountPercent: typeof config.discountPercent === 'number' && Number.isFinite(config.discountPercent) ? String(config.discountPercent) : '',
    currency: text('currency'), taxMode: text('taxMode'),
    trialDays: typeof config.trialDays === 'number' && Number.isSafeInteger(config.trialDays) && config.trialDays >= 0 ? config.trialDays : null,
    ...(Object.hasOwn(config, 'deliveryLeadDays') ? { deliveryLeadDays: String(config.deliveryLeadDays) } : {}),
  };
}
export type SubscriptionDraftValidation = { error: string; config: null; preview: null } | { error: null; config: SubscriptionConfig; preview: SubscriptionPreview };
export function validateSubscriptionDraft(draft: SubscriptionDraft, products: SubscriptionProduct[]): SubscriptionDraftValidation {
  const fail = (error: string): SubscriptionDraftValidation => ({ error, config: null, preview: null });
  if (!validText(draft.title)) return fail('Enter an offer title of at most 100 plain-text characters.');
  if (draft.trialDays === null || !Number.isSafeInteger(draft.trialDays) || draft.trialDays < 0 || draft.trialDays > 90) return fail('Trial days must be a whole number from 0 to 90.');
  const priceMinor = parseSubscriptionPrice(draft.price);
  if (priceMinor === null) return fail('Enter a USD price from $1.00 to $1,000,000.00 using at most two decimal places.');
  const basisPoints = discountBasisPoints(draft.discountPercent);
  if (basisPoints === null) return fail('Discount must be 0–100 percent with at most two decimal places.');
  const config: SubscriptionConfig = {
    name: draft.name.trim(), productId: draft.productId, cadence: draft.cadence as SubscriptionCadence,
    priceMinor, discountPercent: Number(basisPoints) / 100, currency: draft.currency as 'usd', taxMode: draft.taxMode as SubscriptionTaxMode, trialDays: draft.trialDays,
  };
  if (draft.deliveryLeadDays !== undefined && draft.deliveryLeadDays !== '') {
    if (!/^[1-9][0-9]?$/.test(draft.deliveryLeadDays) || Number(draft.deliveryLeadDays) > 90) return fail('Requested dispatch lead days must be a whole number from 1 to 90, or left blank.');
    config.deliveryLeadDays = Number(draft.deliveryLeadDays);
  }
  const error = validateSubscriptionConfig(config, products);
  return error ? fail(error) : { error: null, config, preview: previewSubscription(config) };
}
export function isCurrentSubscriberSetupOperation(captured: SubscriberSetupScope, current: SubscriberSetupScope): boolean {
  return captured.storeId === current.storeId && captured.api === current.api && captured.csrf === current.csrf && captured.generation === current.generation;
}
export async function loadSubscriberSetup(api: Requester, storeId: string): Promise<SubscriberSetupDTO> {
  const data = await api<SubscriberSetupDTO>(storePath(storeId, 'subscriptions/setup'));
  if (data.storeId !== storeId || data.currency !== 'usd' || data.liveEnrollment !== false || data.whop.readyForSubscriptions !== false) {
    throw new Error('The saved subscription setup does not match this store or the draft-only recipe.');
  }
  return data;
}
/** Every await, including the post-save DB reload and parent callback, has a scope guard. */
export async function saveSubscriberSetupGuarded({ scope, current, draft, products, selected, onChanged }: {
  scope: SubscriberSetupScope; current: () => SubscriberSetupScope; draft: SubscriptionDraft; products: SubscriptionProduct[];
  selected: SavedSubscriptionSelection | null; onChanged: () => void | Promise<void>;
}): Promise<SubscriberSetupDTO | null> {
  const valid = () => isCurrentSubscriberSetupOperation(scope, current());
  if (!valid()) return null;
  const result = validateSubscriptionDraft(draft, products);
  if (result.error !== null) throw new Error(result.error);
  const path = storePath(scope.storeId, 'subscriptions/setup');
  // Ignore provider-like fields in the write response; the authoritative read is DB-only.
  try {
    await scope.api<unknown>(selected ? `${path}/${encodeURIComponent(selected.id)}` : path, {
      method: selected ? 'PUT' : 'POST', csrf: scope.csrf,
      body: { title: draft.title.trim(), config: result.config, ...(selected ? { version: selected.version } : {}) },
    });
  } catch (error) {
    if (!valid()) return null;
    if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.code !== 'invalid_response') throw error;
    throw new SubscriberSetupReloadRequiredError('The save outcome is uncertain and may have completed. Reload saved setup before editing or saving again; do not resubmit this draft blindly.');
  }
  if (!valid()) return null;
  let data: SubscriberSetupDTO;
  try { data = await loadSubscriberSetup(scope.api, scope.storeId); }
  catch (error) {
    if (!valid()) return null;
    throw new SubscriberSetupReloadRequiredError(`The offer was saved, but its saved setup could not be reloaded. Refresh saved setup before editing again. ${error instanceof Error ? error.message : ''}`);
  }
  if (!valid()) return null;
  try { await onChanged(); }
  catch {
    if (!valid()) return null;
    throw new SubscriberSetupReloadRequiredError('The offer was saved, but the dashboard refresh failed. Refresh saved setup before editing again.');
  }
  if (!valid()) return null;
  return data;
}
