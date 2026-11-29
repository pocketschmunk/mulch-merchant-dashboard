const sandbox = import.meta.env?.VITE_MULCH_SANDBOX === 'yes';

function checkedSandboxUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.hostname !== 'sandbox.whop.com' || url.username || url.password || url.hash) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function billingLink(plan: 'standard' | 'premium'): string | null {
  if (!sandbox) return `https://pay.mulchcheckout.com/?plan=${plan}`;
  return checkedSandboxUrl(plan === 'standard' ? import.meta.env?.VITE_MULCH_SANDBOX_STANDARD_URL : import.meta.env?.VITE_MULCH_SANDBOX_PREMIUM_URL);
}

export const sandboxBilling = sandbox;
