import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Requester } from '../src/lib/api';
import { loadCheckoutDomains, mutateCheckoutDomains, checkoutDomainIsCurrent, parseCheckoutDomainsStatus,
  createCheckoutDomainShopperApi, CHECKOUT_DOMAIN_BUYER_POLICY } from '../src/lib/checkout-domains';
import { CheckoutDomainsPanel } from '../src/pages/CheckoutDomains';
const storeId = '123e4567-e89b-42d3-a456-426614174000';
const domainId = '123e4567-e89b-42d3-a456-426614174001';
const checkoutId = '123e4567-e89b-42d3-a456-426614174002';
const hostname = 'checkout.domain-merchant.com';
const origin = `https://${hostname}`;
const value = { storeId, sourceImplemented: true, nativeVerified: false, configured: true, schemaReady: true, available: false, registrationApproved: false,
  message: 'PRIVATE_PROVIDER_MESSAGE', domain: { id: domainId, hostname, state: 'pending', verified: false, available: false, issue: null,
    instructions: { ownership: { type: 'TXT', name: `_mulch-checkout.${hostname}`, value: `mulch-checkout-v1=${domainId}:${'A'.repeat(43)}` },
      routing: { type: 'CNAME', name: hostname, value: 'mulch-domain-runtime.onrender.com' }, removeAAAA: true, proxyMode: 'DNS only' },
    lastCheckedAt: null, verificationExpiresAt: null, ssl: { healthy: false, validFrom: null, expiresAt: null }, checkoutUrl: null } };
const apiReturning = (data: unknown): Requester => async <T,>() => data as T;

