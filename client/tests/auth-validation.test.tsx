import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthPage, checkoutRedirectUrl, deriveSignupName, parseCheckoutPlan, submitAuthForm } from '../src/pages/Auth';
import { NEW_PASSWORD_GUIDANCE, validateNewPassword } from '../src/lib/password-policy';
import { ApiError, describeError } from '../src/lib/api';
import type { Requester } from '../src/lib/api';
import type { Session } from '../src/types';

// Synthetic fixtures only. The request boundary is shared by the actual form;
// SSR checks its HTML constraints without a browser, DOM library or API traffic.
const values = { name: 'Internal fixture', email: 'fixture@example.test', password: 'a'.repeat(12), token: 't'.repeat(43) };
const success = { message: 'Test-only accepted submission.' };
function fixtureApi(response: unknown = success) {
  const calls: { path: string; options: Parameters<Requester>[1] }[] = [];
  const api: Requester = async <T,>(path: string, options?: Parameters<Requester>[1]): Promise<T> => {
    calls.push({ path, options });
    if (response instanceof Error) throw response;
    return response as T;
  };
  return { api, calls };
}
function markup(path: string) {
  const original = globalThis.window;
  Object.assign(globalThis, { window: { location: { search: `?token=${values.token}` } } });
  try {
    return renderToStaticMarkup(<AuthPage path={path} configured={true} api={async () => { assert.fail('SSR must never submit'); }} onLogin={async () => {}} />);
  } finally { Object.assign(globalThis, { window: original }); }
}
function passwordInput(html: string) {
  const input = html.match(/<input[^>]*type="password"[^>]*>/)?.[0];
  assert.ok(input, 'Password input must render');
  return input;
}

for (const path of ['/signup', '/reset-password']) {
  for (const length of [0, 10, 11]) test(`${path}: ${length} ASCII characters reject before API`, async () => {
    const { api, calls } = fixtureApi();
    await assert.rejects(submitAuthForm(path, api, { ...values, password: 'a'.repeat(length) }), { message: NEW_PASSWORD_GUIDANCE });
    assert.equal(calls.length, 0);
  });

  for (const [label, password] of [
    ['12 ASCII characters', 'a'.repeat(12)],
    ['13 ASCII characters', 'a'.repeat(13)],
    ['14 ASCII characters', 'a'.repeat(14)],
    ['12 astral code points', '😀'.repeat(12)],
    ['15 ASCII characters', 'a'.repeat(15)],
    ['15 astral code points', '😀'.repeat(15)],
    ['128 ASCII code points', 'a'.repeat(128)],
    ['128 astral code points / 512 UTF-8 bytes', '😀'.repeat(128)],
    ['128 mixed Unicode code points', 'a'.repeat(64) + '😀'.repeat(64)],
    ['spaces and decomposed Unicode preserved exactly', ' e\u0301!'.repeat(4) + ' '],
  ]) test(`${path}: ${label} succeeds unchanged`, async () => {
    const { api, calls } = fixtureApi();
    assert.deepEqual(await submitAuthForm(path, api, { ...values, password }), success);
    const body = path === '/signup' ? { name: values.name, email: values.email, password } : { token: values.token, password };
    assert.deepEqual(calls, [{ path: `/api/auth/${path.slice(1)}`, options: { method: 'POST', body } }]);
    assert.equal(validateNewPassword(password), password);
  });

  for (const [label, password] of [
    ['129 ASCII code points', 'a'.repeat(129)],
    ['129 astral code points / 516 UTF-8 bytes', '😀'.repeat(129)],
    ['8 astral code points despite 16 UTF-16 units', '😀'.repeat(8)],
    ['an unpaired high surrogate', 'a'.repeat(14) + '\uD800'],
    ['an unpaired low surrogate', 'a'.repeat(14) + '\uDC00'],
    ['a broken surrogate pair', 'a'.repeat(14) + '\uD800x\uDC00'],
  ]) test(`${path}: ${label} rejects before API with useful error`, async () => {
    const { api, calls } = fixtureApi();
    await assert.rejects(submitAuthForm(path, api, { ...values, password }), error => {
      assert.equal(describeError(error), NEW_PASSWORD_GUIDANCE); return true;
    });
    assert.equal(calls.length, 0);
    assert.throws(() => validateNewPassword(password), { message: NEW_PASSWORD_GUIDANCE });
  });

  test(`${path}: guidance and HTML do not miscount valid astral Unicode`, () => {
    const html = markup(path), input = passwordInput(html);
    assert.ok(html.includes(NEW_PASSWORD_GUIDANCE)); assert.match(html, /Use a unique password\./);
    assert.match(input, /required=""/); assert.match(input, /autoComplete="new-password"/);
    assert.doesNotMatch(input, /minLength|maxLength/i);
    assert.doesNotMatch(html, /15–128/);
  });
}

