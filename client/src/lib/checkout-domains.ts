import type { Requester } from './api';
import { ApiError, storePath } from './api';
import { createShopperApi, ShopperError } from './shopper-checkout';
import type { ShopperApi } from './shopper-checkout';

export const CHECKOUT_DOMAIN_BUYER_POLICY = 'mulch-domain-checkout-2026-12-10';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const publicHostname = (value: string) => value.length <= 253 && HOST.test(value)
  && !/(?:^|\.)(?:localhost|local|internal|invalid|test|example|home|lan|onion)$/.test(value)
  && !/(?:^|\.)(?:localtest\.me|lvh\.me|nip\.io|sslip\.io)$/.test(value);
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const validDate = (value: unknown) => value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
export const checkoutDomainConfigurationActions: Record<string, string> = Object.freeze({
  runtime_disabled: 'The operator must review and explicitly enable the custom-domain runtime. It is currently disabled.',
  canonical_https_origin_required: 'Configure one exact canonical HTTPS merchant origin. The Render routing target is not an alternate merchant or customer login origin.',
  render_target_required: 'Configure the exact onrender.com hostname of the pinned checkout service; do not use a URL, another service or an IP address.',
  domain_schema_required: 'The operator must install and validate the existing domain reservation and immutable consent schema.',
  domain_provisioning_schema_required: 'The operator must install additive migration 029 for immutable provisioning attempts and native acceptance receipts.',
  shopify_ownership_provider_required: 'Connect the exact Shopify store so the runtime can read and verify its merchant-owned primary domain.',
  separate_render_read_provider_required: 'The operator must configure the separately approved read-only Render verification provider for the exact service.',
  separate_render_read_key_required: 'Supply a separate workspace-scoped Render key with service Read permission, or explicitly review and configure existing Render access with read-and-provision capability. Never discover or silently fall back to deployment credentials; do not grant environment-variable or secret-file access.',
  deployment_key_reuse_forbidden: 'The supplied domain credential duplicates another Render key without explicit review. Configure a separate credential, or deliberately confirm existing-key use and read-and-provision capability.',
  exact_service_key_pin_required: 'The operator must explicitly pin the domain read credential to the authorized checkout service in configuration.',
  read_only_key_confirmation_required: 'The operator must independently review and confirm the key’s workspace and read-only permissions, or explicitly confirm read-and-provision access. Render does not expose a per-service key-scope proof through these read endpoints.',
  separate_render_provision_key_required: 'Configure the domain provisioning credential explicitly. Existing Render access can be deliberately reviewed and configured; there is no automatic deployment-key fallback.',
  provision_key_reuse_forbidden: 'Review deliberate existing-key use and explicit read-and-provision capability, or configure a distinct provisioning credential.',
  exact_provision_service_pin_required: 'Pin provisioning to the existing authorized checkout service. No other service is writable.',
  provision_permissions_confirmation_required: 'Review native workspace service permissions for add/verify operations. This page does not change credential permissions.',
  domain_mutations_approval_required: 'The operator must explicitly enable hostname add/verify operations. Read-only verification remains available without them.',
  domain_cost_approval_required: 'The operator must approve included-capacity-only additions. No paid overage, plan change or domain purchase is authorized.',
  domain_capacity_exclusive_writer_required: 'The operator must control other workspace domain writers. Native inventory uses the conservative two-domain included allowance; exhausted, incomplete or failed inventory blocks additions. Render has no atomic no-overage API flag.'
});
const issueActions: Record<string, string> = Object.freeze({
  ownership_required: 'Keep the exact TXT ownership record below, wait for DNS propagation, then verify again.',
  dns_target_mismatch: 'Set one direct CNAME to the exact target below. Remove AAAA and conflicting A records, disable proxying, and allow letsencrypt.org and pki.goog in restrictive CAA records.',
  domain_registration_required: 'Configure explicitly scoped provisioning and included/free capacity, then confirm Provision domain. No paid overage is authorized. Read-only verification never adds a hostname.',
  registration_unknown: 'An earlier provider operation has an unknown outcome. The operator must reconcile the existing domain; do not retry or recreate it.',
  render_unverified: 'Wait for DNS propagation, then explicitly provision to trigger one native verification, or refresh this read-only check. Native acceptance is not TLS readiness.',
  tls_unhealthy: 'Wait for certificate issuance or renewal. TLS must authenticate this exact hostname on every observed target address beyond the routing lease.',
  verification_unavailable: 'A DNS, TLS or read-only provider check failed or timed out. Check permissions and DNS propagation, then wait at least 30 seconds before checking again.',
  binding_changed: 'The original store, primary domain or provider binding changed. Routing is blocked; ask the operator to review the permanent reservation without reassigning it.',
  verification_expired: 'The bounded routing proof expired. Run Verify DNS and SSL to refresh it. Verification does not activate payments.',
  disabled: 'This permanent reservation is disabled and cannot be reassigned. No DNS or Render domain was removed.'
});
const hostnameRule = 'Use one dedicated non-www checkout subdomain of this exact connected Shopify store’s verified merchant-owned primary domain. Do not change the Shopify storefront, canonical merchant origin or customer account hostname.';
const invalid = () => new ApiError(503, 'checkout_domain_snapshot_invalid', 'The checkout domain snapshot could not be verified. No live domain is confirmed.');
export type CheckoutDomain = {
  id: string; hostname: string; state: 'pending' | 'verified' | 'blocked' | 'disabled'; verified: boolean; available: boolean; issue: string | null; action: string;
  instructions: { ownership: { type: 'TXT'; name: string; value: string }; routing: { type: 'CNAME'; name: string; value: string };
    removeAAAA: true; proxyMode: 'DNS only'; caaAuthorities: string[]; message: string };
  lastCheckedAt: string | null; verificationExpiresAt: string | null;
  ssl: { healthy: boolean; validFrom: string | null; expiresAt: string | null }; checkoutUrl: string | null;
};
export type CheckoutDomainsStatus = { storeId: string; sourceImplemented: boolean; nativeVerified: boolean; configured: boolean;
  schemaReady: boolean; provisioningSchemaReady: boolean; domain: CheckoutDomain | null; available: boolean; registrationApproved: boolean; message: string;
  configuration: { readOnly: boolean; requirements: string[]; hostnameRequired: boolean; hostnameRule: string };
  capacity: CheckoutDomainCapacity | null };
