/** metalet-sign-v1 wire format. Parsing does not authenticate a signer. */
export const EXTERNAL_SIGNER_PROTOCOL_VERSION = 1;
export const EXTERNAL_SIGNER_SCHEME = 'metalet://sign';
export type ExternalSignAction = 'signMessage' | 'signPsbt' | 'signMvcTx';

export interface ExternalSignRequest {
  action: ExternalSignAction;
  requestId: string;
  app: string;
  chain: string;
  summary: string;
  message?: string;
  payload?: string;
  callback?: string;
}

export interface ExternalSignMessageResponse {
  v: 1;
  requestId?: string;
  action: 'signMessage';
  ownerGlobalMetaId: string;
  ownerPublicKey: string;
  mvcAddress?: string;
  signedMessage: string;
  signature: string;
  algorithm?: string;
}

function isAction(value: unknown): value is ExternalSignAction {
  return value === 'signMessage' || value === 'signPsbt' || value === 'signMvcTx';
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function buildExternalSignUri(input: ExternalSignRequest): string {
  const { action, requestId, app, chain, summary } = input;
  if (!isAction(action) || ![requestId, app, chain, summary].every(nonempty)) {
    throw new Error('Invalid external signing request.');
  }
  const params = new URLSearchParams({
    v: String(EXTERNAL_SIGNER_PROTOCOL_VERSION), action, requestId, app, chain, summary,
  });
  for (const key of ['message', 'payload', 'callback'] as const) {
    if (input[key] !== undefined) params.set(key, input[key]);
  }
  return `${EXTERNAL_SIGNER_SCHEME}?${params}`;
}

export function parseExternalSignUri(uri: string): (ExternalSignRequest & { v: 1 }) | null {
  if (typeof uri !== 'string' || !uri.startsWith(`${EXTERNAL_SIGNER_SCHEME}?`) || uri.includes('#')) return null;
  const params = new URLSearchParams(uri.slice(EXTERNAL_SIGNER_SCHEME.length + 1));
  if (new Set(params.keys()).size !== params.size || params.get('v') !== String(EXTERNAL_SIGNER_PROTOCOL_VERSION)) {
    return null;
  }
  const action = params.get('action');
  const requestId = params.get('requestId');
  const app = params.get('app');
  const chain = params.get('chain');
  const summary = params.get('summary');
  if (!isAction(action) || !nonempty(requestId) || !nonempty(app) || !nonempty(chain) || !nonempty(summary)) {
    return null;
  }
  const request: ExternalSignRequest = { action, requestId, app, chain, summary };
  for (const key of ['message', 'payload', 'callback'] as const) {
    if (params.has(key)) request[key] = params.get(key)!;
  }
  return { v: EXTERNAL_SIGNER_PROTOCOL_VERSION, ...request };
}

export function parseExternalSignMessageResponse(
  raw: string | Record<string, unknown>,
): ExternalSignMessageResponse | null {
  let value: Record<string, unknown>;
  try {
    value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { v, action, ownerGlobalMetaId, ownerPublicKey, signedMessage, signature } = value;
  if (v !== EXTERNAL_SIGNER_PROTOCOL_VERSION || action !== 'signMessage'
    || !nonempty(ownerGlobalMetaId) || !nonempty(ownerPublicKey) || !nonempty(signedMessage) || !nonempty(signature)) {
    return null;
  }
  const response: ExternalSignMessageResponse = { v, action, ownerGlobalMetaId, ownerPublicKey, signedMessage, signature };
  for (const key of ['requestId', 'mvcAddress', 'algorithm'] as const) {
    const field = value[key];
    if (field === undefined) continue;
    if (!nonempty(field)) return null;
    response[key] = field;
  }
  return response;
}
