import * as React from 'react';
import { act } from 'react';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import type { Session } from '../src/types';
import type { Requester } from '../src/lib/api';

// Deterministic browser-only fixture: no listener, native login, or production data is used.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'https://mulch-fixture.example/login',
  pretendToBeVisual: true,
});
const win = dom.window;
for (const key of [
  'window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLFormElement',
  'Event', 'MouseEvent', 'PopStateEvent', 'MutationObserver', 'sessionStorage', 'localStorage',
]) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: key === 'window' ? win : key === 'document' ? win.document : (win as any)[key],
  });
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: win.navigator });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
});
win.scrollTo = () => {};
win.HTMLElement.prototype.scrollIntoView = () => {};

const { createRoot } = await import('react-dom/client');
const { AuthPage } = await import('../src/pages/Auth');

const fixtureSession: Session = {
  authenticated: true,
  user: { id: 'fixture-user', email: 'fixture@example.test', name: 'Fixture User' },
  csrfToken: 'fixture-csrf',
  authMode: 'email',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

async function settle() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
}

async function mounted(
  path: string,
  api: Requester,
  onLogin: (session: Session, checkoutPlan?: 'standard' | 'premium' | null) => Promise<void> = async () => {},
) {
  win.history.replaceState(null, '', path);
  win.sessionStorage.clear();
  win.localStorage.clear();
  const root = createRoot(win.document.getElementById('root')!);
  await act(async () => {
    root.render(<AuthPage path={path} api={api} configured={true} onLogin={onLogin} />);
  });
  await settle();
  return async () => {
    await act(async () => root.unmount());
  };
}

async function setInput(selector: string, value: string) {
  const node = win.document.querySelector<HTMLInputElement>(selector);
  assert.ok(node, selector);
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!.call(node, value);
    node.dispatchEvent(new win.Event('input', { bubbles: true }));
  });
}

async function clickButton(name: string) {
  const button = Array.from(win.document.querySelectorAll<HTMLButtonElement>('button'))
    .find(item => item.getAttribute('aria-label') === name || item.textContent?.trim() === name);
  assert.ok(button, `button ${name}`);
  await act(async () => button.click());
  await settle();
}

function passwordInput() {
  const input = win.document.querySelector<HTMLInputElement>('#mulch-login-password');
  assert.ok(input, 'login password input');
  return input;
}

function visibilityButton() {
  const button = win.document.querySelector<HTMLButtonElement>('[aria-controls="mulch-login-password"]');
  assert.ok(button, 'login password visibility button');
  return button;
}

test('login password is masked by default and the toggle is an accessible reversible control', async () => {
  let calls = 0;
  const close = await mounted('/login', async () => { calls++; assert.fail('visibility must not call the API'); });
  try {
    const input = passwordInput();
    const toggle = visibilityButton();
    assert.equal(input.type, 'password');
    assert.equal(input.name, '');
    assert.equal(input.autocomplete, 'current-password');
    assert.equal(toggle.type, 'button');
    assert.equal(toggle.getAttribute('aria-label'), 'Show password');
    assert.equal(toggle.textContent?.trim(), 'Show');
    assert.equal(toggle.getAttribute('aria-pressed'), 'false');
    assert.equal(toggle.getAttribute('aria-controls'), input.id);

    await setInput('#mulch-login-password', 'fixture-password');
    await clickButton('Show password');
    assert.equal(passwordInput().type, 'text');
    assert.equal(passwordInput().value, 'fixture-password');
    assert.equal(visibilityButton().getAttribute('aria-label'), 'Hide password');
    assert.equal(visibilityButton().textContent?.trim(), 'Hide');
    assert.equal(visibilityButton().getAttribute('aria-pressed'), 'true');
    assert.equal(calls, 0);

    await clickButton('Hide password');
    assert.equal(passwordInput().type, 'password');
    assert.equal(passwordInput().value, 'fixture-password');
    assert.equal(visibilityButton().getAttribute('aria-label'), 'Show password');
    assert.equal(visibilityButton().getAttribute('aria-pressed'), 'false');
    assert.equal(calls, 0);
  } finally {
    await close();
  }
});

