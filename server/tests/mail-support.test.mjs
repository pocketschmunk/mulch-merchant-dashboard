import assert from 'node:assert/strict';
import test from 'node:test';
import { authOrigin, createMailer } from '../src/mail.js';

// Synthetic configuration and an injected transport only; no provider request is made.
const env = {
  APP_ORIGIN: 'https://merchant.mulchcheckout.com',
  RESEND_API_KEY: 'isolated-mail-support-test-key',
  AUTH_EMAIL_FROM: 'Mulch <auth@example.test>',
};
const email = 'isolated-account@example.test';
const token = `${'A'.repeat(41)}_-`;
const supportText = 'For Mulch account or billing support, email support@mulchcheckout.com.';
const supportHtml = '<p>For Mulch account or billing support, email <a href="mailto:support@mulchcheckout.com">support@mulchcheckout.com</a>.</p>';
const cases = [
  {
    method: 'sendVerification', subject: 'Verify your Mulch email', path: '/verify-email', label: 'Verify email',
    text: `Verify your email: ${env.APP_ORIGIN}/verify-email?token=${token}\nThis single-use link expires in 24 hours. If you did not request it, ignore this email. Email verification does not grant a paid plan or dashboard access.`,
    html: `<p>Verify your Mulch email. This single-use link expires in 24 hours.</p><p><a href="${env.APP_ORIGIN}/verify-email?token=${token}">Verify email</a></p><p>If you did not request this, ignore this email. Verification does not grant a paid plan or dashboard access.</p>`,
  },
  {
    method: 'sendPasswordReset', subject: 'Reset your Mulch password', path: '/reset-password', label: 'Reset password',
    text: `Reset your password: ${env.APP_ORIGIN}/reset-password?token=${token}\nThis single-use link expires in 15 minutes. If you did not request it, ignore this email.`,
    html: `<p>Reset your Mulch password. This single-use link expires in 15 minutes.</p><p><a href="${env.APP_ORIGIN}/reset-password?token=${token}">Reset password</a></p><p>If you did not request this, ignore this email.</p>`,
  },
  {
    method: 'sendPasswordChanged', subject: 'Your Mulch password was changed',
    text: 'Your Mulch password was changed and all sign-in sessions were revoked. Sign in normally with your new password. If this was not you, request a password reset immediately.',
    html: '<p>Your Mulch password was changed and all sign-in sessions were revoked. Sign in normally with your new password.</p><p>If this was not you, request a password reset immediately.</p>',
  },
];

for (const fixture of cases) {
  test(`${fixture.method} appends only the consistent account support footer to text and HTML`, async t => {
    const calls = [], timeouts = [];
    let cancellations = 0;
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, 'timeout', milliseconds => {
      timeouts.push(milliseconds);
      return timeout(milliseconds);
    });
    const mailer = createMailer({ env, fetchImpl: async (url, options) => {
      calls.push({ url, options, payload: JSON.parse(options.body) });
      return { ok: true, body: { async cancel() { cancellations += 1; } } };
    } });
    assert.equal(mailer.configured, true);
    for (let count = 0; count < 2; count += 1) {
      assert.equal(await mailer[fixture.method](fixture.path ? { email, token } : { email }), undefined);
    }
    assert.equal(calls.length, 2);
    assert.deepEqual(timeouts, [8000, 8000]);
    assert.equal(cancellations, 2);
    for (const { url, options, payload } of calls) {
      assert.deepEqual(payload, {
        from: env.AUTH_EMAIL_FROM, to: [email], subject: fixture.subject,
        text: `${fixture.text}\n\n${supportText}`, html: `${fixture.html}${supportHtml}`,
      });
      assert.equal(url, 'https://api.resend.com/emails');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.equal(options.signal instanceof AbortSignal, true);
      assert.deepEqual(Object.keys(options.headers).sort(), ['Authorization', 'Content-Type', 'Idempotency-Key']);
      assert.equal(options.headers.Authorization, `Bearer ${env.RESEND_API_KEY}`);
      assert.equal(options.headers['Content-Type'], 'application/json');
      assert.match(options.headers['Idempotency-Key'], /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
      if (fixture.path) {
        const link = `${env.APP_ORIGIN}${fixture.path}?token=${token}`;
        assert.ok(payload.text.includes(link));
        assert.ok(payload.html.includes(`<a href="${link}">${fixture.label}</a>`));
        assert.deepEqual([...new URL(link).searchParams], [['token', token]]);
      } else {
        assert.ok(!payload.text.includes(token));
        assert.ok(!payload.html.includes(token));
        assert.doesNotMatch(payload.text + payload.html, /\?token=|\/reset-password|\/verify-email/);
      }
    }
    assert.notEqual(calls[0].options.headers['Idempotency-Key'], calls[1].options.headers['Idempotency-Key']);
  });
}

