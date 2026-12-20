import { MOCK_LOGIN_API } from '../buildFlags';

/**
 * Login API seam (C3 control-plane auth endpoints + additive invite preview).
 *
 * The page talks ONLY to these functions. Under `VITE_MOBILE_MOCK=1`
 * (`pnpm dev:mobile`) the functions below serve the REQ-E-8 demo mocks; any
 * other build hits the real C3 endpoints per 01-interface-contracts.md and
 * CR-WSE-005-mobile-invite-system.md:
 * `GET /api/v1/auth/invite/preview`, `POST /api/v1/auth/sms/send`,
 * `POST /api/v1/auth/sms/verify`, `GET /api/v1/me`,
 * `POST /api/v1/auth/logout`, and `POST /api/v1/account/deletion-request`.
 *
 * Logging never includes the phone number, the SMS code, the invite code, or
 * the display name (SEC-12).
 */

export interface LoginUser {
  id: string;
  phoneMasked: string;
  createdAt: number;
  locale: 'zh' | 'en';
}

export interface LoginTenant {
  status:
    | 'provisioning'
    | 'booting'
    | 'onboarding'
    | 'ready'
    | 'degraded'
    | 'upgrading'
    | 'stopped'
    | 'failed'
    | 'suspended';
  phase: string | null;
  appVersion: string | null;
  contractVersion: string | null;
  error: string | null;
}

export interface SendCodeResult {
  resendAfterSec: number;
}

/** One-time graphical challenge issued before a login SMS can be sent. */
export interface SmsCaptchaChallenge {
  challengeId: string;
  imageDataUrl: string;
  expiresInSec: number;
}

export interface SendCodeCaptchaInput {
  captchaId: string;
  captchaAnswer: string;
}

export type LoginMode = 'cloud' | 'desktop';

export type NodeKind = 'cloud' | 'desktop';

export interface NodeSummary {
  id: string;
  kind: NodeKind;
  name: string;
  online: boolean;
  status: string;
  platform?: 'darwin' | 'win32' | 'linux';
  appVersion: string | null;
  contractVersion: string | null;
  lastSeenAt: number | null;
}

export interface SendCodeOptions {
  inviteCode?: string;
  mode?: LoginMode;
  captcha?: SendCodeCaptchaInput;
}

export interface InvitePreviewResult {
  valid: boolean;
  code: string;
  reasonCode?: string;
  planId?: string;
  planName?: string;
  planNameEn?: string;
  periodDays?: number;
  dailyCapFull?: boolean;
  registrationEnabled?: boolean;
}

export interface VerifyCodeResult {
  user: LoginUser;
  tenant: LoginTenant | null;
  nodes?: NodeSummary[];
}

/** C3 `sms/verify` extras: invite-only sign-up, display name, and login mode. */
export interface VerifyCodeOptions {
  inviteCode?: string;
  displayName?: string;
  mode?: LoginMode;
}

export interface GetMeResult {
  user: LoginUser;
  tenant: LoginTenant | null;
  nodes?: NodeSummary[];
}

export interface RenameNodeResult {
  node: NodeSummary;
}

export interface LogoutResult {
  success: boolean;
}

export interface AccountDeletionResult {
  success: boolean;
}

/** C3 error body: `{"error":{"code":"…","message":"…"}}`. */
interface ApiErrorBody {
  error?: { code?: string; message?: string };
}

function errorWithCode(code: string, detail?: string): Error & { code: string; detail?: string } {
  const error = new Error(`loginApi: ${code}`) as Error & { code: string; detail?: string };
  error.code = code;
  // The control plane keeps the C3 error-code contract and carries the precise
  // sub-reason in `error.message` (e.g. `sms send refused: SMS_TOO_FREQUENT`),
  // so the page can classify on the stable marker without changing the contract.
  if (detail) error.detail = detail;
  return error;
}

/** Maps a C3 error response to a page-dispatchable error code. */
async function responseError(response: Response): Promise<Error & { code: string }> {
  let code = '';
  let detail: string | undefined;
  try {
    const body = (await response.json()) as ApiErrorBody;
    if (typeof body?.error?.code === 'string' && body.error.code) {
      code = body.error.code;
    }
    if (typeof body?.error?.message === 'string' && body.error.message) {
      detail = body.error.message;
    }
  } catch {
    // Non-JSON error body: fall through to the status-derived code.
  }
  if (!code && response.status === 401) {
    code = 'UNAUTHORIZED';
  }
  if (!code) {
    code = `HTTP_${response.status}`;
  }
  return errorWithCode(code, detail);
}

