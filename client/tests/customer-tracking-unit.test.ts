import test from 'node:test';
import assert from 'node:assert/strict';
import { CUSTOMER_TRACKING_POLICY, customerTrackingBrowser, customerTrackingScriptDescriptor, customerTrackingStatistics, customerTrackingStatus } from '../src/lib/customer-tracking';
import type { Requester } from '../src/lib/api';

const STORE = '6de52fbb-2b1e-4ee1-95ec-497cd54d9be7';
test('tracking helper uses existing protected merchant API requester, never a provider endpoint', async () => {
  const paths: string[] = [];
  const requester: Requester = async <T>(path: string): Promise<T> => { paths.push(path); return { implemented: true, nativeVerified: false,
    policyVersion: CUSTOMER_TRACKING_POLICY, firstParty: { available: false, schemaReady: false }, destinations: [], delivery: [],
    scriptPath: `/api/tracking/stores/${STORE}/script.js` } as T; };
  await customerTrackingStatus(STORE, requester);
  await customerTrackingStatistics(STORE, '7d', requester);
  assert.deepEqual(paths, [`/api/stores/${STORE}/customer-tracking`, `/api/stores/${STORE}/customer-tracking/statistics?period=7d`]);
});
test('script descriptor accepts only exact HTTPS application origin and canonical store UUID', () => {
  assert.deepEqual(customerTrackingScriptDescriptor(STORE, 'https://app.example.test'), {
    src: `https://app.example.test/api/tracking/stores/${STORE}/script.js`, crossOrigin: 'anonymous', referrerPolicy: 'origin',
  });
  for (const value of ['http://app.example.test', 'https://user:secret@app.example.test', 'https://app.example.test/', 'https://app.example.test?token=secret'])
    assert.throws(() => customerTrackingScriptDescriptor(STORE, value));
  assert.throws(() => customerTrackingScriptDescriptor('other-store', 'https://app.example.test'));
});
test('client only exposes the genuine installed current consent runtime', () => {
  assert.equal(customerTrackingBrowser({} as Window), null);
  assert.equal(customerTrackingBrowser({ MulchTracking: { policyVersion: 'old' } } as unknown as Window), null);
  const runtime = { policyVersion: CUSTOMER_TRACKING_POLICY, setConsent: () => {}, revoke: () => {} };
  assert.equal(customerTrackingBrowser({ MulchTracking: runtime } as unknown as Window), runtime);
});
