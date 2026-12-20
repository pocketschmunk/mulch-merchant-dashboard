import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFile } from 'node:fs/promises';
import { CUSTOMER_TRACKING_POLICY, parseCustomerTrackingStatus, parseTrackingDestinations, saveTrackingDestination, verifyTrackingDestination, disconnectTrackingDestination } from '../src/lib/customer-tracking';
import { CustomerTrackingDestinations } from '../src/pages/CustomerTracking';
import type { Requester } from '../src/lib/api';
const STORE='6de52fbb-2b1e-4ee1-95ec-497cd54d9be7', ID='be62f1c7-a6d5-4fd5-ae1f-61ac6d15fdab';
const row=()=>({id:ID,provider:'meta' as const,destinationId:'123456',mode:'both' as const,credentialPresent:true,enabled:true,
  validationState:'local_valid' as const,checkedAt:null,nativeVerified:false as const,verificationMeaning:'local-format-only-not-provider-proof'});
const status=()=>parseCustomerTrackingStatus({implemented:true,nativeVerified:false,policyVersion:CUSTOMER_TRACKING_POLICY,firstParty:{available:true,schemaReady:true},
  scriptPath:`/api/tracking/stores/${STORE}/script.js`,destinations:[],delivery:[],destinationSchemaReady:true,credentialStorageReady:true,configuration:[row()]},STORE);