test('domain API issues only exact selected-store operations with CSRF and explicit confirmation', async () => {
  const calls: unknown[] = [];
  const api: Requester = async <T,>(path: string, options?: unknown) => { calls.push({ path, options }); return value as T; };
  const status = await loadCheckoutDomains(api, storeId); assert.doesNotMatch(status.message, /PRIVATE_PROVIDER/);
  await mutateCheckoutDomains(api, storeId, 'isolated-csrf', 'claim', hostname);
  await mutateCheckoutDomains(api, storeId, 'isolated-csrf', 'provision');
  await mutateCheckoutDomains(api, storeId, 'isolated-csrf', 'verify');
  await mutateCheckoutDomains(api, storeId, 'isolated-csrf', 'disable');
  assert.deepEqual(calls, [
    { path: `/api/stores/${storeId}/checkout-domain`, options: undefined },
    { path: `/api/stores/${storeId}/checkout-domain/claim`, options: { method: 'POST', csrf: 'isolated-csrf', body: { hostname, confirmed: true } } },
    { path: `/api/stores/${storeId}/checkout-domain/provision`, options: { method: 'POST', csrf: 'isolated-csrf', body: { confirmed: true, costAcknowledged: true } } },
    { path: `/api/stores/${storeId}/checkout-domain/verify`, options: { method: 'POST', csrf: 'isolated-csrf', body: {} } },
    { path: `/api/stores/${storeId}/checkout-domain/disable`, options: { method: 'POST', csrf: 'isolated-csrf', body: { confirmed: true } } }
  ]);
  await assert.rejects(mutateCheckoutDomains(api, storeId, '', 'verify'));
  await assert.rejects(mutateCheckoutDomains(api, storeId, '', 'provision'));
  await assert.rejects(mutateCheckoutDomains(api, storeId, 'isolated-csrf', 'claim', 'https://unrelated.com'));
});
test('foreign stores malformed snapshots and unearned availability fail closed', async () => {
  for (const patch of [{ storeId: domainId }, { available: 'true' }, { domain: { ...value.domain, hostname: 'https://private.com' } },
    { available: true, nativeVerified: true }, { domain: { ...value.domain, checkoutUrl: 'https://attacker.com/checkout' } },
    { domain: { ...value.domain, instructions: { ...value.domain.instructions, routing: { type: 'CNAME', name: hostname, value: 'unrelated.com' } } } },
    { domain: { ...value.domain, instructions: { ...value.domain.instructions, ownership: { ...value.domain.instructions.ownership, value: `mulch-checkout-v1=${storeId}:${'A'.repeat(43)}` } } } }]) {
    await assert.rejects(loadCheckoutDomains(apiReturning({ ...value, ...patch }), storeId));
  }
});
test('expired verification or failed refresh does not render a live checkout link', () => {
  const status = parseCheckoutDomainsStatus(value, storeId);
  const pending = renderToStaticMarkup(<CheckoutDomainsPanel status={status} csrfAvailable onVerify={() => {}} />);
  assert.match(pending, /Verify DNS and SSL/); assert.match(pending, /TXT ownership/); assert.match(pending, /CNAME routing/);
  assert.match(pending, /No domain purchase/); assert.doesNotMatch(pending, /Open verified checkout domain|PRIVATE_PROVIDER_MESSAGE/);
  const expired = { ...status, nativeVerified: true, available: true, domain: { ...status.domain!, state: 'verified' as const, verified: true, available: true,
    verificationExpiresAt: new Date(Date.now() - 60000).toISOString(), checkoutUrl: `${origin}/checkout`, ssl: { healthy: true, validFrom: new Date(0).toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString() } } };
  assert.equal(checkoutDomainIsCurrent(expired), false);
  assert.doesNotMatch(renderToStaticMarkup(<CheckoutDomainsPanel status={expired} />), /Open verified checkout domain/);
  const live = { ...expired, domain: { ...expired.domain, lastCheckedAt: new Date().toISOString(), verificationExpiresAt: new Date(Date.now() + 299000).toISOString() } };
  assert.equal(checkoutDomainIsCurrent(live), true);
  assert.match(renderToStaticMarkup(<CheckoutDomainsPanel status={live} />), /Open verified checkout domain/);
  assert.doesNotMatch(renderToStaticMarkup(<CheckoutDomainsPanel status={live} error="Failed status request" />), /Open verified checkout domain/);
});
test('unclaimed domain page requires permanent-claim confirmation and contains no draft-save or payment controls', () => {
  const empty = parseCheckoutDomainsStatus({ ...value, domain: null }, storeId);
  const html = renderToStaticMarkup(<CheckoutDomainsPanel status={empty} csrfAvailable onClaim={() => {}} />);
  assert.match(html, /No custom domain has been supplied/); assert.match(html, /Claim domain/);
  assert.match(html, /remain reserved to this store/); assert.match(html, /Your storefront domain stays on Shopify/);
  assert.doesNotMatch(html, /Save draft|Pay now|Refund|Transfer|Purchase domain/);
});
test('domain shopper adapter reuses existing validators, never stores credentials, and denies creation without genuine explicit consent', async () => {
  const calls: { path: string; init: RequestInit | undefined }[] = [];
  const fetcher: typeof fetch = async (input, init) => { calls.push({ path: String(input), init });
    return Response.json({ storeId, hostname, buyerPolicyVersion: CHECKOUT_DOMAIN_BUYER_POLICY,
      storeName: 'Isolated fixture store', sourceImplemented: true, paymentsEnabled: false, schemaReady: true }); };
  const api = createCheckoutDomainShopperApi({ fetcher, origin }); const signal = new AbortController().signal;
  assert.equal((await api.store(storeId, signal)).paymentsEnabled, false); assert.equal(calls[0].path, '/api/checkout-domain/store');
  assert.equal(calls[0].init?.credentials, 'omit'); assert.equal(calls[0].init?.redirect, 'error');
  const cart = { requestId: checkoutId, items: [{ variantId: 'gid://shopify/ProductVariant/1', quantity: 1 }] };
  const address = { country: 'US', state: 'NY', postal_code: '10001', city: 'New York', line1: '1 Isolated Test St' };
  const billing = { email: 'buyer@domain-merchant.com', name: 'Isolated fixture buyer', address };
  await assert.rejects(api.create(storeId, cart, billing, address, undefined, signal), /Explicit buyer checkout consent/);
  assert.equal(calls.length, 1);
  const allowed = createCheckoutDomainShopperApi({ fetcher, origin, isBuyerConsentAccepted: () => true });
  // The deliberate mock response is not a checkout: native summary validation
  // still rejects it, while we inspect the correctly wrapped consent request.
  await assert.rejects(allowed.create(storeId, cart, billing, address, undefined, signal));
  assert.equal(calls[1].path, '/api/checkout-domain/checkouts');
  const body = JSON.parse(calls[1].init!.body as string);
  assert.deepEqual(body.consent, { accepted: true, policyVersion: CHECKOUT_DOMAIN_BUYER_POLICY });
  assert.equal(body.checkout.requestId, checkoutId); assert.equal('storeId' in body, false);
  const foreign = createCheckoutDomainShopperApi({ fetcher: async () => Response.json({ storeId: domainId, hostname,
    buyerPolicyVersion: CHECKOUT_DOMAIN_BUYER_POLICY }), origin });
  await assert.rejects(foreign.store(storeId, signal));
});