test('production client policy independently enforces well-formedness and exact preservation', () => {
  for (const password of ['a'.repeat(12), 'a'.repeat(15), 'a'.repeat(128), '😀'.repeat(12), '😀'.repeat(128), ' '.repeat(12), 'e\u0301'.repeat(8)]) {
    assert.equal(validateNewPassword(password), password);
  }
  for (const password of [undefined, null, 15, {}, '', 'a'.repeat(11), 'a'.repeat(129), '😀'.repeat(11), '😀'.repeat(129),
    '\uD800' + 'a'.repeat(14), 'a'.repeat(14) + '\uDC00', '\uD800\uD800' + 'a'.repeat(14)]) {
    assert.throws(() => validateNewPassword(password as string), { message: NEW_PASSWORD_GUIDANCE });
  }
});

test('login keeps existing acceptance and exact API payload, without new-password validation', async () => {
  const session: Session = { authenticated: true, user: { id: 'fixture-owner', name: values.name, email: values.email }, csrfToken: 'fixture-csrf' };
  for (const password of ['a', 'a'.repeat(12), 'a'.repeat(14), 'a'.repeat(15), 'a'.repeat(129), 'a'.repeat(256), '😀'.repeat(128)]) {
    const { api, calls } = fixtureApi(session);
    assert.deepEqual(await submitAuthForm<Session>('/login', api, { ...values, name: 'n'.repeat(81), password }), session);
    assert.deepEqual(calls, [{ path: '/api/auth/login', options: { method: 'POST', body: { email: values.email, password } } }]);
  }
  const html = markup('/login'), input = passwordInput(html);
  assert.match(input, /minLength="1"/i); assert.match(input, /maxLength="256"/i);
  assert.match(input, /autoComplete="current-password"/);
  assert.doesNotMatch(html, /12–128|Use a unique password/);
});

for (const [label, name] of [['80 ASCII units', 'n'.repeat(80)], ['40 astral characters / 80 UTF-16 units', '😀'.repeat(40)]]) {
  test(`signup name accepts ${label}`, async () => {
    const { api, calls } = fixtureApi();
    await submitAuthForm('/signup', api, { ...values, name });
    assert.deepEqual(calls, [{ path: '/api/auth/signup', options: { method: 'POST', body: { name, email: values.email, password: values.password } } }]);
  });
}
for (const [label, name] of [
  ['81 ASCII units', 'n'.repeat(81)], ['41 astral characters / 82 UTF-16 units', '😀'.repeat(41)],
  ['overlong raw value before trimming', ' ' + 'n'.repeat(79) + ' '], ['blank name', '   '],
  ['markup', '<fixture>'], ['forbidden control character', 'fixture\u0000'],
]) test(`signup name rejects ${label} before API`, async () => {
  const { api, calls } = fixtureApi();
  await assert.rejects(submitAuthForm('/signup', api, { ...values, name }), { message: 'Name must be plain text, at most 80 characters.' });
  assert.equal(calls.length, 0);
});

test('signup name HTML limit is 80, matching the server UTF-16 length check', () => {
  const input = markup('/signup').match(/<input[^>]*autoComplete="name"[^>]*>/)?.[0];
  assert.ok(input); assert.match(input, /maxLength="80"/i); assert.doesNotMatch(input, /120/);
});

test('reset and other non-signup forms do not apply the signup name limit', async () => {
  for (const path of ['/reset-password', '/forgot-password', '/verify-email']) {
    const { api, calls } = fixtureApi();
    await submitAuthForm(path, api, { ...values, name: 'n'.repeat(81) });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, `/api/auth/${path.slice(1)}`);
    assert.equal(Object.hasOwn(calls[0].options!.body as object, 'name'), false);
  }
});

test('API rejections retain existing useful error messages instead of implying success', async () => {
  const failure = new ApiError(400, 'invalid_token', 'This link is invalid or has expired.');
  const { api, calls } = fixtureApi(failure);
  await assert.rejects(submitAuthForm('/reset-password', api, values), error => {
    assert.equal(error, failure); assert.equal(describeError(error), failure.message); return true;
  });
  assert.equal(calls.length, 1);
});

test('checkout-plan signup renders email and password only and targets pay.mulchcheckout.com', () => {
  assert.equal(parseCheckoutPlan('?plan=standard'), 'standard');
  assert.equal(parseCheckoutPlan('?plan=premium'), 'premium');
  assert.equal(parseCheckoutPlan('?plan=enterprise'), null);
  assert.equal(deriveSignupName('founder+shop@example.com'), 'founder+shop');
  assert.equal(deriveSignupName('<>@example.com'), 'Mulch Merchant');
  assert.equal(checkoutRedirectUrl('premium'), 'https://pay.mulchcheckout.com/?plan=premium');
  assert.equal(checkoutRedirectUrl('standard', 'https://evil.example'), 'https://pay.mulchcheckout.com/?plan=standard');

  const original = globalThis.window;
  Object.assign(globalThis, { window: { location: { search: '?plan=premium' } } });
  try {
    const html = renderToStaticMarkup(<AuthPage path="/signup" configured={true} api={async () => { assert.fail('SSR must never submit'); }} onLogin={async () => {}} />);
    assert.match(html, /Premium · \$250\/mo/);
    assert.match(html, /Create account &amp; continue to checkout/);
    assert.doesNotMatch(html, /autoComplete="name"/);
    assert.match(html, /type="email"/);
    assert.match(html, /type="password"/);
  } finally { Object.assign(globalThis, { window: original }); }
});
