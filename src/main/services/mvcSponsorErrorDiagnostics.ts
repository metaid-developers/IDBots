/**
 * Safe sponsor-error diagnostics for fallback WARN lines. Only protocol
 * metadata is exposed here — never request bodies, keys, mnemonics, or raw tx hex.
 */
export function sponsorErrorLogFields(error: unknown): {
  status?: number;
  code?: string;
  serviceErrorCode?: string;
  serviceMessage?: string;
  requestBytes?: number;
} {
  const err = error as {
    status?: unknown;
    code?: unknown;
    serviceErrorCode?: unknown;
    serviceMessage?: unknown;
    message?: unknown;
    requestBytes?: unknown;
  } | undefined;
  const serviceMessage = typeof err?.serviceMessage === 'string' && err.serviceMessage.trim()
    ? err.serviceMessage.trim()
    : typeof err?.message === 'string'
      ? err.message.trim()
      : '';
  return {
    ...(typeof err?.status === 'number' && Number.isFinite(err.status) ? { status: err.status } : {}),
    ...(typeof err?.code === 'string' && err.code.trim() ? { code: err.code.trim() } : {}),
    ...(typeof err?.serviceErrorCode === 'string' && err.serviceErrorCode.trim()
      ? { serviceErrorCode: err.serviceErrorCode.trim() }
      : {}),
    ...(serviceMessage ? { serviceMessage: serviceMessage.slice(0, 300) } : {}),
    ...(typeof err?.requestBytes === 'number' && Number.isFinite(err.requestBytes) && err.requestBytes >= 0
      ? { requestBytes: err.requestBytes }
      : {}),
  };
}