test('malformed auth tokens still fail before the mocked transport is called', async () => {
  let calls = 0;
  const mailer = createMailer({ env, fetchImpl: async () => { calls += 1; throw new Error('must not send'); } });
  for (const method of ['sendVerification', 'sendPasswordReset']) {
    for (const invalid of [undefined, null, '', 'A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}<`, `${'A'.repeat(42)}&`, `${'A'.repeat(42)}\n`, `${token}&redirect=https://evil.example.com`]) {
      await assert.rejects(mailer[method]({ email, token: invalid }), error =>
        error.code === 'mail_delivery_failed' && error.status === 503 &&
        error.message === 'Email delivery is temporarily unavailable.');
    }
  }
  assert.equal(calls, 0);
});

test('unsafe origins and missing email configuration still fail closed without sending', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; throw new Error('must not send'); };
  assert.deepEqual(authOrigin(env.APP_ORIGIN), { origin: env.APP_ORIGIN, secure: true });
  assert.deepEqual(authOrigin('http://127.0.0.1:43123'), { origin: 'http://127.0.0.1:43123', secure: false });
  for (const origin of [undefined, 'http://merchant.mulchcheckout.com', 'https://127.0.0.1', 'https://localhost',
    `${env.APP_ORIGIN}/path`, `${env.APP_ORIGIN}?redirect=evil`, `${env.APP_ORIGIN}#token`,
    'https://user:secret@merchant.mulchcheckout.com', `${env.APP_ORIGIN}/`, ` ${env.APP_ORIGIN}`]) {
    assert.equal(authOrigin(origin), null);
    const mailer = createMailer({ env: { ...env, APP_ORIGIN: origin }, fetchImpl });
    assert.equal(mailer.configured, false);
    for (const method of ['sendVerification', 'sendPasswordReset']) {
      await assert.rejects(mailer[method]({ email, token }), error => error.code === 'mail_delivery_failed' && error.status === 503);
    }
    await assert.rejects(mailer.sendPasswordChanged({ email }), error => error.code === 'auth_not_configured' && error.status === 503);
  }
  for (const key of ['RESEND_API_KEY', 'AUTH_EMAIL_FROM']) {
    const mailer = createMailer({ env: { ...env, [key]: '' }, fetchImpl });
    assert.equal(mailer.configured, false);
    for (const fixture of cases) {
      await assert.rejects(mailer[fixture.method]({ email, token }), error => error.code === 'auth_not_configured' && error.status === 503);
    }
  }
  assert.equal(calls, 0);
});

test('support copy does not change delivery-error redaction', async () => {
  const providerSecret = 'synthetic-provider-sensitive-body';
  const mailer = createMailer({ env, fetchImpl: async () => { throw new Error(`${providerSecret} ${token}`); } });
  for (const fixture of cases) {
    await assert.rejects(mailer[fixture.method]({ email, token }), error =>
      error.code === 'mail_delivery_failed' && error.status === 503 &&
      error.message === 'Email delivery is temporarily unavailable.' &&
      !error.message.includes(providerSecret) && !error.message.includes(token));
  }
});