test('toggling does not alter the login payload, remasks on submit, and disables the toggle while pending', async () => {
  const pending = deferred<Session>();
  const requests: Array<{ path: string; options?: Parameters<Requester>[1] }> = [];
  let loggedIn: Session | null = null;
  const api: Requester = async <T,>(path: string, options?: Parameters<Requester>[1]) => {
    requests.push({ path, options });
    return await pending.promise as T;
  };
  const close = await mounted('/login', api, async session => { loggedIn = session; });
  try {
    await setInput('input[type="email"]', 'fixture@example.test');
    await setInput('#mulch-login-password', 'fixture-password');
    await clickButton('Show password');
    assert.equal(passwordInput().type, 'text');

    const form = win.document.querySelector('form');
    assert.ok(form);
    await act(async () => {
      form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
    });
    await settle();

    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, '/api/auth/login');
    assert.deepEqual(requests[0].options?.body, {
      email: 'fixture@example.test',
      password: 'fixture-password',
    });
    assert.equal(passwordInput().type, 'password');
    assert.equal(passwordInput().value, 'fixture-password');
    assert.equal(visibilityButton().disabled, true);
    assert.equal(win.document.querySelector<HTMLButtonElement>('form > button')?.disabled, true);

    await act(async () => pending.resolve(fixtureSession));
    await settle();
    assert.equal(loggedIn, fixtureSession);
  } finally {
    await close();
  }
});

test('leaving login and returning restores a hidden password, while signup and reset stay masked', async () => {
  const api: Requester = async <T,>(path: string) => {
    assert.fail(`Unexpected fixture request: ${path}`);
    return undefined as T;
  };
  const close = await mounted('/login', api);
  try {
    await setInput('#mulch-login-password', 'fixture-password');
    await clickButton('Show password');
    assert.equal(passwordInput().type, 'text');

    await close();
    const root = createRoot(win.document.getElementById('root')!);
    await act(async () => root.render(<AuthPage path="/signup" api={api} configured={true} onLogin={async () => {}} />));
    await settle();
    assert.equal(win.document.querySelector<HTMLInputElement>('input[type="password"]')?.type, 'password');
    assert.equal(win.document.querySelector('[aria-controls="mulch-login-password"]'), null);

    await act(async () => root.render(<AuthPage path="/reset-password" api={api} configured={true} onLogin={async () => {}} />));
    await settle();
    assert.equal(win.document.querySelector<HTMLInputElement>('input[type="password"]')?.type, 'password');
    assert.equal(win.document.querySelector('[aria-controls="mulch-login-password"]'), null);

    await act(async () => root.render(<AuthPage path="/login" api={api} configured={true} onLogin={async () => {}} />));
    await settle();
    assert.equal(passwordInput().type, 'password');
    assert.equal(visibilityButton().getAttribute('aria-label'), 'Show password');
    await act(async () => root.unmount());
  } finally {
    await close();
  }
});

after(() => { dom.window.close(); });

for (const path of ['/login', '/verify-email']) test(`${path}: resend control sends the entered email through the real request wrapper without submitting login or verification`, async () => {
  const { request } = await import('../src/lib/api');
  const originalFetch = globalThis.fetch;
  const calls: Array<{ path: string; options?: RequestInit }> = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ path: String(url), options });
    return new Response(JSON.stringify({ message: 'If the account is eligible, an email with the next steps will be sent.' }), {
      status: 202, headers: { 'Content-Type': 'application/json' },
    });
  };
  const close = await mounted(path, request, async () => { assert.fail('resend must not log in'); });
  try {
    const details = win.document.querySelector<HTMLDetailsElement>('details.resend');
    assert.ok(details);
    await act(async () => { details.querySelector('summary')!.click(); });
    assert.equal(details.open, true);
    await setInput('details.resend input[type="email"]', 'fixture@example.test');
    await clickButton('Resend verification');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/api/auth/resend-verification');
    assert.equal(calls[0].options?.method, 'POST');
    assert.equal(calls[0].options?.credentials, 'same-origin');
    assert.deepEqual(JSON.parse(String(calls[0].options?.body)), { email: 'fixture@example.test' });
    assert.match(win.document.querySelector('[role="status"]')?.textContent ?? '', /If the account is eligible/);
    assert.equal(win.document.querySelector('[role="alert"]'), null);
  } finally { await close(); globalThis.fetch = originalFetch; }
});

test('resend rate-limit rejection stays an error and does not claim an email was sent', async () => {
  const { request } = await import('../src/lib/api');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'rate_limited', message: 'Too many authentication attempts. Please try again later.' }), {
    status: 429, headers: { 'Content-Type': 'application/json' },
  });
  const close = await mounted('/login', request);
  try {
    await setInput('details.resend input[type="email"]', 'fixture@example.test');
    await clickButton('Resend verification');
    assert.match(win.document.querySelector('[role="alert"]')?.textContent ?? '', /Too many authentication attempts/);
    assert.equal(win.document.querySelector('[role="status"]'), null);
  } finally { await close(); globalThis.fetch = originalFetch; }
});