test('tracking configuration mutations use existing same-origin paid-owned CSRF API, never client provider fetches',async()=>{
  const calls:{path:string;options:unknown}[]=[];
  const requester:Requester=async <T,>(path:string,options?:unknown):Promise<T>=>{calls.push({path,options});return(path.endsWith('/disconnect')?{disconnected:true,nativeVerified:false}:{destination:row()}) as T;};
  await saveTrackingDestination(STORE,{requestId:ID,provider:'meta',destinationId:'123456',mode:'both',secret:'fixture-only-secret',graphVersion:'v27.0'},'actual-session-csrf',requester);
  await verifyTrackingDestination(STORE,ID,'actual-session-csrf',requester);await disconnectTrackingDestination(STORE,ID,'actual-session-csrf',requester);
  assert.deepEqual(calls.map(c=>c.path),[`/api/stores/${STORE}/customer-tracking/destinations`,`/api/stores/${STORE}/customer-tracking/destinations/${ID}/verify`,`/api/stores/${STORE}/customer-tracking/destinations/${ID}/disconnect`]);
  assert.ok(calls.every(c=>JSON.stringify(c.options).includes('actual-session-csrf')));assert.ok(calls.every(c=>(c.options as {method:string}).method==='POST'));
});
test('destination parser strips provider secrets/errors and never treats configured IDs or verification as native event proof',()=>{
  const parsed=parseTrackingDestinations([{...row(),secret:'must-not-render',credentials_ciphertext:'must-not-render',providerError:'buyer@example.test',verificationMeaning:'buyer@example.test'}]);
  assert.doesNotMatch(JSON.stringify(parsed),/must-not-render|buyer@|ciphertext|providerError/);assert.equal(parsed[0].nativeVerified,false);
  for(const patch of[{nativeVerified:true},{provider:'tiktok'},{destinationId:'https://evil.test'},{id:'foreign'},{validationState:'connected'}])assert.throws(()=>parseTrackingDestinations([{...row(),...patch}]));
  assert.throws(()=>parseTrackingDestinations([row(),row()]));
  const ads=parseTrackingDestinations([{...row(),provider:'google_ads',mode:'browser',destinationId:'AW-12345/Actual_Label',credentialPresent:false}]);assert.equal(ads[0].provider,'google_ads');
  assert.throws(()=>parseTrackingDestinations([{...row(),provider:'google_ads',destinationId:'G-TESTING'}]));
});
test('tracking settings expose only Meta channels, write-only credentials and honest verification/disconnect controls',()=>{
  const html=renderToStaticMarkup(<CustomerTrackingDestinations storeId={STORE} csrf="session-csrf" requester={async()=>{throw new Error('no SSR requests');}} status={status()} onChanged={async()=>{}}/>);
  assert.match(html,/Meta Pixel and Conversions API/);assert.match(html,/type="password"/);assert.match(html,/Save encrypted destination/);assert.match(html,/Verify configuration \(no reporting event\)/);
  assert.match(html,/Disconnect destination/);assert.match(html,/Pixel ID/);assert.match(html,/Meta CAPI access token/);assert.match(html,/Meta Graph API version/);
  assert.match(html,/Credential stored \(never returned\)/);assert.match(html,/Native event acceptance and reporting: unverified/);
  assert.match(html,/<option value="server" selected="">Conversions API only \(server\)/);
  assert.match(html,/<option value="browser">Meta Pixel only \(consented browser\)/);assert.match(html,/<option value="both">Meta Pixel \+ CAPI \(deduplicated\)/);
  assert.match(html,/same event ID for deduplication/);assert.match(html,/write-only, encrypted, and bound to this paid owned store/);
  assert.equal((html.match(/<select/g)??[]).length,1);
  assert.doesNotMatch(html,/Google|GA4|AW-ID|Measurement Protocol|collection region|Data Manager|must-not-render|fixture-only-secret|<fieldset disabled/);
});
test('merchant Meta panel hides existing Google destinations without deleting or changing compatibility rows',()=>{
  const current={...status(),configuration:parseTrackingDestinations([row(),
    {...row(),id:STORE,provider:'google',destinationId:'G-LEGACY1',mode:'server'},
    {...row(),id:'123e4567-e89b-42d3-a456-426614174001',provider:'google_ads',destinationId:'AW-12345/Legacy_Label',mode:'browser',credentialPresent:false}])};
  const before=JSON.stringify(current);
  const html=renderToStaticMarkup(<CustomerTrackingDestinations storeId={STORE} csrf="session-csrf" requester={async()=>{throw new Error('no SSR requests');}} status={current} onChanged={async()=>{}}/>);
  assert.match(html,/123456/);assert.doesNotMatch(html,/Google|GA4|G-LEGACY1|AW-12345|Legacy_Label/);
  assert.equal((html.match(/Disconnect destination/g)??[]).length,1);assert.equal((html.match(/Verify configuration \(no reporting event\)/g)??[]).length,1);
  assert.equal(JSON.stringify(current),before);assert.equal(current.configuration.length,3);
  const legacyOnly=renderToStaticMarkup(<CustomerTrackingDestinations storeId={STORE} csrf="session-csrf" requester={async()=>{throw new Error('no SSR requests');}} status={{...current,configuration:current.configuration.slice(1)}} onChanged={async()=>{}}/>);
  assert.match(legacyOnly,/No merchant Meta destination is configured/);assert.doesNotMatch(legacyOnly,/Disconnect destination|Verify configuration \(no reporting event\)|Google|G-LEGACY1|AW-12345/);
});
test('missing migration/key/CSRF disables credential submission rather than generating or storing fake destinations',()=>{
  const html=renderToStaticMarkup(<CustomerTrackingDestinations storeId={STORE} csrf="" requester={async()=>{throw new Error('no SSR requests');}} status={{...status(),destinationSchemaReady:false,credentialStorageReady:false}} onChanged={async()=>{}}/>);
  assert.match(html,/<fieldset disabled/);assert.match(html,/migration 028 is not installed/);assert.match(html,/encryption key is unavailable/);
});
test('only the existing integration tracking subsection receives session CSRF',async()=>{
  const code=await readFile(new URL('../src/pages/Dashboard.tsx',import.meta.url),'utf8');assert.match(code,/<CustomerTracking[^>]*storeId=\{storeId\} csrf=\{csrf\} requester=\{api\}/);
});
