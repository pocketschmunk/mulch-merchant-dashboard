import type { PaymentConnection } from '../types';
import type { Requester } from './api';
import { storePath } from './api';
import { sandboxBilling } from './billing-links';
import { SANDBOX_SHOPIFY_ORIGIN } from './sandbox-environment';

export const MERCHANT_FEE_POLICY_VERSION = 'mulch-2026-11-24-280-150-50';
export type MerchantAction = 'connect' | 'refresh' | 'payouts';
export interface MerchantEnvironment { origin: string; sandboxEnabled: boolean }
export function merchantEnvironment(): MerchantEnvironment {
  return { origin: typeof window === 'undefined' ? '' : window.location.origin, sandboxEnabled: sandboxBilling };
}
export function isSandboxMerchantEnvironment(context: MerchantEnvironment = merchantEnvironment()): boolean {
  // This is public UI identity, never authorization. The server still owns all paid/CSRF guards.
  return context.origin === SANDBOX_SHOPIFY_ORIGIN || context.sandboxEnabled === true;
}
function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

// The public contract contains provider text; the view intentionally does not.
export type MerchantEvidence = Omit<PaymentConnection, 'requiredActions' | 'message'> & { requiredActionCount: number };
export function readSandboxMerchantEvidence(value: unknown): MerchantEvidence | null {
  const data = record(value);
  if (!data || data.environment !== 'sandbox' || data.payoutStatus !== 'unavailable_in_sandbox' || data.readyForPayments !== false ||
      !['configured', 'accountCreated', 'verificationApproved', 'accountCountryMatches'].every(key => typeof data[key] === 'boolean') ||
      typeof data.state !== 'string' || !['unconnected', 'provisioning', 'verification_pending', 'verified', 'blocked', 'stale'].includes(data.state) ||
      typeof data.cardPaymentsStatus !== 'string' || !['active', 'inactive', 'pending', 'unavailable'].includes(data.cardPaymentsStatus) ||
      !(data.checkedAt === null || typeof data.checkedAt === 'string') || typeof data.message !== 'string' ||
      !Array.isArray(data.requiredActions) || !data.requiredActions.every(action => typeof action === 'string')) return null;
  if (data.state === 'verified' && (!data.verificationApproved || !data.accountCreated || !data.configured)) return null;
  let checkedAt: string | null = null;
  if (typeof data.checkedAt === 'string') {
    const time = Date.parse(data.checkedAt);
    if (Number.isFinite(time)) checkedAt = new Date(time).toISOString();
  }
  return {
    environment: 'sandbox', configured: data.configured as boolean, accountCreated: data.accountCreated as boolean,
    state: data.state as PaymentConnection['state'], verificationApproved: data.verificationApproved as boolean,
    cardPaymentsStatus: data.cardPaymentsStatus as PaymentConnection['cardPaymentsStatus'],
    accountCountryMatches: data.accountCountryMatches as boolean, checkedAt,
    requiredActionCount: data.requiredActions.length, payoutStatus: 'unavailable_in_sandbox', readyForPayments: false,
  };
}