export type CheckoutDomainCapacity = {
  state: 'ok' | 'warning' | 'full' | 'unavailable'; scope: 'workspace'; used: number | null; includedLimit: 2;
  remaining: number | null; conservative: true; extraDomainMonthlyUsd: '0.25'; estimatedMonthlyOverageUsd: string | null;
  checkedAt: string | null; inventoryComplete: boolean; automaticUpgrade: false;
};
const capacityState = (value: unknown): value is CheckoutDomainCapacity['state'] => value === 'ok' || value === 'warning' || value === 'full' || value === 'unavailable';
function parseCapacity(value: unknown): CheckoutDomainCapacity | null {
  if (value === undefined || value === null) return null;
  if (!record(value) || !capacityState(value.state) || value.scope !== 'workspace' || value.includedLimit !== 2 || value.conservative !== true
    || value.extraDomainMonthlyUsd !== '0.25' || value.automaticUpgrade !== false || typeof value.inventoryComplete !== 'boolean'
    || !validDate(value.checkedAt)) throw invalid();
  const used: number | null = value.used === null ? null : typeof value.used === 'number' ? value.used : (() => { throw invalid(); })();
  const remaining: number | null = value.remaining === null ? null : typeof value.remaining === 'number' ? value.remaining : (() => { throw invalid(); })();
  if (used !== null && (!Number.isSafeInteger(used) || used < 0) || remaining !== null && (!Number.isSafeInteger(remaining) || remaining < 0)) throw invalid();
  if (typeof value.estimatedMonthlyOverageUsd !== 'string' && value.estimatedMonthlyOverageUsd !== null) throw invalid();
  if (value.state === 'unavailable') {
    if (value.inventoryComplete || used !== null || remaining !== null || value.estimatedMonthlyOverageUsd !== null || value.checkedAt !== null) throw invalid();
  } else {
    if (!value.inventoryComplete || used === null || used > 2000 || remaining === null || remaining !== Math.max(0, 2 - used)
      || typeof value.checkedAt !== 'string' || !Number.isFinite(Date.parse(value.checkedAt))) throw invalid();
    const expectedState = remaining === 0 ? 'full' : remaining === 1 ? 'warning' : 'ok';
    const estimateMinor = Math.max(0, used - 2) * 25;
    if (value.state !== expectedState || value.estimatedMonthlyOverageUsd !== `${Math.floor(estimateMinor / 100)}.${String(estimateMinor % 100).padStart(2, '0')}`) throw invalid();
  }
  return { state: value.state, scope: 'workspace', used: used as number | null, includedLimit: 2, remaining: remaining as number | null,
    conservative: true, extraDomainMonthlyUsd: '0.25', estimatedMonthlyOverageUsd: value.estimatedMonthlyOverageUsd as string | null,
    checkedAt: value.checkedAt as string | null, inventoryComplete: value.inventoryComplete, automaticUpgrade: false };
}
export function checkoutDomainIsCurrent(status: CheckoutDomainsStatus | null, now = Date.now()): boolean {
  const domain = status?.domain;
  const checked = Date.parse(domain?.lastCheckedAt || ''), until = Date.parse(domain?.verificationExpiresAt || '');
  return !!status?.sourceImplemented && status.configured && status.schemaReady && status.available === true && status.nativeVerified === true
    && domain?.state === 'verified' && domain.verified === true && domain.available === true && domain.ssl.healthy === true
    && domain.issue === null && checked > 0 && checked <= now && until > now && until > checked && until <= checked + 300000
    && !!domain.ssl.validFrom && Date.parse(domain.ssl.validFrom) <= checked
    && !!domain.ssl.expiresAt && Date.parse(domain.ssl.expiresAt) >= until
    && domain.checkoutUrl === `https://${domain.hostname}/checkout`;
}
export function parseCheckoutDomainsStatus(value: unknown, storeId: string): CheckoutDomainsStatus {
  if (!UUID.test(storeId) || !record(value) || value.storeId !== storeId || !['sourceImplemented', 'nativeVerified', 'configured', 'schemaReady', 'available', 'registrationApproved'].every(key => typeof value[key] === 'boolean')) throw invalid();
  if (value.provisioningSchemaReady !== undefined && typeof value.provisioningSchemaReady !== 'boolean') throw invalid();
  if (value.registrationApproved && (value.provisioningSchemaReady !== true || value.schemaReady !== true || value.configured !== true)) throw invalid();
  let domain: CheckoutDomain | null = null;
  if (value.domain !== null) {
    const d = value.domain;
    if (!record(d) || typeof d.id !== 'string' || !UUID.test(d.id) || typeof d.hostname !== 'string' || !publicHostname(d.hostname)
      || !['pending', 'verified', 'blocked', 'disabled'].includes(String(d.state)) || typeof d.verified !== 'boolean' || typeof d.available !== 'boolean'
      || !(d.issue === null || (typeof d.issue === 'string' && /^[a-z_]{1,60}$/.test(d.issue)))
      || !validDate(d.lastCheckedAt) || !validDate(d.verificationExpiresAt) || !record(d.ssl) || typeof d.ssl.healthy !== 'boolean'
      || !validDate(d.ssl.validFrom) || !validDate(d.ssl.expiresAt) || !record(d.instructions)) throw invalid();
    const i = d.instructions;
    if (!record(i.ownership) || i.ownership.type !== 'TXT' || i.ownership.name !== `_mulch-checkout.${d.hostname}`
      || typeof i.ownership.value !== 'string' || !new RegExp(`^mulch-checkout-v1=${d.id}:[A-Za-z0-9_-]{43}$`).test(i.ownership.value)
      || !record(i.routing) || i.routing.type !== 'CNAME' || i.routing.name !== d.hostname || typeof i.routing.value !== 'string'
      || !/^[a-z0-9][a-z0-9-]*\.onrender\.com$/.test(i.routing.value) || i.removeAAAA !== true || i.proxyMode !== 'DNS only') throw invalid();
    if (d.checkoutUrl !== null && d.checkoutUrl !== `https://${d.hostname}/checkout`) throw invalid();
    domain = { id: d.id, hostname: d.hostname, state: d.state as CheckoutDomain['state'], verified: d.verified, available: d.available,
      issue: d.issue as string | null, action: issueActions[String(d.issue)] || 'Follow the DNS instructions, explicitly provision when configured, then check DNS and TLS readiness.',
      lastCheckedAt: d.lastCheckedAt as string | null, verificationExpiresAt: d.verificationExpiresAt as string | null,
      ssl: { healthy: d.ssl.healthy, validFrom: d.ssl.validFrom as string | null, expiresAt: d.ssl.expiresAt as string | null }, checkoutUrl: d.checkoutUrl as string | null,
      instructions: { ownership: { type: 'TXT', name: i.ownership.name as string, value: i.ownership.value },
        routing: { type: 'CNAME', name: d.hostname, value: i.routing.value }, removeAAAA: true, proxyMode: 'DNS only',
        caaAuthorities: ['letsencrypt.org', 'pki.goog'], message: 'Keep the TXT ownership record and point this dedicated subdomain to the exact Render CNAME. Remove AAAA records and use DNS-only mode. Do not change your Shopify storefront domain.' } };
  }
  const requirements: string[] = [];
  if (value.configuration !== undefined) {
    const c = value.configuration;
    if (!record(c) || typeof c.readOnly !== 'boolean' || c.readOnly !== !value.registrationApproved
      || typeof c.hostnameRequired !== 'boolean' || c.hostnameRequired !== !domain || !Array.isArray(c.requirements)
      || c.requirements.length > 20 || c.requirements.some(code => typeof code !== 'string' || !Object.hasOwn(checkoutDomainConfigurationActions, code))) throw invalid();
    requirements.push(...c.requirements as string[]);
  }
  const capacity = parseCapacity(value.capacity);
  const result: CheckoutDomainsStatus = { storeId, sourceImplemented: value.sourceImplemented as boolean, nativeVerified: value.nativeVerified as boolean,
    configured: value.configured as boolean, schemaReady: value.schemaReady as boolean, available: value.available as boolean,
    provisioningSchemaReady: value.provisioningSchemaReady === true,
    registrationApproved: value.registrationApproved as boolean, domain,
    configuration: { readOnly: !value.registrationApproved, requirements: [...new Set(requirements)], hostnameRequired: !domain, hostnameRule },
    capacity,
    message: !value.schemaReady ? 'Checkout domain schema is not installed.' : !value.configured ? 'Checkout domain verification providers are not configured.'
      : !domain ? 'No custom domain has been supplied or claimed.' : 'Verification is bounded and must be refreshed after DNS or certificate changes.' };
  if ((result.available || result.nativeVerified || domain?.verified || domain?.available || domain?.ssl.healthy)
    && (!result.sourceImplemented || !result.configured || !result.schemaReady || !result.available || !result.nativeVerified
      || !domain || domain.state !== 'verified' || !domain.verified || !domain.available || !domain.ssl.healthy || domain.issue !== null
      || !domain.lastCheckedAt || !domain.verificationExpiresAt || !domain.ssl.validFrom || !domain.ssl.expiresAt || !domain.checkoutUrl)) throw invalid();
  if (!domain?.verified && domain?.checkoutUrl) throw invalid();
  return result;
}
export async function loadCheckoutDomains(api: Requester, storeId: string): Promise<CheckoutDomainsStatus> {
  return parseCheckoutDomainsStatus(await api(storePath(storeId, 'checkout-domain')), storeId);
}
export async function mutateCheckoutDomains(api: Requester, storeId: string, csrf: string, action: 'claim' | 'provision' | 'verify' | 'disable', hostname?: string): Promise<CheckoutDomainsStatus> {
  if (!csrf || !UUID.test(storeId) || !['claim', 'provision', 'verify', 'disable'].includes(action)) throw invalid();
  if (action === 'claim' && (!hostname || !publicHostname(hostname))) throw new ApiError(400, 'invalid_checkout_domain', 'Enter a plain dedicated public checkout hostname.');
  const body = action === 'claim' ? { hostname, confirmed: true } : action === 'provision' ? { confirmed: true, costAcknowledged: true } : action === 'disable' ? { confirmed: true } : {};
  return parseCheckoutDomainsStatus(await api(storePath(storeId, `checkout-domain/${action}`), { method: 'POST', csrf, body }), storeId);
}

