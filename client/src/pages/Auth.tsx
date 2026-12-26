import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { navigate } from '../lib/navigation';
import { checkoutPlanQuery, safeCheckoutPlan } from '../lib/onboarding-navigation';
import { NEW_PASSWORD_GUIDANCE, validateNewPassword } from '../lib/password-policy';
import { Brand, Field, Notice } from '../components/UI';
import type { Session } from '../types';
export type CheckoutPlan = 'standard' | 'premium';
const DEFAULT_CHECKOUT_ORIGIN = 'https://pay.mulchcheckout.com';
const PLAN_META: Record<CheckoutPlan, { name: string; price: string }> = {
  standard: { name: 'Standard', price: '$150/mo' },
  premium: { name: 'Premium', price: '$250/mo' },
};
export function parseCheckoutPlan(search: string): CheckoutPlan | null {
  const value = new URLSearchParams(search).get('plan');
  return value === 'standard' || value === 'premium' ? value : null;
}
export function currentCheckoutPlan(): CheckoutPlan | null {
  return typeof window === 'undefined' ? null : parseCheckoutPlan(window.location.search);
}
export function deriveSignupName(email: string): string {
  const local = email.trim().split('@')[0] ?? '';
  const cleaned = local.replace(/[\u0000-\u001f\u007f<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return cleaned || 'Mulch Merchant';
}
export function checkoutRedirectUrl(plan: CheckoutPlan, origin?: string | null): string {
  const base = origin && /^https:\/\/pay\.mulchcheckout\.com\/?$/i.test(origin) ? origin : DEFAULT_CHECKOUT_ORIGIN;
  const url = new URL('/', base);
  url.searchParams.set('plan', plan);
  return url.href;
}
const headings: Record<string, string> = {
  '/login': 'Sign in to Mulch', '/signup': 'Create your Mulch account', '/forgot-password': 'Reset your password',
  '/reset-password': 'Choose a new password', '/verify-email': 'Verify your email',
};
export async function submitAuthForm<T>(path: string, api: Requester, { name, email, password, token }: { name: string; email: string; password: string; token: string }): Promise<T> {
  const login = path === '/login', signup = path === '/signup', reset = path === '/reset-password', verify = path === '/verify-email';
  if (signup && (name.length > 80 || !name.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f<>]/.test(name))) {
    throw new Error('Name must be plain text, at most 80 characters.');
  }
  // Only new passwords use this policy. Existing login input remains unchanged.
  if (signup || reset) validateNewPassword(password);
  const endpoint = login ? 'login' : signup ? 'signup' : reset ? 'reset-password' : verify ? 'verify-email' : 'forgot-password';
  const body = login ? { email, password } : signup ? { name, email, password } : reset ? { token, password } : verify ? { token } : { email };
  return api<T>(`/api/auth/${endpoint}`, { method: 'POST', body });
}
export function AuthPage({ path, api, configured, onLogin, onResetSuccess, checkoutOrigin }: { path: string; api: Requester; configured: boolean | null; onLogin: (session: Session, checkoutPlan?: CheckoutPlan | null) => Promise<void>; onResetSuccess?: () => void; checkoutOrigin?: string | null }) {
  const [email, setEmail] = useState(''); const [name, setName] = useState(''); const [password, setPassword] = useState('');
  const [passwordVisible, setPasswordVisible] = useState(false);
  const [token, setToken] = useState(() => new URLSearchParams(window.location.search).get('token') ?? '');
  const [selectedPlan, setSelectedPlan] = useState<CheckoutPlan | null>(() => {
    if (typeof window === 'undefined') return null;
    let remembered: string | null = null;
    try { remembered = window.sessionStorage.getItem('mulch-checkout-plan-v1'); } catch { /* optional continuation only */ }
    return parseCheckoutPlan(window.location.search) ?? safeCheckoutPlan(remembered);
  });
  const [busy, setBusy] = useState(false); const [message, setMessage] = useState(''); const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const login = path === '/login', signup = path === '/signup', reset = path === '/reset-password', verify = path === '/verify-email';
  const checkoutSignup = signup && selectedPlan !== null;
  const planSuffix = selectedPlan ? `?plan=${selectedPlan}` : '';
  useEffect(() => { setPasswordVisible(false); }, [path]);
  useEffect(() => {
    if (!selectedPlan) return;
    try { window.sessionStorage.setItem('mulch-checkout-plan-v1', selectedPlan); } catch { /* Optional, allowlisted continuation only. */ }
  }, [selectedPlan]);
  function switchPlan(nextPlan: CheckoutPlan) {
    setSelectedPlan(nextPlan);
    try { window.sessionStorage.setItem('mulch-checkout-plan-v1', nextPlan); } catch { /* optional continuation only */ }
    window.history.replaceState(null, '', `${path}?plan=${nextPlan}`);
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); setError(''); setMessage(''); setBusy(true);
    setPasswordVisible(false);
    try {
      if (login) {
        const response = await submitAuthForm<Session>(path, api, { name, email, password, token });
        await onLogin(response, selectedPlan);
      } else {
        const effectiveName = checkoutSignup ? deriveSignupName(email) : name;
        const response = await submitAuthForm<{ message: string }>(path, api, { name: effectiveName, email, password, token });
        setMessage(response.message); setDone(true); setPassword('');
        if (reset || verify) { setToken(''); if (reset) onResetSuccess?.(); window.history.replaceState(null, '', `${path}${checkoutPlanQuery(selectedPlan)}`); }
        if (checkoutSignup && selectedPlan) {
          window.location.assign(checkoutRedirectUrl(selectedPlan, checkoutOrigin));
          return;
        }
      }
    } catch (err) { setError(describeError(err)); } finally { setBusy(false); }
  }
  async function resend() {
    setBusy(true); setError('');
    try { const response = await api<{ message: string }>('/api/auth/resend-verification', { method: 'POST', body: { email } }); setMessage(response.message); }
    catch (err) { setError(describeError(err)); } finally { setBusy(false); }
  }
  return <div className="auth-layout"><aside className="auth-story"><Brand /><div><span className="eyebrow">THE MULCH MERCHANT WORKSPACE</span><h1>Your money,<br />when you need it</h1><p>A clearer checkout. A connected store.<br />One paid membership per store.</p></div><small>Original Mulch checkout · Standard / Premium</small></aside><main className="auth-main"><div className="auth-card"><Brand /><h2>{headings[path] ?? headings['/login']}</h2>
    {(signup || login) && selectedPlan && <div className="auth-plan-bar" role="status">
      <div><span className="eyebrow">STEP 1 OF 2 · ACCOUNT</span><strong>{PLAN_META[selectedPlan].name} · {PLAN_META[selectedPlan].price}</strong></div>
      <button type="button" className="link" onClick={() => switchPlan(selectedPlan === 'standard' ? 'premium' : 'standard')}>Switch to {selectedPlan === 'standard' ? 'Premium ($250/mo)' : 'Standard ($150/mo)'}</button>
    </div>}
    <p className="muted">{verify ? 'Use your single-use email token. Verification does not sign you in or grant paid access.' : reset ? 'Your reset token is single-use. Resetting revokes existing sessions; sign in again afterward.' : checkoutSignup ? 'Create your Mulch account with your email and password, then continue directly to secure Whop checkout. Use the same email at checkout.' : 'Verify your email, sign in, then purchase a plan. No dashboard or configuration is available before verified payment.'}</p>
    {configured === false && <Notice error>Email authentication is not configured on this server.</Notice>}
    {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
    {(!done || login) && <form onSubmit={submit} className="form-stack">
      {signup && !checkoutSignup && <Field label="Your name"><input autoComplete="name" required maxLength={80} value={name} onChange={event => setName(event.target.value)} /></Field>}
      {(!reset && !verify) && <Field label="Email address"><input type="email" autoComplete="email" required maxLength={254} value={email} onChange={event => setEmail(event.target.value)} /></Field>}
      {(reset || verify) && <Field label={reset ? 'Password-reset token' : 'Email-verification token'} hint="The token is submitted only when you press the button below."><input required autoComplete="off" spellCheck={false} value={token} onChange={event => setToken(event.target.value)} /></Field>}
      {login && <div className="field"><label htmlFor="mulch-login-password">Password</label><div className="login-password-control">
        <input id="mulch-login-password" type={passwordVisible ? 'text' : 'password'} required minLength={1} maxLength={256} autoComplete="current-password" autoCapitalize="none" spellCheck={false} value={password} onChange={event => setPassword(event.target.value)} />
        <button type="button" className="login-password-toggle" aria-label={passwordVisible ? 'Hide password' : 'Show password'} aria-controls="mulch-login-password" aria-pressed={passwordVisible} disabled={busy} onClick={() => setPasswordVisible(visible => !visible)}>{passwordVisible ? 'Hide' : 'Show'}</button>
      </div></div>}
      {(signup || reset) && <Field label="Password" hint={`${NEW_PASSWORD_GUIDANCE} Use a unique password.`}><input type="password" required autoComplete="new-password" value={password} onChange={event => setPassword(event.target.value)} /></Field>}
      <button type="submit" className="button primary" disabled={busy || configured === false}>{busy ? (checkoutSignup ? 'Creating account…' : 'Submitting…') : login ? (selectedPlan ? 'Sign in & continue to checkout' : 'Sign in') : checkoutSignup ? 'Create account & continue to checkout' : signup ? 'Create account & send verification' : reset ? 'Reset password' : verify ? 'Verify email' : 'Send reset instructions'}</button>
    </form>}
    {done && !login && (checkoutSignup && selectedPlan
      ? <a className="button primary" href={checkoutRedirectUrl(selectedPlan, checkoutOrigin)}>Continue to Whop checkout →</a>
      : <button className="button primary" onClick={() => navigate(`/login${planSuffix}`)}>Return to sign in</button>)}
    <div className="auth-links">{login ? <><button className="link" onClick={() => navigate(`/signup${planSuffix}`)}>Create account</button><button className="link" onClick={() => navigate(`/forgot-password${planSuffix}`)}>Forgot password?</button></> : <button className="link" onClick={() => navigate(`/login${planSuffix}`)}>{checkoutSignup ? 'Already have an account? Sign in' : 'Back to sign in'}</button>}<button className="link" onClick={() => navigate(`/verify-email${planSuffix}`)}>Verify email</button></div>
    {(login || verify || signup) && <details className="resend"><summary>Need another verification email?</summary><Field label="Account email"><input type="email" value={email} onChange={event => setEmail(event.target.value)} autoComplete="email" /></Field><button className="button" disabled={busy || !email || configured === false} onClick={resend}>Resend verification</button></details>}
    <small className="muted">Mulch membership billing is separate from your customers’ checkout payments.</small>
  </div></main></div>;
}
