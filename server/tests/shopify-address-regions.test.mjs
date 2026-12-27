import test from 'node:test';
import assert from 'node:assert/strict';
import regions from '../src/shopify-address-regions.json' with { type: 'json' };
import { shopifyProvinceCode } from '../src/shopify-address-regions.js';

test('every published country-specific name and exact code maps to the same native code', () => {
  for (const [country, entries] of Object.entries(regions)) for (const [name, code] of entries) {
    assert.equal(shopifyProvinceCode(country, name), code);
    assert.equal(shopifyProvinceCode(country, code), code);
  }
});
test('full state names, lowercase codes and accents normalize without address inference', () => {
  for (const [country, value, code] of [['US','New York','NY'],['US','  ca  ','CA'],['CA','Québec','QC'],
    ['CA','quebec','QC'],['GB','England','ENG'],['AU','New South Wales','NSW'],['MX','Quintana Roo','Q ROO']]) {
    assert.equal(shopifyProvinceCode(country, value), code);
  }
});
test('empty optional region remains empty, never inferred from geography or another country', () => {
  for (const country of ['US','CA','DE','GB']) assert.equal(shopifyProvinceCode(country,''),'');
  assert.throws(() => shopifyProvinceCode('GB','CA'), { code:'shopper_address_region_invalid' });
  assert.throws(() => shopifyProvinceCode('US','Ontario'), { code:'shopper_address_region_invalid' });
});
test('unknown countries, arbitrary names, control characters and oversized values fail closed', () => {
  for (const [country,state] of [['XX',''],['US','Not a real province'],['US','CA\n'],['US','C\u200bA'],['US','A'.repeat(251)],['us','CA'],['US',null]]) {
    assert.throws(() => shopifyProvinceCode(country,state), { code:'shopper_address_region_invalid' });
  }
});
