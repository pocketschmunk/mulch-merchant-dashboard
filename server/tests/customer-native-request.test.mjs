import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { AppError } from '../src/security.js';
import { customerNativeRequest, CustomerNativeRequestError } from '../src/customer-native-request.js';

const SECRET = 'fixture_private_token_card_email@example.invalid';
const VERSION = '2026-12-01';
const REQUEST_ID = '12345678-1234-4123-8123-123456789abc';
const MESSAGE = 'Customer authentication request could not be completed. No provider success is implied.';
const KEYS = ['version', 'kind', 'httpStatus', 'apiVersion', 'elapsedMs', 'providerCode', 'providerRequestId', 'replayed'];
const encoder = new TextEncoder();
const options = { path: `/api/v1/test?fixture=${SECRET}`, credential: SECRET, version: VERSION };
const call = (response, overrides = {}) => customerNativeRequest({ ...options, fetcher: async () => response, ...overrides });
function checkOutcome(outcome, expected = {}) {
  assert.deepEqual(Object.keys(outcome), KEYS);
  assert.equal(Object.getPrototypeOf(outcome), Object.prototype);
  assert.equal(outcome.version, 1);
  assert.ok(Number.isSafeInteger(outcome.elapsedMs) && outcome.elapsedMs >= 0);
  assert.ok(Object.isFrozen(outcome));
  assert.equal(JSON.stringify(outcome).includes(SECRET), false);
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(outcome[key], value, key);
}
async function failure(promise, expected) {
  let caught;
  try { await promise; } catch (error) { caught = error; }
  assert.ok(caught instanceof CustomerNativeRequestError);
  assert.ok(caught instanceof AppError);
  assert.equal(caught.code, 'customer_auth_unavailable');
  assert.equal(caught.status, 503);
  assert.equal(caught.message, MESSAGE);
  assert.equal(Object.hasOwn(caught, 'cause'), false);
  assert.equal(Object.hasOwn(caught, 'result'), false);
  assert.equal(caught.details, undefined);
  assert.equal(`${JSON.stringify(caught)}\n${inspect(caught)}\n${caught.stack}`.includes(SECRET), false);
  checkOutcome(caught.outcome, expected);
  return caught;
}
function streamResponse(chunks, { status = 200, headers, cancel } = {}) {
  let index = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (index === chunks.length) controller.close();
      else controller.enqueue(chunks[index++]);
    },
    cancel
  }, { highWaterMark: 0 }), { status, headers });
}
function syntheticResponse(text, headers = {}, status = 200) {
  return { status, headers: { get: name => headers[name.toLowerCase()] ?? null },
    body: new Response(text).body,
    text() { throw new Error(`Unbounded text called: ${SECRET}`); },
    json() { throw new Error(`Unbounded json called: ${SECRET}`); } };
}

test('201 returns the object and only a sanitized response outcome', async () => {
  const result = { id: 'parent-validates-native-identity', client_secret: SECRET };
  const value = await call(new Response(JSON.stringify(result), { status: 201,
    headers: { 'x-request-id': REQUEST_ID, 'Idempotent-Replayed': 'false', Authorization: SECRET } }));
  assert.deepEqual(value.result, result);
  assert.deepEqual(Object.keys(value), ['result', 'outcome']);
  checkOutcome(value.outcome, { kind: 'response_received', httpStatus: 201, apiVersion: VERSION,
    providerCode: null, providerRequestId: REQUEST_ID, replayed: false });
});

test('POST preserves the origin, JSON, credentials, version, and idempotency key', async () => {
  let received;
  const body = { confirmation_token: SECRET };
  const idempotencyKey = 'fixture-key-unchanged';
  await customerNativeRequest({ ...options, body, idempotencyKey, fetcher: async (url, init) => {
    received = { url, init }; return new Response('{}', { status: 201 });
  } });
  assert.equal(received.url, `https://api.whop.com${options.path}`);
  assert.equal(received.init.method, 'POST');
  assert.equal(received.init.redirect, 'error');
  assert.ok(received.init.signal instanceof AbortSignal);
  assert.equal(received.init.signal.aborted, false);
  assert.deepEqual(received.init.headers, { Accept: 'application/json', Authorization: `Bearer ${SECRET}`,
    'Content-Type': 'application/json', 'Api-Version-Date': VERSION, 'Idempotency-Key': idempotencyKey });
  assert.equal(received.init.body, JSON.stringify(body));
});

