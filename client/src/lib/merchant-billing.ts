export type MerchantBillingEnvironment = 'production' | 'sandbox';

// Public, login-protected Whop entry points. No credentials, buyer IDs or
// privileged manage_url scope is needed. Never guess a sandbox portal path.
export function merchantBillingDestination(environment: MerchantBillingEnvironment) {
  if (environment !== 'production' && environment !== 'sandbox') throw new Error('Unknown merchant billing environment.');
  return environment === 'sandbox'
    ? { environment, url: 'https://sandbox.whop.com/' }
    : { environment, url: 'https://whop.com/@me/settings/memberships' };
}

export function shouldRecheckMerchantAccess(authenticated: boolean | undefined, gate: 'login' | 'purchase' | 'dashboard', visible = true): boolean {
  return authenticated === true && visible && (gate === 'dashboard' || gate === 'purchase');
}