test('disabled unclaimed domain page shows exact-service read-key and hostname requirements without implying native readiness', () => {
  const status = parseCheckoutDomainsStatus({ ...value, configured: false, domain: null,
    configuration: { readOnly: true, hostnameRequired: true, hostnameRule: 'PRIVATE_PROVIDER_INSTRUCTIONS',
      requirements: ['runtime_disabled', 'separate_render_read_key_required', 'exact_service_key_pin_required', 'read_only_key_confirmation_required'] } }, storeId);
  const html = renderToStaticMarkup(<CheckoutDomainsPanel status={status} csrfAvailable onClaim={() => {}} />);
  assert.match(html, /Operator configuration required/); assert.match(html, /separate workspace-scoped Render key/);
  assert.match(html, /not expose a per-service key-scope proof/); assert.match(html, /checkout.your-store-domain.com/);
  assert.match(html, /example is not a verified hostname/); assert.match(html, /customer account hostname/);
  assert.doesNotMatch(html, /PRIVATE_PROVIDER_INSTRUCTIONS|Open verified checkout domain/);
  assert.equal(checkoutDomainIsCurrent(status), false);
});
test('domain issue remediation is reconstructed locally and never renders provider-supplied instructions', () => {
  for (const issue of ['ownership_required', 'dns_target_mismatch', 'domain_registration_required', 'registration_unknown', 'render_unverified', 'tls_unhealthy', 'verification_unavailable', 'binding_changed', 'verification_expired', 'disabled']) {
    const status = parseCheckoutDomainsStatus({ ...value, domain: { ...value.domain, issue, state: 'blocked', action: 'PRIVATE_PROVIDER_KEY' } }, storeId);
    const html = renderToStaticMarkup(<CheckoutDomainsPanel status={status} />);
    assert.doesNotMatch(html, /PRIVATE_PROVIDER_KEY|Open verified checkout domain/);
    assert.ok(status.domain!.action.length > 30);
  }
});
test('foreign configuration requirements and inconsistent read-only or hostname claims fail closed', () => {
  for (const configuration of [
    { readOnly: true, hostnameRequired: false, requirements: ['PRIVATE_KEY'] },
    { readOnly: false, hostnameRequired: false, requirements: [] },
    { readOnly: true, hostnameRequired: true, requirements: [] },
    { readOnly: true, hostnameRequired: false, requirements: Array(21).fill('runtime_disabled') }
  ]) assert.throws(() => parseCheckoutDomainsStatus({ ...value, configuration }, storeId));
});
test('domain link requires a complete bounded SSL lease and all matching availability flags', () => {
  const now = Date.now();
  const liveValue = { ...value, nativeVerified: true, available: true, domain: { ...value.domain, state: 'verified', verified: true, available: true,
    lastCheckedAt: new Date(now - 1000).toISOString(), verificationExpiresAt: new Date(now + 299000).toISOString(),
    ssl: { healthy: true, validFrom: new Date(now - 60000).toISOString(), expiresAt: new Date(now + 86400000).toISOString() }, checkoutUrl: `${origin}/checkout` } };
  const status = parseCheckoutDomainsStatus(liveValue, storeId); assert.equal(checkoutDomainIsCurrent(status, now), true);
  for (const patch of [
    { lastCheckedAt: null }, { lastCheckedAt: new Date(now + 1000).toISOString() },
    { verificationExpiresAt: new Date(now + 600000).toISOString() }, { issue: 'verification_expired' },
    { checkoutUrl: null }, { ssl: { ...status.domain!.ssl, validFrom: new Date(now + 1000).toISOString() } },
    { ssl: { ...status.domain!.ssl, expiresAt: new Date(now + 1000).toISOString() } }
  ]) assert.equal(checkoutDomainIsCurrent({ ...status, domain: { ...status.domain!, ...patch } }, now), false);
  for (const patch of [{ available: false }, { nativeVerified: false }, { configured: false }, { sourceImplemented: false },
    { domain: { ...liveValue.domain, verified: false } }, { domain: { ...liveValue.domain, ssl: { ...liveValue.domain.ssl, healthy: false } } }]) {
    assert.throws(() => parseCheckoutDomainsStatus({ ...liveValue, ...patch }, storeId));
  }
});