test('OAuth GET omits optional credentials, body, version header, and idempotency key', async () => {
  await customerNativeRequest({ path: '/oauth/userinfo', fetcher: async (url, init) => {
    assert.equal(url, 'https://api.whop.com/oauth/userinfo');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(init.headers, { Accept: 'application/json' });
    assert.equal(Object.hasOwn(init, 'body'), false);
    return new Response('{}');
  } }).then(value => checkOutcome(value.outcome, { apiVersion: null }));
});

test('truthy-body method selection and revisioned request version remain unchanged', async () => {
  const version = '2026-11-23-3';
  const value = await customerNativeRequest({ ...options, version, body: null, fetcher: async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(init.headers['Api-Version-Date'], version);
    assert.equal(Object.hasOwn(init, 'body'), false);
    return new Response('{}');
  } });
  // A validated calendar date and bounded revision suffix preserve the real pin.
  checkOutcome(value.outcome, { apiVersion: version });
});

for (const [status, code] of [[400, 'bad_request'], [403, 'forbidden'], [429, 'rate_limit_exceeded'], [500, 'internal_server_error']]) {
  test(`HTTP ${status} retains status and allowlisted code without provider details`, async () => {
    await failure(call(new Response(JSON.stringify({ error: { code, message: SECRET, token: SECRET } }), {
      status, headers: { 'x-request-id': REQUEST_ID, 'Idempotent-Replayed': 'true', 'x-secret': SECRET }
    })), { kind: 'http_error', httpStatus: status, providerCode: code, providerRequestId: REQUEST_ID,
      replayed: true, apiVersion: VERSION });
  });
}

for (const code of ['bad_request', 'validation_error', 'unauthorized', 'forbidden', 'not_found',
  'rate_limit_exceeded', 'insufficient_scope', 'idempotency_key_mismatch', 'internal_server_error',
  'confirmation_token_expired', 'confirmation_token_consumed', 'invalid_confirmation_token']) {
  test(`exact provider allowlist supports error.type ${code}`, async () => {
    await failure(call(new Response(JSON.stringify({ error: { type: code, message: SECRET } }), { status: 400 })),
      { kind: 'http_error', providerCode: code });
  });
}

test('unknown and non-string provider codes never enter diagnostics', async () => {
  for (const code of [SECRET, 'BAD_REQUEST', 'bad_request ', 'constructor', 429, false, null, { value: SECRET }]) {
    await failure(call(new Response(JSON.stringify({ error: { code, type: SECRET, message: SECRET } }), { status: 400 })),
      { kind: 'http_error', providerCode: null });
  }
  await failure(call(new Response(JSON.stringify({ code: 'bad_request', error: SECRET }), { status: 400 })),
    { kind: 'http_error', providerCode: null });
});

test('allowlisted error.type may be used when error.code is unknown', async () => {
  await failure(call(new Response(JSON.stringify({ error: { code: SECRET, type: 'validation_error' } }), { status: 400 })),
    { providerCode: 'validation_error' });
});

test('allowlisted error.code takes precedence over error.type', async () => {
  await failure(call(new Response(JSON.stringify({ error: { code: 'bad_request', type: 'validation_error' } }), { status: 400 })),
    { providerCode: 'bad_request' });
});

for (const text of ['', ' ', `{\"secret\":\"${SECRET}\"`, '<html>not json</html>']) {
  test(`invalid JSON ${JSON.stringify(text).slice(0, 24)} keeps its own classification`, async () => {
    await failure(call(new Response(text)), { kind: 'invalid_json', httpStatus: 200, providerCode: null });
  });
}

