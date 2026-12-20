import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { MerchantAiMcpPage } from '../src/pages/MerchantAiMcp';
import { askMerchantAi, issueMerchantAiToken, loadMerchantAi, readMerchantAiTool, revokeMerchantAiToken, validateMerchantAiAnswer, validateMerchantAiIssuedToken, validateMerchantAiStatus } from '../src/lib/merchant-ai-mcp';
import type { Requester } from '../src/lib/api';
import type { Store } from '../src/types';

const store: Store = { id: '11111111-1111-4111-8111-111111111111', name: 'Isolated client fixture', shopDomain: 'fixture.myshopify.com', country: 'US', plan: 'standard', planStatus: 'active', readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false }, lifetimeGrossMinor: '0', earnedBasisPoints: 280 };
const status = () => ({ storeId: store.id, implemented: true, nativeVerified: false, schemaReady: true,
  assistant: { configured: false, model: null, catalogVerified: false, nativeVerified: false },
  mcp: { configured: true, endpoint: '/api/merchant-mcp', protocolVersions: ['2025-06-18'], scopes: ['store.summary'], consentVersion: 'merchant-readonly-v1', readOnly: true, tokens: [] },
  limits: { readsPerMinute: 30, aiPerMinute: 4, aiRequestsPerDay: 40, aiTokenBudgetPerDay: 60000, maxQuestionCharacters: 2000, maxOutputTokens: 800 }, message: 'Production AI not configured; scoped read-only MCP is implemented.' });
const answer = () => ({ storeId: store.id, answer: 'The supplied ledger reports no counted orders.', model: 'mock-model', usageTokens: 100, reservedTokens: 5000,
  sources: { verified_fees: { storeId: store.id, source: 'shared-exact-money-fee-service', lifetimeGrossMinor: '900719925474099300000' } }, truncated: false, nativeVerified: false, readOnly: true, warning: 'Generated interpretation, no changes made.' });
const issued = () => ({ storeId: store.id, token: { id: 'token-id', name: 'Isolated fixture', scopes: ['store.summary'], createdAt: '2026-12-10T00:00:00Z', expiresAt: '2026-12-17T00:00:00Z', revokedAt: null }, secret: `mcp_${'A'.repeat(43)}`, warning: 'Shown once.' });
function api(returnValue: unknown, calls: unknown[] = []): Requester { return (async (path, options) => { calls.push({ path, options }); return returnValue; }) as Requester; }