test('reserved/private/rebinding-friendly hostnames cannot enter domain snapshots, claims or shopper origins', async () => {
  let calls = 0; const api: Requester = async <T,>() => { calls++; return value as T; };
  for (const host of ['checkout.merchant.internal', 'checkout.merchant.test', 'checkout.localhost', 'checkout.localtest.me', 'checkout.lvh.me',
    'checkout.nip.io', 'checkout.sslip.io', '127.0.0.1', 'checkout.merchant.com:443', 'checkout..merchant.com', `${'a'.repeat(64)}.merchant.com`]) {
    assert.throws(() => parseCheckoutDomainsStatus({ ...value, domain: { ...value.domain, hostname: host } }, storeId));
    await assert.rejects(mutateCheckoutDomains(api, storeId, 'isolated-csrf', 'claim', host));
    assert.throws(() => createCheckoutDomainShopperApi({ origin: `https://${host}` }));
  }
  assert.equal(calls, 0);
});

test('provisioning UI requires separate merchant confirmation and included-only acknowledgment; never auto-executes or claims native proof', () => {
  const status = parseCheckoutDomainsStatus({ ...value, registrationApproved: true, provisioningSchemaReady: true }, storeId);
  let provisions = 0;
  const html = renderToStaticMarkup(<CheckoutDomainsPanel status={status} csrfAvailable onProvision={() => { provisions++; }} onVerify={() => {}} />);
  assert.match(html, /Add only this chosen hostname/); assert.match(html, /no paid overage is approved/);
  assert.match(html, /Provision domain/); assert.match(html, /read-only bounded check/);
  assert.match(html, /disabled=""[^>]*>Provision domain/); assert.equal(provisions, 0);
  assert.doesNotMatch(html, /Open verified checkout domain|PRIVATE_PROVIDER_MESSAGE/);
  assert.equal(checkoutDomainIsCurrent(status), false);
  const unconfigured = renderToStaticMarkup(<CheckoutDomainsPanel status={parseCheckoutDomainsStatus(value, storeId)} csrfAvailable onProvision={() => {}} />);
  assert.match(unconfigured, /not configured or approved/);
  assert.match(unconfigured, /disabled=""[^>]*>Provision domain/);
});
test('unearned provisioning approval and malformed provisioning configuration fail closed', () => {
  for (const patch of [{ registrationApproved: true }, { registrationApproved: true, provisioningSchemaReady: false },
    { registrationApproved: true, provisioningSchemaReady: true, configured: false },
    { registrationApproved: true, provisioningSchemaReady: true, schemaReady: false }, { provisioningSchemaReady: 'true' }]) {
    assert.throws(() => parseCheckoutDomainsStatus({ ...value, ...patch }, storeId));
  }
  const status = parseCheckoutDomainsStatus({ ...value, configuration: { readOnly: true, hostnameRequired: false,
    requirements: ['domain_provisioning_schema_required','separate_render_provision_key_required','domain_capacity_exclusive_writer_required','domain_cost_approval_required'] } }, storeId);
  const html = renderToStaticMarkup(<CheckoutDomainsPanel status={status} />);
  assert.match(html, /migration 029/); assert.match(html, /Existing Render access/); assert.match(html, /atomic no-overage API flag/);
  assert.doesNotMatch(html, /Open verified checkout domain/);
});
