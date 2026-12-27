import regions from './shopify-address-regions.json' with { type: 'json' };
import { fail } from './security.js';

// Factual Shopify address code table, retrieved 2026-12-27:
// https://matrixify.app/documentation/shopify-address-countries-and-provinces/
// provinceCode is a code, not an arbitrary region name; deprecated province is
// deliberately not used. Never infer a region from ZIP, city, or another country.
const normalized = value => value.normalize('NFKD').replace(/\p{M}/gu, '').toUpperCase().replace(/\s+/gu, ' ').trim();
const countryRegions = new Map(Object.entries(regions).map(([country, entries]) => {
  const values = new Map();
  for (const [name, code] of entries) {
    for (const alias of [name, code]) {
      const key = normalized(alias), previous = values.get(key);
      if (previous !== undefined && previous !== code) throw new TypeError('Ambiguous province code table.');
      values.set(key, code);
    }
  }
  return [country, values];
}));

export function shopifyProvinceCode(country, state) {
  if (typeof country !== 'string' || !countryRegions.has(country) || typeof state !== 'string' || state.length > 250
    || /[\p{Cc}\p{Cf}]/u.test(state)) fail('shopper_address_region_invalid', 'Enter a valid state or province name or code for this country. No payment was submitted.', 400);
  const value = normalized(state);
  if (!value) return '';
  const code = countryRegions.get(country)?.get(value);
  if (code === undefined) fail('shopper_address_region_invalid', 'Enter a valid state or province name or code for this country, or leave it blank where the country does not use one. No payment was submitted.', 400);
  return code;
}