test('status validates store identity and refuses unsupported readiness claims', () => {
  assert.equal(validateMerchantAiStatus(status(), store.id).assistant.configured, false);
  for (const invalid of [{ ...status(), storeId: 'foreign' }, { ...status(), nativeVerified: true }, { ...status(), schemaReady: false }, { ...status(), mcp: { ...status().mcp, endpoint: 'https://foreign.test' } }]) assert.throws(() => validateMerchantAiStatus(invalid, store.id));
});
test('load uses protected store API and does not configure or call an AI provider', async () => {
  const calls: unknown[] = []; const loaded = await loadMerchantAi(api(status(), calls), store.id); assert.equal(loaded.assistant.configured, false); assert.deepEqual(calls, [{ path: `/api/stores/${store.id}/ai-mcp`, options: undefined }]);
});
test('ask forwards explicit data-sharing consent, exact sources and CSRF to real backend', async () => {
  const calls: unknown[] = []; const input = { question: 'Recorded fees?', sources: ['verified_fees'] as const, accepted: true as const, period: '30d' };
  const response = await askMerchantAi(api(answer(), calls), store.id, 'fixture-csrf', { ...input, sources: [...input.sources] });
  assert.equal(response.sources.verified_fees && (response.sources.verified_fees as { lifetimeGrossMinor: string }).lifetimeGrossMinor, '900719925474099300000');
  assert.deepEqual(calls, [{ path: `/api/stores/${store.id}/ai-mcp/ask`, options: { method: 'POST', csrf: 'fixture-csrf', body: input } }]);
});
test('answer refuses different-store sources, provider actions and unbounded content', () => {
  assert.equal(validateMerchantAiAnswer(answer(), store.id).readOnly, true);
  for (const invalid of [{ ...answer(), storeId: 'other' }, { ...answer(), sources: { verified_fees: { storeId: 'other' } } }, { ...answer(), sources: { charge: { storeId: store.id } } }, { ...answer(), readOnly: false }, { ...answer(), answer: 'x'.repeat(6001) }, { ...answer(), usageTokens: 99999 }]) assert.throws(() => validateMerchantAiAnswer(invalid, store.id));
});
test('read tool executes protected server read independently of AI with no arbitrary URL', async () => {
  const calls: unknown[] = []; const read = await readMerchantAiTool(api({ storeId: store.id, source: 'verified-fee-ledger', revenueMinor: '100' }, calls), store.id, 'fixture-csrf', 'verified_analytics', '7d'); assert.equal(read.revenueMinor, '100');
  assert.deepEqual(calls, [{ path: `/api/stores/${store.id}/ai-mcp/tools`, options: { method: 'POST', csrf: 'fixture-csrf', body: { name: 'verified_analytics', arguments: { period: '7d' } } } }]);
  await assert.rejects(readMerchantAiTool(api({ storeId: 'other', source: 'ledger' }), store.id, 'csrf', 'verified_fees'), /different-store/);
});
test('token issuance uses explicit scopes, expiry, consent version and CSRF', async () => {
  const calls: unknown[] = []; const input = { name: 'Isolated fixture', scopes: ['store.summary'], expiresInDays: 7, accepted: true as const };
  assert.match((await issueMerchantAiToken(api(issued(), calls), store.id, 'fixture-csrf', input)).secret, /^mcp_/);
  assert.deepEqual(calls, [{ path: `/api/stores/${store.id}/ai-mcp/tokens`, options: { method: 'POST', csrf: 'fixture-csrf', body: { ...input, consentVersion: 'merchant-readonly-v1' } } }]);
  assert.throws(() => validateMerchantAiIssuedToken({ ...issued(), secret: 'not-a-token' }, store.id));
  assert.throws(() => validateMerchantAiIssuedToken({ ...issued(), token: { ...issued().token, scopes: ['payments.write'] } }, store.id));
});
test('revocation is a scoped protected DELETE and success is not assumed from any payload', async () => {
  const calls: unknown[] = []; await revokeMerchantAiToken(api({ storeId: store.id, revoked: true, id: 'token-id' }, calls), store.id, 'fixture-csrf', 'token-id');
  assert.deepEqual(calls, [{ path: `/api/stores/${store.id}/ai-mcp/tokens/token-id`, options: { method: 'DELETE', csrf: 'fixture-csrf', body: {} } }]);
  await assert.rejects(revokeMerchantAiToken(api({ storeId: store.id, revoked: false, id: 'token-id' }), store.id, 'csrf', 'token-id'), /not confirmed/);
});
test('new page renders working controls without fake operational data or initial AI calls', () => {
  let calls = 0; const requester: Requester = async () => { calls++; throw new Error('No SSR calls'); };
  const html = renderToStaticMarkup(<MerchantAiMcpPage store={store} api={requester} csrf="fixture-csrf" />);
  assert.equal(calls, 0); assert.match(html, /Ask assistant/); assert.match(html, /Read selected tool/); assert.match(html, /Create scoped token/); assert.match(html, /I consent/); assert.match(html, /Native integration not externally verified/);
  assert.doesNotMatch(html, /sample revenue|Live AI available|Bearer mcp_/i); assert.match(html, /disabled=""/);
});

test('gap: client refuses impossible configured/catalog states and unknown protocol claims', () => {
  for (const assistant of [{ configured: true, model: null, catalogVerified: false, nativeVerified: false }, { configured: false, model: null, catalogVerified: true, nativeVerified: false }, { configured: true, model: 'mcp_sensitive_model', catalogVerified: false, nativeVerified: false }]) assert.throws(() => validateMerchantAiStatus({ ...status(), assistant }, store.id));
  for (const protocolVersions of [[], ['future-version'], ['2025-06-18', '2025-06-18']]) assert.throws(() => validateMerchantAiStatus({ ...status(), mcp: { ...status().mcp, protocolVersions } }, store.id));
  assert.throws(() => validateMerchantAiStatus({ ...status(), apiKey: 'synthetic-secret' }, store.id));
});
test('gap: sensitive or raw evidence is rejected rather than rendered while exact money is retained', async () => {
  for (const extra of [{ customer: { email: 'synthetic-buyer@example.test' } }, { paymentId: 'synthetic-id' }, { bankAccount: 'synthetic' }, { raw: { credential: 'synthetic' } }, { note: `mcp_${'A'.repeat(43)}` }]) {
    await assert.rejects(readMerchantAiTool(api({ storeId: store.id, source: 'verified-fee-ledger', ...extra }), store.id, 'csrf', 'verified_fees'), /redacted/);
    assert.throws(() => validateMerchantAiAnswer({ ...answer(), sources: { verified_fees: { storeId: store.id, ...extra } } }, store.id));
  }
  assert.equal(validateMerchantAiAnswer(answer(), store.id).sources.verified_fees && (answer().sources.verified_fees.lifetimeGrossMinor), '900719925474099300000');
  assert.throws(() => validateMerchantAiAnswer({ ...answer(), sources: {} }, store.id));
  assert.throws(() => validateMerchantAiAnswer({ ...answer(), usageTokens: 0 }, store.id));
});
test('gap: token metadata rejects hidden secrets, duplicate grants, and malformed expiry', () => {
  for (const token of [{ ...issued().token, token_hash: 'synthetic-hash' }, { ...issued().token, scopes: ['store.summary', 'store.summary'] }, { ...issued().token, expiresAt: 'not-a-date' }]) assert.throws(() => validateMerchantAiIssuedToken({ ...issued(), token }, store.id));
});