for (const text of ['[]', 'null', 'true', '123', JSON.stringify(SECRET)]) {
  test(`non-object JSON shape ${text.slice(0, 24)} is rejected`, async () => {
    await failure(call(new Response(text)), { kind: 'invalid_shape', httpStatus: 200 });
  });
}

test('bodyless real Response is invalid JSON, not an unclassified exception', async () => {
  await failure(call(new Response(null, { status: 204 })), { kind: 'invalid_json', httpStatus: 204 });
});

test('a JSON object at exactly 30000 bytes is accepted', async () => {
  const empty = JSON.stringify({ padding: '' });
  const text = JSON.stringify({ padding: 'a'.repeat(30000 - Buffer.byteLength(empty)) });
  assert.equal(Buffer.byteLength(text), 30000);
  checkOutcome((await call(new Response(text))).outcome, { kind: 'response_received' });
});

test('30001 bytes are rejected, rather than a character-count bound', async () => {
  const empty = JSON.stringify({ padding: '' });
  const text = JSON.stringify({ padding: 'a'.repeat(30001 - Buffer.byteLength(empty)) });
  assert.equal(Buffer.byteLength(text), 30001);
  await failure(call(new Response(text)), { kind: 'body_too_large', httpStatus: 200 });
});

test('multibyte text below 30000 characters but above 30000 bytes is rejected', async () => {
  const text = JSON.stringify({ padding: 'é'.repeat(16000) });
  assert.ok(text.length < 30000);
  assert.ok(Buffer.byteLength(text) > 30000);
  await failure(call(new Response(text)), { kind: 'body_too_large' });
});

test('stream limit cancels promptly without reading subsequent chunks', async () => {
  let reads = 0;
  let cancellations = 0;
  let releases = 0;
  const chunks = [encoder.encode('{"padding":"'), encoder.encode('a'.repeat(30000)), encoder.encode('"}')];
  const response = { status: 200, headers: new Headers(), body: { getReader: () => ({
    async read() { reads++; return { done: false, value: chunks[reads - 1] }; },
    cancel() { cancellations++; return new Promise(() => {}); },
    releaseLock() { releases++; }
  }) }, text() { throw new Error(SECRET); } };
  await failure(call(response), { kind: 'body_too_large' });
  assert.equal(reads, 2);
  assert.equal(cancellations, 1);
  assert.equal(releases, 1);
});

test('real Response stream is canceled on an oversized chunk', async () => {
  let cancellations = 0;
  const response = streamResponse([encoder.encode('a'.repeat(30001)), encoder.encode(SECRET)], {
    cancel() { cancellations++; }
  });
  await failure(call(response), { kind: 'body_too_large' });
  assert.equal(cancellations, 1);
});

test('TextDecoder preserves UTF-8 sequences split across streamed bytes', async () => {
  const result = { greeting: 'é😀' };
  const bytes = encoder.encode(JSON.stringify(result));
  const chunks = Array.from(bytes, byte => Uint8Array.of(byte));
  const value = await call(streamResponse(chunks));
  assert.deepEqual(value.result, result);
  checkOutcome(value.outcome, { kind: 'response_received' });
});

test('malformed UTF-8 is invalid JSON with no decoder exception attached', async () => {
  await failure(call(streamResponse([Uint8Array.of(0xff)])), { kind: 'invalid_json', httpStatus: 200 });
});

test('synthetic streamed fixtures do not call unbounded text or json helpers', async () => {
  checkOutcome((await call(syntheticResponse('{}'))).outcome, { kind: 'response_received' });
});

test('HTTP errors take priority over invalid JSON, shape, oversized body, and decoding', async () => {
  for (const response of [new Response(SECRET, { status: 403 }), new Response('null', { status: 403 }),
    new Response('a'.repeat(30001), { status: 403 }), streamResponse([Uint8Array.of(0xff)], { status: 403 })]) {
    await failure(call(response), { kind: 'http_error', httpStatus: 403, providerCode: null });
  }
});

test('a redirect response is an HTTP failure and no follow-up request is made', async () => {
  let calls = 0;
  await failure(customerNativeRequest({ ...options, fetcher: async () => {
    calls++; return new Response('{}', { status: 302, headers: { Location: `https://${SECRET}` } });
  } }), { kind: 'http_error', httpStatus: 302 });
  assert.equal(calls, 1);
});