async function requestJson<T>(
  path: string,
  init?: { method?: string; jsonBody?: unknown },
): Promise<T> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    method: init?.method ?? 'GET',
    ...(init?.jsonBody !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.jsonBody) }
      : {}),
  });
  if (!response.ok) {
    throw await responseError(response);
  }
  return (await response.json()) as T;
}

// ---------------------------------------------------------------------------
// Real C3 implementation.
// ---------------------------------------------------------------------------

/** Additive `GET /api/v1/auth/invite/preview?code=...` (CR-WSE-005). */
export async function previewInvite(code: string): Promise<InvitePreviewResult> {
  const normalized = code.trim().toUpperCase();
  if (!normalized) {
    return { valid: false, code: '' };
  }
  if (MOCK_LOGIN_API) {
    return mockPreviewInvite(normalized);
  }
  console.info('[loginApi] previewInvite');
  return requestJson<InvitePreviewResult>(
    `/api/v1/auth/invite/preview?code=${encodeURIComponent(normalized)}`,
  );
}

/**
 * C3 `POST /api/v1/auth/sms/send` with `{ phone, purpose: 'login', inviteCode? }`.
 * When `inviteCode` is omitted, the exact `{ phone, purpose }` body is sent.
 */
export async function sendCode(
  phone: string,
  purpose = 'login',
  options?: SendCodeOptions,
): Promise<SendCodeResult> {
  const inviteCode = options?.inviteCode?.trim();
  const mode = options?.mode;
  const captcha = options?.captcha;
  if (MOCK_LOGIN_API) {
    return mockSendCode(phone, purpose, inviteCode, mode);
  }
  console.info('[loginApi] sendCode', {
    purpose,
    ...(inviteCode ? { hasInviteCode: true } : {}),
    ...(mode ? { mode } : {}),
    ...(captcha ? { hasCaptcha: true } : {}),
  });
  if (!/^\+86\d{11}$/.test(phone)) {
    throw errorWithCode('INVALID_PHONE');
  }
  const jsonBody: Record<string, unknown> = { phone, purpose };
  if (inviteCode) jsonBody.inviteCode = inviteCode;
  if (mode) jsonBody.mode = mode;
  if (captcha) {
    jsonBody.captchaId = captcha.captchaId;
    jsonBody.captchaAnswer = captcha.captchaAnswer;
  }
  return requestJson<SendCodeResult>('/api/v1/auth/sms/send', {
    method: 'POST',
    jsonBody,
  });
}

/**
 * Additive `POST /api/v1/auth/sms/captcha` with `{ phone }` -> one-time
 * graphical human-verification challenge (PNG data URL, 5-minute TTL).
 */
export async function requestSmsCaptcha(phone: string): Promise<SmsCaptchaChallenge> {
  if (!/^\+86\d{11}$/.test(phone)) {
    throw errorWithCode('INVALID_PHONE');
  }
  if (MOCK_LOGIN_API) {
    return mockRequestSmsCaptcha();
  }
  console.info('[loginApi] requestSmsCaptcha');
  const result = await requestJson<Partial<SmsCaptchaChallenge>>('/api/v1/auth/sms/captcha', {
    method: 'POST',
    jsonBody: { phone },
  });
  if (
    typeof result?.challengeId !== 'string'
    || result.challengeId.length === 0
    || typeof result?.imageDataUrl !== 'string'
    || !result.imageDataUrl.startsWith('data:image/png;base64,')
  ) {
    throw errorWithCode('MALFORMED_RESPONSE');
  }
  return {
    challengeId: result.challengeId,
    imageDataUrl: result.imageDataUrl,
    expiresInSec:
      typeof result.expiresInSec === 'number' && result.expiresInSec > 0
        ? result.expiresInSec
        : 300,
  };
}

/**
 * C3 `POST /api/v1/auth/sms/verify` with
 * `{ phone, code, inviteCode?, displayName?, mode? }`. Success sets the
 * `idb_session` cookie; error codes pass through verbatim.
 */
