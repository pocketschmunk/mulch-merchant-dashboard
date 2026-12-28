import { performance } from 'node:perf_hooks';
import { AppError } from './security.js';

const API = 'https://api.whop.com';
const BODY_LIMIT = 30000;
const MESSAGE = 'Customer authentication request could not be completed. No provider success is implied.';
const KINDS = new Set(['response_received', 'http_error', 'invalid_json', 'invalid_shape',
  'body_too_large', 'transport_error', 'timeout']);
const PROVIDER_CODES = new Set(['bad_request', 'validation_error', 'unauthorized', 'forbidden',
  'not_found', 'rate_limit_exceeded', 'insufficient_scope', 'idempotency_key_mismatch',
  'internal_server_error', 'confirmation_token_expired', 'confirmation_token_consumed',
  'invalid_confirmation_token']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const httpStatus = value => Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
const providerCode = value => typeof value === 'string' && PROVIDER_CODES.has(value) ? value : null;
const requestId = value => typeof value === 'string' && UUID.test(value) ? value : null;
function apiDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:-[1-9][0-9]{0,2})?$/.test(value)) return null;
  const day = value.slice(0, 10), date = new Date(`${day}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day ? value : null;
}
function sanitizedOutcome(value = {}) {
  if (!value || typeof value !== 'object') value = {};
  return Object.freeze({
    version: 1,
    kind: KINDS.has(value.kind) ? value.kind : 'transport_error',
    httpStatus: httpStatus(value.httpStatus),
    apiVersion: apiDate(value.apiVersion),
    elapsedMs: Number.isSafeInteger(value.elapsedMs) && value.elapsedMs >= 0
      ? Math.min(value.elapsedMs, 2147483647) : 0,
    providerCode: providerCode(value.providerCode),
    providerRequestId: requestId(value.providerRequestId),
    replayed: typeof value.replayed === 'boolean' ? value.replayed : null
  });
}

/** A fixed public error plus a strictly bounded, non-sensitive diagnostic record.
 * Never retain the provider response, original exception, or its cause/stack. */
export class CustomerNativeRequestError extends AppError {
  constructor(outcome) {
    super('customer_auth_unavailable', MESSAGE, 503);
    this.name = 'CustomerNativeRequestError';
    this.outcome = sanitizedOutcome(outcome);
  }
}

function header(response, name) {
  try { return response.headers?.get?.(name) ?? null; } catch { return null; }
}
function responseCode(value) {
  const error = value && typeof value === 'object' && !Array.isArray(value) ? value.error : null;
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
  return providerCode(error.code) ?? providerCode(error.type);
}

/** One native request, no retries or identity decisions. All diagnostics are
 * allowlisted; callers retain responsibility for native identity validation. */
export async function customerNativeRequest({ fetcher, path, credential, body, idempotencyKey,
  version, timeoutMs = 15000 }) {
  const started = performance.now();
  const controller = new AbortController();
  // Keep the production deadline at most fifteen seconds; shorter values allow
  // offline tests and callers with a smaller remaining request budget.
  const duration = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 15000) : 15000;
  const metadata = { httpStatus: null, apiVersion: apiDate(version), providerRequestId: null, replayed: null };
  const receivedHttpError = () => metadata.httpStatus !== null
    && (metadata.httpStatus < 200 || metadata.httpStatus >= 300);
  const outcome = (kind, code = null) => sanitizedOutcome({ ...metadata, kind, providerCode: code,
    elapsedMs: Math.max(0, Math.min(2147483647, Math.floor(performance.now() - started))) });
  const classifiedErrors = new WeakSet();
  const failure = (kind, code = null) => {
    const error = new CustomerNativeRequestError(outcome(kind, code));
    classifiedErrors.add(error);
    return error;
  };
  let reader = null;
  let canceled = false;
  let timer;
  function cancelReader() {
    if (!reader || canceled) return;
    canceled = true;
    // Cancellation itself can reject or stall. Do not await it or retain its error.
    try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {}
  }
  function checkDeadline() {
    // Also notice a deadline elapsed during synchronous fixture/request work,
    // before the event loop had a chance to run the timeout callback.
    if (!controller.signal.aborted && performance.now() - started >= duration) {
      controller.abort();
      cancelReader();
    }
    if (controller.signal.aborted) throw failure(receivedHttpError() ? 'http_error' : 'timeout');
  }
  async function boundedText(response) {
    checkDeadline();
    if (response.body === null) return '';
    // Deliberately no text()/json() fallback: those allocate an unbounded body.
    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let text = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        checkDeadline();
        if (done) break;
        if (!(value instanceof Uint8Array)) throw failure(receivedHttpError() ? 'http_error' : 'transport_error');
        bytes += value.byteLength;
        if (bytes > BODY_LIMIT) {
          cancelReader();
          throw failure(receivedHttpError() ? 'http_error' : 'body_too_large');
        }
        try { text += decoder.decode(value, { stream: true }); }
        catch { cancelReader(); throw failure(receivedHttpError() ? 'http_error' : 'invalid_json'); }
      }
      try { return text + decoder.decode(); }
      catch { throw failure(receivedHttpError() ? 'http_error' : 'invalid_json'); }
    } finally {
      // A release can fail after deadline cancellation while a read is pending.
      try { reader.releaseLock(); } catch {}
    }
  }
  async function request() {
    try {
      const response = await fetcher(`${API}${path}`, {
        method: body ? 'POST' : 'GET', redirect: 'error', signal: controller.signal,
        headers: { Accept: 'application/json', ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(path.startsWith('/api/v1/') ? { 'Api-Version-Date': version } : {}),
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      checkDeadline();
      metadata.httpStatus = httpStatus(response.status);
      if (metadata.httpStatus === null) throw failure('transport_error');
      metadata.providerRequestId = requestId(header(response, 'x-request-id'));
      const replayed = header(response, 'Idempotent-Replayed');
      metadata.replayed = replayed === 'true' ? true : replayed === 'false' ? false : null;
      const text = await boundedText(response);
      let result;
      try { result = JSON.parse(text); }
      catch { throw failure(receivedHttpError() ? 'http_error' : 'invalid_json'); }
      const code = responseCode(result);
      if (receivedHttpError()) throw failure('http_error', code);
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw failure('invalid_shape');
      checkDeadline();
      return { result, outcome: outcome('response_received', code) };
    } catch (error) {
      // Preserve only classifications created in this operation. Even an
      // externally supplied same-class error may contain a raw cause or message.
      if (classifiedErrors.has(error)) throw error;
      cancelReader();
      throw failure(receivedHttpError() ? 'http_error' : controller.signal.aborted ? 'timeout' : 'transport_error');
    }
  }
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      cancelReader();
      reject(failure(receivedHttpError() ? 'http_error' : 'timeout'));
    }, duration);
  });
  try { return await Promise.race([request(), deadline]); }
  catch (error) {
    if (classifiedErrors.has(error)) throw error;
    throw failure(controller.signal.aborted ? 'timeout' : 'transport_error');
  } finally { clearTimeout(timer); }
}
