import type { Requester } from './api';
import { storePath } from './api';

export type MerchantPaymentAction = 'connect' | 'refresh' | 'payouts';
export type MerchantTaxRemittedBy = 'whop' | 'self' | 'none';
export interface MerchantPaymentsStatus {
  environment: 'production';
  configured: boolean;
  ready: boolean;
  accountCreated: boolean;
  state: 'unconfigured' | 'unconnected' | 'provisioning' | 'verification_pending' | 'verified' | 'stale' | 'blocked';
  verificationApproved: boolean;
  registeredCountry?: string;
  taxRemittedBy?: MerchantTaxRemittedBy | null;
  checkedAt: string | null;
  requiredActions: string[];
  readyForPayments: false;
  message: string;
  url?: string;
  expiresAt?: string;
}
export interface MerchantPaymentScope {
  storeId: string;
  shopDomain: string;
  ownerId: string;
  csrf: string;
  generation: number;
}

// Public-domain ISO 3166 alpha-2 codes from the OS tzdata iso3166.tab.
// This is a country selector, not a claim that Whop supports every region.
export const merchantCountryCodes = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ');

export function merchantCountryName(code: string): string {
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code; }
  catch { return code; }
}
export const merchantCountries = merchantCountryCodes.map(code => ({ code, name: merchantCountryName(code) }))
  .sort((a, b) => a.name.localeCompare(b.name, 'en'));

export function isCurrentMerchantPaymentOperation(start: MerchantPaymentScope, current: MerchantPaymentScope): boolean {
  return start.storeId === current.storeId && start.shopDomain === current.shopDomain &&
    start.ownerId === current.ownerId && start.csrf === current.csrf && start.generation === current.generation;
}
export function merchantVerificationFresh(status: MerchantPaymentsStatus | null, now = Date.now()): boolean {
  if (!status || status.environment !== 'production' || !status.configured || !status.ready ||
      status.state !== 'verified' || status.verificationApproved !== true || !status.checkedAt) return false;
  const checked = Date.parse(status.checkedAt);
  return Number.isFinite(checked) && checked <= now && checked > now - 300_000;
}
export function canConnectMerchantPayments(status: MerchantPaymentsStatus | null, shopifyReady: boolean): boolean {
  return status?.environment === 'production' && status.configured === true && status.ready === true &&
    shopifyReady && status.state !== 'blocked';
}
export function safeMerchantWhopUrl(value: unknown, expiresAt: unknown, now = Date.now()): string | null {
  if (typeof value !== 'string' || value.length > 4096 || /[\\\s\u0000-\u001f\u007f]/.test(value) ||
      typeof expiresAt !== 'string') return null;
  const expires = Date.parse(expiresAt);
  if (!Number.isFinite(expires) || expires <= now) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.origin !== 'https://whop.com' || url.hostname !== 'whop.com' ||
        url.username || url.password || url.port || url.hash) return null;
    return url.href;
  } catch { return null; }
}
export function loadMerchantPayments(api: Requester, storeId: string): Promise<MerchantPaymentsStatus> {
  return api<MerchantPaymentsStatus>(storePath(storeId, 'merchant-onboarding'));
}
export function requestMerchantPaymentAction(
  api: Requester, scope: MerchantPaymentScope, action: MerchantPaymentAction, country?: string,
): Promise<MerchantPaymentsStatus> {
  if (!['connect', 'refresh', 'payouts'].includes(action)) throw new Error('Unsupported merchant onboarding action.');
  if (action === 'connect' && (!country || !merchantCountryCodes.includes(country))) {
    throw new Error('Select the registered country of the person or company being verified.');
  }
  return api<MerchantPaymentsStatus>(storePath(scope.storeId, 'connections/payments'), {
    method: 'POST', csrf: scope.csrf, body: { action, ...(action === 'connect' ? { country } : {}) },
  });
}
export function configureMerchantPaymentTax(
  api: Requester, scope: MerchantPaymentScope, taxRemittedBy: MerchantTaxRemittedBy,
): Promise<MerchantPaymentsStatus> {
  if (!['whop', 'self', 'none'].includes(taxRemittedBy)) throw new Error('Unsupported Whop tax remittance mode.');
  return api<MerchantPaymentsStatus>(storePath(scope.storeId, 'merchant-onboarding/tax'), {
    method: 'POST', csrf: scope.csrf, body: { taxRemittedBy },
  });
}
