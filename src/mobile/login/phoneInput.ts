/**
 * Normalize mainland China mobile input from typing or clipboard paste.
 * Strips formatting characters and leading +86 / 86 / 0086 country codes so
 * pasting "+86 138 0013 8000" yields "13800138000" instead of truncating.
 */
export function normalizeMainlandPhoneInput(raw: string): string {
  const trimmed = raw.trim();
  let digits = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith('+86')) {
    digits = digits.slice(2);
  } else if (digits.length === 15 && digits.startsWith('00861')) {
    digits = digits.slice(4);
  } else if (digits.length === 13 && digits.startsWith('861')) {
    digits = digits.slice(2);
  }
  return digits.slice(0, 11);
}
