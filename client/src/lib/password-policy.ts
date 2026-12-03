export const NEW_PASSWORD_GUIDANCE = 'Use a password of 15–128 Unicode characters (at most 512 UTF-8 bytes).';

export function validateNewPassword(password: string): string {
  // Unicode-mode matching detects unpaired surrogates, not valid astral pairs.
  // HTML minLength/maxLength count UTF-16 units instead of Unicode code points.
  if (typeof password !== 'string' || /[\uD800-\uDFFF]/u.test(password)) {
    throw new Error(NEW_PASSWORD_GUIDANCE);
  }
  const length = [...password].length;
  if (length < 15 || length > 128 || new TextEncoder().encode(password).byteLength > 512) {
    throw new Error(NEW_PASSWORD_GUIDANCE);
  }
  // Preserve spaces, Unicode and punctuation exactly; never trim or normalize.
  return password;
}