test('raw transport errors including arbitrary code, stack, and cause are discarded', async () => {
  const raw = new Error(`Timeout upstream ${SECRET}`, { cause: new Error(SECRET) });
  raw.code = SECRET;
  raw.stack = SECRET;
  await failure(customerNativeRequest({ ...options, fetcher: async () => { throw raw; } }),
    { kind: 'transport_error', httpStatus: null, providerCode: null, providerRequestId: null, replayed: null });
});

test('an external AbortError is transport_error unless the owned signal aborted', async () => {
  await failure(customerNativeRequest({ ...options, fetcher: async () => { throw new DOMException(SECRET, 'AbortError'); } }),
    { kind: 'transport_error', httpStatus: null });
});

test('a body read transport failure has a sanitized outcome with the received status', async () => {
  const response = new Response(new ReadableStream({ start(controller) { controller.error(new Error(SECRET)); } }));
  await failure(call(response), { kind: 'transport_error', httpStatus: 200 });
});

test('HTTP error priority is preserved when its body read fails', async () => {
  const response = new Response(new ReadableStream({ start(controller) { controller.error(new Error(SECRET)); } }), { status: 500 });
  await failure(call(response), { kind: 'http_error', httpStatus: 500 });
});

test('deadline times out a fetcher that ignores cancellation', async () => {
  let signal;
  const caught = await failure(customerNativeRequest({ ...options, timeoutMs: 10, fetcher: (url, init) => {
    signal = init.signal; return new Promise(() => {});
  } }), { kind: 'timeout', httpStatus: null });
  assert.equal(signal.aborted, true);
  assert.ok(caught.outcome.elapsedMs < 2000);
});

test('deadline covers response-body streaming and cancels a stalled reader', async () => {
  let canceled = 0;
  let signal;
  const response = new Response(new ReadableStream({ cancel() { canceled++; return new Promise(() => {}); } }));
  await failure(call(response, { timeoutMs: 10, fetcher: async (url, init) => {
    signal = init.signal; return response;
  } }), { kind: 'timeout', httpStatus: 200 });
  assert.equal(signal.aborted, true);
  assert.equal(canceled, 1);
});

test('known HTTP failure remains HTTP failure even if its optional body stalls', async () => {
  const response = new Response(new ReadableStream({}), { status: 429 });
  await failure(call(response, { timeoutMs: 10 }), { kind: 'http_error', httpStatus: 429 });
});

test('UUID headers reject arbitrary, malformed, unversioned, and composite values', async () => {
  for (const id of [SECRET, '00000000-0000-0000-0000-000000000000',
    '12345678-1234-0123-8123-123456789abc', '12345678-1234-4123-7123-123456789abc',
    `${REQUEST_ID},${REQUEST_ID}`, ` ${REQUEST_ID}`, `${REQUEST_ID}\n${SECRET}`]) {
    checkOutcome((await call(syntheticResponse('{}', { 'x-request-id': id }))).outcome, { providerRequestId: null });
  }
  checkOutcome((await call(syntheticResponse('{}', { 'x-request-id': REQUEST_ID.toUpperCase() }))).outcome,
    { providerRequestId: REQUEST_ID.toUpperCase() });
});

test('Idempotent-Replayed accepts only exact true or false strings', async () => {
  for (const value of [SECRET, 'TRUE', 'False', '1', ' true ', true, false]) {
    checkOutcome((await call(syntheticResponse('{}', { 'idempotent-replayed': value }))).outcome, { replayed: null });
  }
  for (const [raw, expected] of [['true', true], ['false', false]]) {
    checkOutcome((await call(syntheticResponse('{}', { 'idempotent-replayed': raw }))).outcome, { replayed: expected });
  }
});

