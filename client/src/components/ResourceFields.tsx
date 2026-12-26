import { useRef } from 'react';
import type { Resource, ResourceKind } from '../types';
import { schemas } from '../lib/resourceSchemas';
import { merchantCountries } from '../lib/merchant-payments';
import { shippingMinorToUsd, shippingUsdToMinor } from '../lib/shipping-zone-input';
import { Field, Notice } from './UI';
interface Zone { country: string; rateMinor: string; freeOverMinor: string }
type ZoneAmount = 'rateMinor' | 'freeOverMinor';
export function ResourceFields({ kind, config, onChange, designs }: {
  kind: Exclude<ResourceKind, 'checkout-design'>;
  config: Record<string, unknown>;
  onChange: (config: Record<string, unknown>) => void;
  designs: Resource[];
}) {
  // Follow immutable zone objects, not row indexes: removal retains the right text,
  // while a cloned saved draft/store configuration starts with its stored values.
  const zoneInputs = useRef(new WeakMap<Zone, Partial<Record<ZoneAmount, string>>>());
  const set = (key: string, value: unknown) => onChange({ ...config, [key]: value });
  function setZone(index: number, key: keyof Zone, value: string, text?: string) {
    set('zones', (config.zones as Zone[]).map((zone, at) => {
      if (at !== index) return zone;
      const next = { ...zone, [key]: value };
      const inputs = { ...zoneInputs.current.get(zone) };
      if (key !== 'country' && text !== undefined) inputs[key] = text;
      zoneInputs.current.set(next, inputs);
      return next;
    }));
  }
  return <div className="form-grid">
    {schemas[kind].fields.map(field => {
      if (field.type === 'boolean') {
        return <label key={field.key} className="check-field">
          <input type="checkbox" checked={config[field.key] === true} onChange={event => set(field.key, event.target.checked)} />
          <span>{field.label}</span>
        </label>;
      }
      if (field.type === 'select') {
        const designSelect = kind === 'experiment' && ['variantA', 'variantB'].includes(field.key);
        return <Field label={field.label} hint={field.hint} key={field.key}>
          <select value={String(config[field.key] ?? '')} onChange={event => set(field.key, event.target.value)}>
            {designSelect && <option value="">Select an owned design</option>}
            {designSelect
              ? designs.map(design => <option value={design.id} key={design.id}>{design.title} · {design.status}</option>)
              : field.options?.map(value => <option key={value}>{value}</option>)}
          </select>
        </Field>;
      }
      if (field.type === 'textarea') {
        return <Field label={field.label} hint={field.hint} key={field.key}>
          <textarea rows={3} maxLength={field.maxLength ?? 4000} value={String(config[field.key] ?? '')} onChange={event => set(field.key, event.target.value)} />
        </Field>;
      }
      return <Field label={field.label} hint={field.hint} key={field.key}>
        <input type={field.type} min={field.min} max={field.max}
          step={field.type === 'number' ? field.integer ? 1 : '0.01' : undefined}
          maxLength={field.maxLength ?? 600} value={String(config[field.key] ?? '')}
          onChange={event => set(field.key, field.type === 'number' ? Number(event.target.value) : event.target.value)} />
      </Field>;
    })}
    {kind === 'survey' && <div className="span-all array-editor">
      <h3>Answer choices</h3>
      {(config.answers as string[]).map((answer, index) => <div className="row" key={index}>
        <Field label={`Answer ${index + 1}`}>
          <input value={answer} maxLength={200} onChange={event => set('answers', (config.answers as string[]).map((value, at) => at === index ? event.target.value : value))} />
        </Field>
        <button type="button" className="button small danger" onClick={() => set('answers', (config.answers as string[]).filter((_, at) => at !== index))}>Remove</button>
      </div>)}
      <button type="button" className="button small" disabled={(config.answers as string[]).length >= 20} onClick={() => set('answers', [...config.answers as string[], ''])}>Add answer</button>
    </div>}
    {kind === 'shipping' && <div className="span-all array-editor">
      <h3>Country zones</h3>
      <p className="muted">Enter rates and free-over thresholds in USD, for example 0.00. Saving only saves a draft; it does not activate shipping rates.</p>
      {(config.zones as Zone[]).map((zone, index) => <div className="shipping-zone" key={index}>
        <Field label="Country">
          <select required value={zone.country} onChange={event => setZone(index, 'country', event.target.value)}>
            <option value="">Select a country</option>
            {zone.country && !merchantCountries.some(country => country.code === zone.country) && <option value={zone.country}>{zone.country} (saved value)</option>}
            {merchantCountries.map(country => <option key={country.code} value={country.code}>{country.name}</option>)}
          </select>
        </Field>
        {(['rateMinor', 'freeOverMinor'] as const).map(key => {
          const text = zoneInputs.current.get(zone)?.[key] ?? shippingMinorToUsd(zone[key]);
          const invalid = typeof zone[key] !== 'string' || !/^\d+$/.test(zone[key]) || shippingUsdToMinor(text) === null;
          const validation = 'Enter a non-negative USD amount such as 0.00, with at most two decimal places.';
          return <Field key={key} label={key === 'rateMinor' ? 'Rate (USD)' : 'Free over (USD)'}>
            <input type="text" inputMode="decimal" placeholder="0.00" required maxLength={32} value={text} aria-invalid={invalid || undefined}
              ref={input => { input?.setCustomValidity(invalid ? validation : ''); }}
              onChange={event => {
                const text = event.target.value;
                // Empty minor text makes existing validateConfig reject every invalid edit.
                setZone(index, key, shippingUsdToMinor(text) ?? '', text);
              }}
              onBlur={() => { if (!invalid) setZone(index, key, zone[key], shippingMinorToUsd(zone[key])); }} />
            {invalid && <small className="error">{validation}</small>}
          </Field>;
        })}
        <button type="button" className="button small danger" onClick={() => set('zones', (config.zones as Zone[]).filter((_, at) => at !== index))}>Remove zone</button>
      </div>)}
      <button type="button" className="button small" disabled={(config.zones as Zone[]).length >= 100} onClick={() => set('zones', [...config.zones as Zone[], { country: '', rateMinor: '0', freeOverMinor: '0' }])}>Add country zone</button>
    </div>}
    {kind === 'experiment' && <div className="span-all">
      <Notice>Only owned Mulch checkout-design IDs are supported. Saved tests remain drafts; no experiment runtime or traffic allocation is activated.</Notice>
    </div>}
  </div>;
}
