import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CustomerAddressFields } from '../src/components/CustomerAddressFields';
import { addressFieldLabels, countryRegions, customerCountries, normalizeRegionForCountry } from '../src/lib/address-options';
import { CustomerPortalDelivery } from '../src/pages/CustomerPortal';
import { StoreCreator } from '../src/pages/Purchase';

test('customerCountries includes all Shopify countries with US pinned first and US regions match Shopify codes', () => {
  assert.equal(customerCountries[0].code, 'US');
  assert.equal(customerCountries[0].name, 'United States');
  assert.ok(customerCountries.length >= 200);
  const usRegions = countryRegions('US');
  assert.ok(usRegions.some(item => item.code === 'CA' && item.name === 'California'));
  assert.ok(usRegions.some(item => item.code === 'NY' && item.name === 'New York'));
  assert.equal(normalizeRegionForCountry('US', 'California'), 'CA');
  assert.equal(normalizeRegionForCountry('US', 'ny'), 'NY');
  assert.equal(normalizeRegionForCountry('CA', 'CA'), '');
  assert.equal(normalizeRegionForCountry('CA', 'Ontario'), 'ON');
});

test('US users see State dropdown and ZIP code while Canadian users see Province dropdown and Postal code', () => {
  const usLabels = addressFieldLabels('US');
  assert.equal(usLabels.region, 'State');
  assert.equal(usLabels.regionRequired, true);
  assert.equal(usLabels.postal, 'ZIP code');

  const caLabels = addressFieldLabels('CA');
  assert.equal(caLabels.region, 'Province');
  assert.equal(caLabels.regionRequired, true);
  assert.equal(caLabels.postal, 'Postal code');

  const usHtml = renderToStaticMarkup(
    <CustomerAddressFields
      purpose="shipping"
      value={{ line1: '', line2: '', city: '', region: 'CA', postalCode: '', country: 'US' }}
      onChange={() => {}}
    />
  );
  assert.match(usHtml, /<span>Country<\/span><select/);
  assert.match(usHtml, /<option value="US" selected="">United States<\/option>/);
  assert.match(usHtml, /<span>State<\/span><select/);
  assert.match(usHtml, /<option value="CA" selected="">California<\/option>/);
  assert.match(usHtml, /<span>ZIP code<\/span>/);
  assert.doesNotMatch(usHtml, /Country code|two-letter/i);

  const caHtml = renderToStaticMarkup(
    <CustomerAddressFields
      purpose="shipping"
      value={{ line1: '', line2: '', city: '', region: 'ON', postalCode: '', country: 'CA' }}
      onChange={() => {}}
    />
  );
  assert.match(caHtml, /<span>Province<\/span><select/);
  assert.match(caHtml, /<option value="ON" selected="">Ontario<\/option>/);
  assert.match(caHtml, /<span>Postal code<\/span>/);
});

test('CustomerPortalDelivery uses Country dropdown and US State dropdown instead of raw region/country text inputs', () => {
  const html = renderToStaticMarkup(
    <CustomerPortalDelivery
      delivery={{
        id: '11111111-1111-4111-8111-111111111111',
        subscriptionId: '22222222-2222-4222-8222-222222222222',
        state: 'scheduled',
        version: 1,
        deliveryAt: '2099-01-01T00:00:00.000Z',
        editable: true,
        address: { name: 'Buyer', line1: '123 Main', line2: '', city: 'Austin', region: 'TX', postalCode: '78701', country: 'US' },
        addressSummary: { country: 'US' },
      }}
      disabled={false}
      onSubmit={() => {}}
    />
  );
  assert.match(html, /<span>Country<\/span><select/);
  assert.match(html, /<span>State<\/span><select/);
  assert.match(html, /<option value="TX" selected="">Texas<\/option>/);
  assert.match(html, /<span>ZIP code<\/span>/);
  assert.doesNotMatch(html, /Country \(two-letter code\)|<span>region<\/span>/);
});

test('StoreCreator renders Declared country as a dropdown select instead of a raw two-letter text input', () => {
  const html = renderToStaticMarkup(
    <StoreCreator
      access={{
        hasAccess: true,
        verification: { configured: true, message: 'Verified' },
        entitlements: [{ id: 'ent-1', status: 'active', plan: 'standard', storeId: null, membershipId: 'mem_1' }],
      } as never}
      csrf="csrf-token"
      api={async () => ({}) as never}
      onCreated={async () => {}}
    />
  );
  assert.match(html, /<span>Declared country<\/span><select/);
  assert.match(html, /<option value="US" selected="">United States<\/option>/);
  assert.doesNotMatch(html, /2-letter ISO code|maxlength="2"/i);
});

test('main.tsx imports shopper-checkout.css for the customer portal route', () => {
  const mainSource = fs.readFileSync(path.resolve('src/main.tsx'), 'utf8');
  assert.match(
    mainSource,
    /import\('\.\/pages\/CustomerPortal'\),\s*import\('\.\/shopper-checkout\.css'\)/,
    'CustomerPortal route must import shopper-checkout.css so the customer portal stays styled'
  );
});
