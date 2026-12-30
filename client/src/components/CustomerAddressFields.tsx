import { Field } from './UI';
import { addressFieldLabels, countryRegions, customerCountries, normalizeRegionForCountry } from '../lib/address-options';

export type CustomerAddressValue = {
  name?: string;
  line1: string;
  line2?: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
};

export function CustomerAddressFields({
  value,
  onChange,
  purpose = 'shipping',
  includeName = false,
  disabled = false,
  readOnly = false,
}: {
  value: CustomerAddressValue;
  onChange: (next: CustomerAddressValue) => void;
  purpose?: 'billing' | 'shipping';
  includeName?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
}) {
  const country = (value.country || '').trim().toUpperCase();
  const regions = countryRegions(country);
  const labels = addressFieldLabels(country);
  const matchedRegion = regions.length > 0 ? normalizeRegionForCountry(country, value.region) : value.region;
  const hasUnlistedCountry = !!country && !customerCountries.some(item => item.code === country);

  function updateCountry(nextCountry: string) {
    const normalized = nextCountry.trim().toUpperCase();
    const nextRegion = normalizeRegionForCountry(normalized, value.region);
    onChange({ ...value, country: normalized, region: nextRegion });
  }

  return (
    <div className="shopper-fields">
      {includeName && (
        <div className="shopper-wide">
          <Field label="Recipient name">
            <input
              value={value.name || ''}
              onChange={event => onChange({ ...value, name: event.target.value })}
              autoComplete={`${purpose} name`}
              maxLength={120}
              disabled={disabled}
              readOnly={readOnly}
              required
            />
          </Field>
        </div>
      )}
      <div className="shopper-wide">
        <Field label="Country">
          <select
            value={country}
            onChange={event => updateCountry(event.target.value)}
            autoComplete={`${purpose} country`}
            disabled={disabled || readOnly}
            required
          >
            {!country && <option value="">Select a country</option>}
            {hasUnlistedCountry && <option value={country}>{country}</option>}
            {customerCountries.map(item => (
              <option key={item.code} value={item.code}>
                {item.name}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div className="shopper-wide">
        <Field label="Street address">
          <input
            value={value.line1 || ''}
            onChange={event => onChange({ ...value, line1: event.target.value })}
            autoComplete={`${purpose} address-line1`}
            maxLength={200}
            placeholder="Street and house number"
            disabled={disabled}
            readOnly={readOnly}
            required
          />
        </Field>
      </div>
      <div className="shopper-wide">
        <Field label="Apartment, suite, etc. (optional)">
          <input
            value={value.line2 || ''}
            onChange={event => onChange({ ...value, line2: event.target.value })}
            autoComplete={`${purpose} address-line2`}
            maxLength={200}
            disabled={disabled}
            readOnly={readOnly}
          />
        </Field>
      </div>
      <div className="shopper-wide shopper-fields-triple">
        <Field label="City">
          <input
            value={value.city || ''}
            onChange={event => onChange({ ...value, city: event.target.value })}
            autoComplete={`${purpose} address-level2`}
            maxLength={100}
            disabled={disabled}
            readOnly={readOnly}
            required
          />
        </Field>
        <Field label={labels.region}>
          {regions.length > 0 ? (
            <select
              value={matchedRegion}
              onChange={event => onChange({ ...value, region: event.target.value })}
              autoComplete={`${purpose} address-level1`}
              disabled={disabled || readOnly}
              required={labels.regionRequired}
            >
              <option value="">{labels.regionPlaceholder}</option>
              {regions.map(item => (
                <option key={item.code} value={item.code}>
                  {item.name}
                </option>
              ))}
            </select>
          ) : (
            <input
              value={value.region || ''}
              onChange={event => onChange({ ...value, region: event.target.value })}
              autoComplete={`${purpose} address-level1`}
              maxLength={100}
              disabled={disabled}
              readOnly={readOnly}
              required={labels.regionRequired}
            />
          )}
        </Field>
        <Field label={labels.postal}>
          <input
            value={value.postalCode || ''}
            onChange={event => onChange({ ...value, postalCode: event.target.value })}
            autoComplete={`${purpose} postal-code`}
            maxLength={32}
            placeholder={labels.postalPlaceholder}
            disabled={disabled}
            readOnly={readOnly}
            required
          />
        </Field>
      </div>
    </div>
  );
}
