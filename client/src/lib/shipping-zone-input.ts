// Dollar text is presentation only; shipping configuration keeps integer minor strings.
export function shippingUsdToMinor(text: string): string | null {
  if (text.trim() !== text || !/^(?:\d+(?:\.\d{0,2})?|\.\d{1,2})$/.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  return (BigInt(whole || '0') * 100n + BigInt(fraction.padEnd(2, '0'))).toString();
}

export function shippingMinorToUsd(value: string): string {
  // Keep malformed saved values visible instead of disguising them as zero.
  if (typeof value !== 'string' || value.trim() !== value || !/^\d+$/.test(value)) return String(value ?? '');
  const minor = BigInt(value);
  return `${minor / 100n}.${String(minor % 100n).padStart(2, '0')}`;
}