/** Parent can pass this as <ShopperCheckoutPage api={...}> on a verified custom
 * host. All existing cart/summary/exact-money/token validators stay unchanged.
 * The parent must obtain explicit buyer consent before create; default is deny.
 * There is no credential storage, direct provider call or payment activation.
 */
export function createCheckoutDomainShopperApi({ fetcher = fetch, origin = window.location.origin,
  isBuyerConsentAccepted = () => false }: { fetcher?: typeof fetch; origin?: string; isBuyerConsentAccepted?: () => boolean } = {}): ShopperApi {
  let url: URL; try { url = new URL(origin); } catch { throw invalid(); }
  if (url.protocol !== 'https:' || url.origin !== origin || url.port || !publicHostname(url.hostname)) throw invalid();
  const adapter: typeof fetch = async (input, init) => {
    if (typeof input !== 'string') throw invalid();
    const store = /^\/api\/shopper\/stores\/([^/]+)(\/checkouts)?$/.exec(input);
    const checkout = /^\/api\/shopper\/checkouts\/([^/]+)(\/pay)?$/.exec(input);
    if (store) {
      if (!UUID.test(store[1])) throw invalid();
      if (!store[2]) {
        const response = await fetcher('/api/checkout-domain/store', init);
        if (response.ok) {
          const value: unknown = await response.clone().json();
          if (!record(value) || value.storeId !== store[1] || value.hostname !== url.hostname || value.buyerPolicyVersion !== CHECKOUT_DOMAIN_BUYER_POLICY) throw invalid();
        }
        return response;
      }
      if (isBuyerConsentAccepted() !== true) throw new ShopperError('Explicit buyer checkout consent is required before preparing this checkout.');
      if (typeof init?.body !== 'string') throw invalid();
      return fetcher('/api/checkout-domain/checkouts', { ...init, body: JSON.stringify({ checkout: JSON.parse(init.body),
        consent: { accepted: true, policyVersion: CHECKOUT_DOMAIN_BUYER_POLICY } }) });
    }
    if (checkout && UUID.test(checkout[1])) return fetcher(`/api/checkout-domain/checkouts/${checkout[1]}${checkout[2] || ''}`, init);
    throw invalid();
  };
  return createShopperApi(adapter, origin);
}