export function safeSandboxMerchantUrl(response: unknown, context: MerchantEnvironment = merchantEnvironment(), now = Date.now()): string | null {
  const data = record(response);
  if (!data || data.environment !== 'sandbox' || !isSandboxMerchantEnvironment(context) || typeof data.url !== 'string') return null;
  const value = data.url;
  // Reject characters URL parsing can silently strip/normalize, including escaped controls.
  // Query keys and paths are deliberately unrestricted: hosted-session tokens are legitimate.
  if (!value || /[\s\\\u0000-\u001f\u007f-\u009f]/.test(value) || /%(?:0[0-9a-f]|1[0-9a-f]|7f)|%c2%(?:8[0-9a-f]|9[0-9a-f])/i.test(value) || value.includes('#')) return null;
  try {
    const url = new URL(value);
    const authority = /^https:\/\/([^/?#]+)/.exec(value)?.[1];
    if (authority !== 'sandbox.whop.com' || url.protocol !== 'https:' || url.hostname !== 'sandbox.whop.com' ||
        url.port || url.username || url.password || url.hash) return null;
    if (data.expiresAt !== undefined) {
      if (typeof data.expiresAt !== 'string' || !Number.isFinite(Date.parse(data.expiresAt)) || Date.parse(data.expiresAt) <= now) return null;
    }
    return value; // Only the exact response URL. Never construct, auto-open, or persist a provider link.
  } catch { return null; }
}

export function merchantStateLabel(status: MerchantEvidence): string {
  switch (status.state) {
    case 'unconnected': return 'Not connected';
    case 'provisioning': return 'Provisioning sandbox account';
    case 'verification_pending': return 'Awaiting verification';
    case 'verified': return 'Verified in sandbox only';
    case 'blocked': return 'Blocked — provider review required';
    case 'stale': return 'Status stale — refresh required';
  }
}
export function merchantVerificationLabel(status: MerchantEvidence): string {
  if (status.state === 'stale') return 'Not current — refresh required';
  if (status.state === 'blocked') return 'Not approved — review required';
  return status.verificationApproved && status.state === 'verified' ? 'Approved in sandbox only' : 'Pending / not approved';
}
export interface MerchantOnboardingState {
  busy: boolean; error: string; message: string; url: string | null; expiresAt: string | null;
  accepted: boolean; status: MerchantEvidence | null;
}
export function initialMerchantOnboardingState(): MerchantOnboardingState {
  return { busy: false, error: '', message: '', url: null, expiresAt: null, accepted: false, status: null };
}
interface MerchantControllerOptions {
  storeId: string; csrf: string; api: Requester; canMutate: boolean; sandbox: boolean;
  isCurrent: () => boolean; onChanged: () => Promise<void>; onState: (state: MerchantOnboardingState) => void;
  environment?: () => MerchantEnvironment;
}

// React-independent controller: each request owns a generation, including consent and finally/error paths.
// A keyed component disposes it on store/session changes; the current-selection predicate also protects
// the interval before old component cleanup. No mount requests, return-query claims, polling or timers.
export function createMerchantOnboardingController(options: MerchantControllerOptions) {
  let active = true; let generation = 0; let state = initialMerchantOnboardingState();
  const current = () => active && options.isCurrent();
  const publish = (next: Partial<MerchantOnboardingState>) => {
    if (!current()) return;
    state = { ...state, ...next }; options.onState(state);
  };
  async function run(action: MerchantAction | 'consent'): Promise<void> {
    if (!current() || state.busy || !options.canMutate || !options.csrf ||
        (action === 'consent' && !state.accepted) ||
        (action === 'payouts' && (options.sandbox || state.status?.environment === 'sandbox'))) return;
    const version = ++generation;
    const isCurrent = () => current() && generation === version;
    publish({ busy: true, error: '', message: '', url: null, expiresAt: null });
    try {
      const response = await options.api<unknown>(storePath(options.storeId, action === 'consent' ? 'consent' : 'connections/payments'), {
        method: 'POST', csrf: options.csrf,
        body: action === 'consent' ? { policyVersion: MERCHANT_FEE_POLICY_VERSION, accepted: true } : { action },
      });
      if (!isCurrent()) return;
      if (action === 'consent') {
        publish({ message: 'Fee-policy consent recorded. This is not payment connection or merchant verification.', accepted: false });
      } else {
        const status = readSandboxMerchantEvidence(response);
        if (!status) {
          publish({ status: null, message: 'No implemented merchant connection status was returned. No provider link is available; payments have not been activated.' });
          return; // Production/legacy responses fail closed; do not infer provider readiness from their text.
        }
        publish({ status, message: action === 'refresh' ? 'Sandbox verification status refreshed. No payment was created and live payments remain disabled.' : 'Sandbox connection response received. Complete any outstanding provider checks; live payments remain disabled.' });
        const data = record(response)!;
        if (action === 'connect' && data.url !== undefined) {
          const url = safeSandboxMerchantUrl(response, options.environment?.() ?? merchantEnvironment());
          if (url) publish({ url, expiresAt: typeof data.expiresAt === 'string' ? new Date(data.expiresAt).toISOString() : null });
          else publish({ error: 'No safe, current sandbox Whop link was returned. No external page was opened.' });
        }
        // Refresh never creates or displays a new hosted link; payouts are unavailable in sandbox.
      }
      if (!isCurrent()) return;
      await options.onChanged();
    } catch {
      if (isCurrent()) publish({ error: action === 'consent' ? 'Fee-policy consent could not be confirmed. Reload current store evidence before trying again.' : 'The merchant request or store reload could not be confirmed. Refresh verification explicitly before trying again; live payments remain disabled.' });
    } finally { if (isCurrent()) publish({ busy: false }); }
  }
  return {
    getState: () => state,
    connect: (action: MerchantAction) => run(action),
    consent: () => run('consent'),
    setAccepted: (accepted: boolean) => { if (!state.busy) publish({ accepted }); },
    activate: () => { active = true; },
    dispose: () => { active = false; generation++; state = initialMerchantOnboardingState(); },
  };
}
