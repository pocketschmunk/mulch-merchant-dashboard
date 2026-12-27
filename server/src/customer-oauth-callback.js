// RFC 6749 §4.1.2: unknown response metadata is ignored, never used as authority.
// Whop returns code/state; neither endpoint may infer scopes or identity here.
export function customerOAuthCallbackIssue(url, method) {
  const keys = [...url.searchParams.keys()];
  if (method !== 'GET' || url.search.length > 4096 || keys.length > 16 || new Set(keys).size !== keys.length)
    return 'callback_shape_invalid';
  if (keys.some(key => ['error', 'error_description', 'error_uri'].includes(key)))
    return 'provider_authorization_error';
  if (keys.some(key => ['iss', 'access_token', 'id_token', 'token_type', 'response'].includes(key)))
    return 'unsupported_callback_authority';
  if (url.searchParams.getAll('state').length !== 1 || url.searchParams.getAll('code').length !== 1)
    return 'callback_shape_invalid';
  return null;
}

// OAuth authorization codes are opaque VSCHAR strings, not identifiers or JWTs.
// Preserve decoded code bytes; existing finite query/code bounds remain in force.
export const validCustomerOAuthCode = value => typeof value === 'string' && value.length > 0
  && value.length <= 2048 && !/[^\x20-\x7e]/.test(value);