test('arbitrary response headers and throwing header getters cannot leak secrets', async () => {
  const headers = { 'x-request-id': SECRET, 'idempotent-replayed': SECRET, 'api-version-date': SECRET,
    authorization: SECRET, 'set-cookie': SECRET, 'x-provider-message': SECRET };
  checkOutcome((await call(syntheticResponse('{}', headers))).outcome,
    { providerRequestId: null, replayed: null, apiVersion: VERSION });
  const response = syntheticResponse('{}');
  response.headers.get = () => { throw new Error(SECRET); };
  checkOutcome((await call(response)).outcome, { providerRequestId: null, replayed: null });
});

test('only literal valid calendar dates enter apiVersion; header forwarding is unchanged', async () => {
  for (const version of [SECRET, '2026-02-30', '2026-13-01', '2026-1-1', '2026-12-01-extra', null]) {
    const value = await call(new Response('{}'), { version });
    checkOutcome(value.outcome, { apiVersion: null });
  }
  checkOutcome((await call(new Response('{}'), { version: '2024-02-29' })).outcome, { apiVersion: '2024-02-29' });
});

test('exported error constructor copies only sanitized bounded outcome fields', () => {
  const error = new CustomerNativeRequestError({ version: SECRET, kind: SECRET, httpStatus: 999,
    apiVersion: SECRET, elapsedMs: Number.MAX_SAFE_INTEGER, providerCode: SECRET,
    providerRequestId: SECRET, replayed: SECRET, body: SECRET, cause: SECRET, path: SECRET });
  checkOutcome(error.outcome, { kind: 'transport_error', httpStatus: null, apiVersion: null,
    elapsedMs: 2147483647, providerCode: null, providerRequestId: null, replayed: null });
  assert.equal(Object.hasOwn(error, 'cause'), false);
  assert.equal(inspect(error).includes(SECRET), false);
});

test('missing or invalid synthetic status is a sanitized transport failure', async () => {
  const response = syntheticResponse('{}');
  response.status = SECRET;
  await failure(call(response), { kind: 'transport_error', httpStatus: null });
});

test('a synchronous fetcher failure is sanitized without inspecting its error.code', async () => {
  const error = new Error(SECRET);
  Object.defineProperty(error, 'code', { get() { throw new Error(SECRET); } });
  await failure(customerNativeRequest({ ...options, fetcher() { throw error; } }),
    { kind: 'transport_error', providerCode: null });
});

test('same-class errors from outside the operation are not trusted or retained', async () => {
  const external = new CustomerNativeRequestError({ kind: 'invalid_json' });
  external.message = SECRET;
  external.stack = SECRET;
  external.cause = new Error(SECRET);
  external.outcome = { body: SECRET };
  await failure(customerNativeRequest({ ...options, fetcher: async () => { throw external; } }),
    { kind: 'transport_error', httpStatus: null });
});

test('owned timeout abort remains timeout when a fetcher rejects with a secret message', async () => {
  await failure(customerNativeRequest({ ...options, timeoutMs: 10, fetcher: (url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error(SECRET)), { once: true });
  }) }), { kind: 'timeout', httpStatus: null });
});

test('stream cancellation rejection cannot erase the size classification or escape', async () => {
  const response = { status: 200, headers: new Headers(), body: { getReader: () => ({
    async read() { return { done: false, value: encoder.encode('a'.repeat(30001)) }; },
    cancel() { return Promise.reject(new Error(SECRET)); },
    releaseLock() {}
  }) } };
  await failure(call(response), { kind: 'body_too_large', httpStatus: 200 });
});

test('JSON serialization failures attach a sanitized outcome without a provider call', async () => {
  let calls = 0;
  const body = { secret: SECRET };
  body.circular = body;
  await failure(customerNativeRequest({ ...options, body, fetcher() { calls++; throw new Error(SECRET); } }),
    { kind: 'transport_error', httpStatus: null });
  assert.equal(calls, 0);
});

test('exported error constructor accepts missing or null diagnostics safely', () => {
  for (const input of [undefined, null]) {
    checkOutcome(new CustomerNativeRequestError(input).outcome,
      { kind: 'transport_error', httpStatus: null, apiVersion: null, elapsedMs: 0,
        providerCode: null, providerRequestId: null, replayed: null });
  }
});