export async function verifyCode(
  phone: string,
  code: string,
  options?: VerifyCodeOptions,
): Promise<VerifyCodeResult> {
  if (MOCK_LOGIN_API) {
    return mockVerifyCode(phone, code, options);
  }
  const inviteCode = options?.inviteCode;
  const displayName = options?.displayName;
  const mode = options?.mode;
  console.info('[loginApi] verifyCode', {
    hasInviteCode: Boolean(inviteCode),
    hasDisplayName: Boolean(displayName),
    ...(mode ? { mode } : {}),
  });
  if (!code) {
    throw errorWithCode('CODE_INVALID');
  }
  return requestJson<VerifyCodeResult>('/api/v1/auth/sms/verify', {
    method: 'POST',
    jsonBody: {
      phone,
      code,
      ...(inviteCode !== undefined ? { inviteCode } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
      ...(mode !== undefined ? { mode } : {}),
    },
  });
}

/** C3 `GET /api/v1/me` (session cookie). */
export async function getMe(options?: { retry?: boolean }): Promise<GetMeResult> {
  if (MOCK_LOGIN_API) {
    return mockGetMe();
  }
  console.info('[loginApi] getMe', options?.retry ? { retry: true } : undefined);
  const path = options?.retry ? '/api/v1/me?retry=1' : '/api/v1/me';
  return requestJson<GetMeResult>(path);
}

/** C3 `POST /api/v1/auth/logout` (204, cookie cleared). */
export async function logout(): Promise<LogoutResult> {
  if (MOCK_LOGIN_API) {
    return mockLogout();
  }
  console.info('[loginApi] logout');
  const response = await fetch('/api/v1/auth/logout', {
    credentials: 'same-origin',
    method: 'POST',
  });
  if (!response.ok) {
    throw await responseError(response);
  }
  return { success: true };
}

/**
 * C3 `POST /api/v1/account/deletion-request` (`{ reason? }` ->
 * `202 { requestId }`; the control plane keeps the account in a
 * pending-deletion grace period server-side).
 */
export async function requestAccountDeletion(reason?: string): Promise<AccountDeletionResult> {
  if (MOCK_LOGIN_API) {
    return mockRequestAccountDeletion(reason);
  }
  const trimmed = reason?.trim();
  console.info('[loginApi] requestAccountDeletion', { hasReason: Boolean(trimmed) });
  await requestJson<{ requestId: string }>('/api/v1/account/deletion-request', {
    method: 'POST',
    jsonBody: trimmed ? { reason: trimmed } : {},
  });
  return { success: true };
}

/** CR-DESK-001 `PATCH /api/v1/nodes/:nodeId` to rename a bound Desktop node. */
export async function renameNode(nodeId: string, deviceName: string): Promise<RenameNodeResult> {
  const trimmed = deviceName.trim();
  if (!trimmed || trimmed.length > 64) {
    throw errorWithCode('INVALID_ARGS');
  }
  if (MOCK_LOGIN_API) {
    return mockRenameNode(nodeId, trimmed);
  }
  console.info('[loginApi] renameNode');
  return requestJson<RenameNodeResult>(`/api/v1/nodes/${encodeURIComponent(nodeId)}`, {
    method: 'PATCH',
    jsonBody: { deviceName: trimmed },
  });
}

/** CR-DESK-001 `DELETE /api/v1/nodes/:nodeId` to revoke a bound Desktop node. */
export async function revokeNode(nodeId: string): Promise<{ success: boolean }> {
  if (MOCK_LOGIN_API) {
    return mockRevokeNode(nodeId);
  }
  console.info('[loginApi] revokeNode');
  const response = await fetch(`/api/v1/nodes/${encodeURIComponent(nodeId)}`, {
    credentials: 'same-origin',
    method: 'DELETE',
  });
  if (!response.ok) {
    throw await responseError(response);
  }
  return { success: true };
}

// ---------------------------------------------------------------------------
// REQ-E-8 demo mocks, active only under VITE_MOBILE_MOCK=1.
// ---------------------------------------------------------------------------

const MOCK_LATENCY_MS = 300;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const MOCK_SESSION_STORAGE_KEY = 'idbots.mockLoginSession';

function readMockSession(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(MOCK_SESSION_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeMockSession(phone: string | null): void {
  mockSessionPhone = phone;
  if (typeof window === 'undefined') return;
  try {
    if (phone) window.sessionStorage.setItem(MOCK_SESSION_STORAGE_KEY, phone);
    else window.sessionStorage.removeItem(MOCK_SESSION_STORAGE_KEY);
  } catch {
    return;
  }
}

const verifiedPhones = new Set<string>();
let mockSessionPhone: string | null = readMockSession();
let mockMePollCount = 0;

async function mockPreviewInvite(normalized: string): Promise<InvitePreviewResult> {
  console.info('[loginApi] previewInvite called (mock)');
  await wait(120);
  if (normalized === 'BAD') {
    return {
      valid: false,
      code: normalized,
      reasonCode: 'INVITE_INVALID_CODE',
      planId: 'me_pro',
      planName: 'ID.Student',
      planNameEn: 'ID.Student',
      periodDays: 14,
      dailyCapFull: false,
      registrationEnabled: true,
    };
  }
  if (normalized === 'FULL') {
    return {
      valid: false,
      code: normalized,
      reasonCode: 'INVITE_CODE_EXHAUSTED',
      planId: 'me_pro',
      planName: 'ID.Student',
      planNameEn: 'ID.Student',
      periodDays: 14,
      dailyCapFull: false,
      registrationEnabled: true,
    };
  }
  if (normalized === 'OFF') {
    return {
      valid: false,
      code: normalized,
      reasonCode: 'INVITE_DISABLED',
      planId: 'me_pro',
      planName: 'ID.Student',
      planNameEn: 'ID.Student',
      periodDays: 14,
      dailyCapFull: false,
      registrationEnabled: false,
    };
  }
  if (normalized === 'CAPFULL') {
    return {
      valid: false,
      code: normalized,
      reasonCode: 'INVITE_DAILY_CAP_FULL',
      planId: 'me_pro',
      planName: 'ID.Student',
      planNameEn: 'ID.Student',
      periodDays: 14,
      dailyCapFull: true,
      registrationEnabled: true,
    };
  }
  return {
    valid: true,
    code: normalized,
    planId: 'me_pro',
    planName: 'ID.Student',
    planNameEn: 'ID.Student',
    periodDays: 14,
    dailyCapFull: false,
    registrationEnabled: true,
  };
}

function validateMockInviteCode(inviteCode: string): void {
  const upper = inviteCode.trim().toUpperCase();
  if (upper === 'FULL') {
    throw errorWithCode('INVITE_EXHAUSTED');
  }
  if (upper === 'BAD') {
    throw errorWithCode('INVITE_INVALID');
  }
  if (upper === 'CAPFULL') {
    throw errorWithCode('INVITE_DAILY_CAP_FULL');
  }
  if (upper === 'OFF') {
    throw errorWithCode('INVITE_DISABLED');
  }
}

const mockDesktopNodes: NodeSummary[] = [];

async function mockRequestSmsCaptcha(): Promise<SmsCaptchaChallenge> {
  console.info('[loginApi] requestSmsCaptcha called (mock)');
  await wait(MOCK_LATENCY_MS);
  const svg = [
    '<svg xmlns="http://www.w3.org/2000/svg" width="168" height="56" viewBox="0 0 168 56">',
    '<rect width="168" height="56" rx="8" fill="#f5f6f8"/>',
    '<text x="18" y="38" font-family="monospace" font-size="30" font-weight="700" fill="#20232a">4A7K</text>',
    '<path d="M20 22 C60 10 96 44 150 26" stroke="#8aa0bf" stroke-width="2" fill="none" opacity="0.55"/>',
    '</svg>',
  ].join('');
  return {
    challengeId: `mock_captcha_${Date.now().toString(36)}`,
    imageDataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
    expiresInSec: 300,
  };
}

async function mockSendCode(
  phone: string,
  purpose: string,
  inviteCode?: string,
  mode?: LoginMode,
): Promise<SendCodeResult> {
  console.info('[loginApi] sendCode called (mock)', {
    purpose,
    ...(inviteCode ? { hasInviteCode: true } : {}),
    ...(mode ? { mode } : {}),
  });
  await wait(MOCK_LATENCY_MS);
  if (!/^\+86\d{11}$/.test(phone)) {
    throw errorWithCode('INVALID_PHONE');
  }
  if (mode !== 'desktop' && inviteCode && !verifiedPhones.has(phone)) {
    validateMockInviteCode(inviteCode);
  }
  return { resendAfterSec: 60 };
}

async function mockVerifyCode(
  phone: string,
  code: string,
  options?: VerifyCodeOptions,
): Promise<VerifyCodeResult> {
  const inviteCode = options?.inviteCode;
  const displayName = options?.displayName;
  const mode = options?.mode;
  console.info('[loginApi] verifyCode called (mock)', {
    hasInviteCode: Boolean(inviteCode),
    hasDisplayName: Boolean(displayName),
    ...(mode ? { mode } : {}),
  });
  await wait(MOCK_LATENCY_MS);
  if (!code) {
    throw errorWithCode('CODE_INVALID');
  }
  if (code === '000000') {
    throw errorWithCode('CODE_EXPIRED');
  }
  if (mode === 'desktop') {
    verifiedPhones.add(phone);
    writeMockSession(phone);
    if (mockDesktopNodes.length === 0) {
      mockDesktopNodes.push({
        id: 'd_mock_mac',
        kind: 'desktop',
        name: 'My MacBook Pro',
        online: true,
        status: 'online',
        platform: 'darwin',
        appVersion: '1.0.0',
        contractVersion: '1.0.0',
        lastSeenAt: Date.now(),
      });
    }
    return {
      user: {
        id: 'mock-user',
        phoneMasked: `${phone.slice(0, 3)}****${phone.slice(-4)}`,
        createdAt: Date.now(),
        locale: 'zh',
      },
      tenant: null,
      nodes: [...mockDesktopNodes],
    };
  }
  const isReturningPhone = verifiedPhones.has(phone);
  if (!isReturningPhone && !inviteCode) {
    throw errorWithCode('INVITE_REQUIRED');
  }
  if (inviteCode) {
    validateMockInviteCode(inviteCode);
  }
  verifiedPhones.add(phone);
  writeMockSession(phone);
  mockMePollCount = 0;
  return {
    user: {
      id: 'mock-user',
      phoneMasked: `${phone.slice(0, 3)}****${phone.slice(-4)}`,
      createdAt: Date.now(),
      locale: 'zh',
    },
    tenant: {
      status: 'provisioning',
      phase: null,
      appVersion: null,
      contractVersion: null,
      error: null,
    },
  };
}

async function mockRenameNode(nodeId: string, deviceName: string): Promise<RenameNodeResult> {
  await wait(120);
  const existing = mockDesktopNodes.find((n) => n.id === nodeId);
  if (!existing) {
    throw errorWithCode('NOT_FOUND');
  }
  existing.name = deviceName;
  return { node: { ...existing } };
}

async function mockRevokeNode(nodeId: string): Promise<{ success: boolean }> {
  await wait(120);
  const idx = mockDesktopNodes.findIndex((n) => n.id === nodeId);
  if (idx < 0) {
    throw errorWithCode('NOT_FOUND');
  }
  mockDesktopNodes.splice(idx, 1);
  return { success: true };
}

const TENANT_PROGRESSION: LoginTenant['status'][] = [
  'provisioning',
  'provisioning',
  'booting',
  'booting',
  'onboarding',
  'onboarding',
];

const TENANT_PHASE: Partial<Record<LoginTenant['status'], string>> = {
  booting: 'starting-services',
  onboarding: 'initializing-workspace',
};

async function mockGetMe(): Promise<GetMeResult> {
  console.info('[loginApi] getMe called (mock)');
  await wait(MOCK_LATENCY_MS);
  if (!mockSessionPhone) {
    throw errorWithCode('UNAUTHORIZED');
  }
  mockMePollCount += 1;
  const status = TENANT_PROGRESSION[mockMePollCount - 1] ?? 'ready';
  return {
    user: {
      id: 'mock-user',
      phoneMasked: `${mockSessionPhone.slice(0, 3)}****${mockSessionPhone.slice(-4)}`,
      createdAt: Date.now(),
      locale: 'zh',
    },
    tenant: {
      status,
      phase: TENANT_PHASE[status] ?? null,
      appVersion: null,
      contractVersion: null,
      error: null,
    },
  };
}

/** Clears the mock session and resets the tenant progression. */
async function mockLogout(): Promise<LogoutResult> {
  console.info('[loginApi] logout called (mock)');
  await wait(MOCK_LATENCY_MS);
  writeMockSession(null);
  mockMePollCount = 0;
  return { success: true };
}

async function mockRequestAccountDeletion(reason?: string): Promise<AccountDeletionResult> {
  console.info('[loginApi] requestAccountDeletion called (mock)', {
    hasReason: Boolean(reason && reason.trim()),
  });
  await wait(MOCK_LATENCY_MS);
  if (!mockSessionPhone) {
    throw errorWithCode('UNAUTHORIZED');
  }
  writeMockSession(null);
  mockMePollCount = 0;
  return { success: true };
}
