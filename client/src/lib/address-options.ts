import rawRegions from './shopify-address-regions.json';

type RawRegionMap = Record<string, [string, string][]>;
const regionTable = rawRegions as unknown as RawRegionMap;

const FALLBACK_COUNTRY_NAMES: Record<string, string> = {
  AC: 'Ascension Island',
  AN: 'Netherlands Antilles',
  BQ: 'Caribbean Netherlands',
  CW: 'Curaçao',
  GG: 'Guernsey',
  IM: 'Isle of Man',
  JE: 'Jersey',
  MF: 'Saint Martin',
  PS: 'Palestinian Territories',
  SX: 'Sint Maarten',
  TA: 'Tristan da Cunha',
  XK: 'Kosovo',
};

const displayNames = typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
  ? new Intl.DisplayNames(['en'], { type: 'region' })
  : null;

export function customerCountryName(code: string): string {
  const upper = (code || '').trim().toUpperCase();
  if (!upper) return '';
  if (FALLBACK_COUNTRY_NAMES[upper]) return FALLBACK_COUNTRY_NAMES[upper];
  try {
    const resolved = displayNames?.of(upper);
    if (resolved && resolved !== upper) return resolved;
  } catch { /* Fall back to the uppercase code below. */ }
  return upper;
}

const PINNED_COUNTRIES = ['US', 'CA', 'GB', 'AU'] as const;

export type CountryOption = { code: string; name: string };
export type RegionOption = { code: string; name: string };

const allCountryOptions: CountryOption[] = Object.keys(regionTable)
  .map(code => ({ code, name: customerCountryName(code) }))
  .sort((a, b) => a.name.localeCompare(b.name));

const pinnedSet = new Set<string>(PINNED_COUNTRIES);

export const customerCountries: CountryOption[] = [
  ...PINNED_COUNTRIES
    .filter(code => code in regionTable)
    .map(code => ({ code, name: customerCountryName(code) })),
  ...allCountryOptions.filter(item => !pinnedSet.has(item.code)),
];

export function countryRegions(countryCode: string): RegionOption[] {
  const upper = (countryCode || '').trim().toUpperCase();
  const entries = regionTable[upper];
  if (!entries || entries.length === 0) return [];
  return entries.map(([name, code]) => ({ code, name }));
}

export function normalizeRegionForCountry(countryCode: string, currentValue: string): string {
  const trimmed = (currentValue || '').trim();
  if (!trimmed) return '';
  const options = countryRegions(countryCode);
  if (options.length === 0) return trimmed;
  const upper = trimmed.toUpperCase();
  const byCode = options.find(item => item.code.toUpperCase() === upper);
  if (byCode) return byCode.code;
  const byName = options.find(item => item.name.toUpperCase() === upper);
  if (byName) return byName.code;
  return '';
}

const STATE_COUNTRIES = new Set(['US', 'AU', 'MX', 'BR', 'IN', 'MY', 'NG']);

export type AddressFieldLabels = {
  region: string;
  regionPlaceholder: string;
  regionRequired: boolean;
  postal: string;
  postalPlaceholder: string;
};

export function addressFieldLabels(countryCode: string): AddressFieldLabels {
  const upper = (countryCode || '').trim().toUpperCase();
  const hasRegions = countryRegions(upper).length > 0;
  if (upper === 'US') {
    return {
      region: 'State',
      regionPlaceholder: 'Select a state',
      regionRequired: true,
      postal: 'ZIP code',
      postalPlaceholder: 'e.g. 94105',
    };
  }
  if (upper === 'CA') {
    return {
      region: 'Province',
      regionPlaceholder: 'Select a province',
      regionRequired: true,
      postal: 'Postal code',
      postalPlaceholder: 'e.g. M5V 2T6',
    };
  }
  if (hasRegions && STATE_COUNTRIES.has(upper)) {
    return {
      region: 'State',
      regionPlaceholder: 'Select a state',
      regionRequired: false,
      postal: 'Postal code',
      postalPlaceholder: '',
    };
  }
  if (hasRegions) {
    return {
      region: 'State / region',
      regionPlaceholder: 'Select a region (optional)',
      regionRequired: false,
      postal: 'Postal code',
      postalPlaceholder: '',
    };
  }
  return {
    region: 'State / province (optional)',
    regionPlaceholder: '',
    regionRequired: false,
    postal: 'Postal code',
    postalPlaceholder: '',
  };
}
