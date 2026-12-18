import type { AppContext } from '../context.js';
import {
  HttpError,
  optionalStringField,
  requireStringField,
  writeJson,
  type RequestCtx,
  type Route,
} from '../http.js';
import { encryptSecret, maskPhone, sha256Hex } from '../crypto.js';
import { newDesktopNodeId, newDeviceToken, newGatewaySecret, newUserId } from '../ids.js';
import { consumeSmsCode, issueSmsCode, publicUser, validateSmsCode } from './auth.js';
import { checkSmsPurposeBudget } from '../rateLimit.js';
import { maybeAlertSmsBudgetExhausted } from '../smsBudgetAlert.js';
import {
  createDesktopBindChallenge,
  humanVerificationMarker,
  verifyAndConsumeDesktopBindChallenge,
  type HumanVerificationRefusal,
} from '../humanVerification.js';
import { DESKTOP_TUNNEL_WS_PATH, type DesktopPlatform } from '../services/desktopTunnelProtocol.js';
import type { DesktopNodeRow } from '../services/nodes.js';

/**
 * Desktop binding & lifecycle endpoints (CR-DESK-001 §4.1).
 *
 * Desktop IDBots is a native process, never a browser origin: these routes opt
 * out of browser CSRF Origin checks (`skipOriginCheck: true`) and never set or
 * read `idb_session` cookies.
 */

const PHONE_RE = /^\+861\d{10}$/;
const DESKTOP_BIND_PURPOSE = 'desktop_bind';
const VALID_PLATFORMS = new Set<DesktopPlatform>(['darwin', 'win32', 'linux']);
const MAX_DEVICE_NAME_LEN = 64;
const MAX_VERSION_LEN = 64;

interface UserRow {
  id: string;
  phone_e164: string;
  display_name: string;
  locale: string;
  status: string;
  created_at: number;
}

function bearerTokenFrom(reqCtx: RequestCtx): string {
  const header = reqCtx.req?.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new HttpError(401, 'UNAUTHORIZED', 'missing bearer device token');
  }
  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    throw new HttpError(401, 'UNAUTHORIZED', 'empty bearer device token');
  }
  return token;
}

function findDesktopNodeByToken(app: AppContext, rawToken: string): DesktopNodeRow | undefined {
  return app.db
    .prepare('SELECT * FROM desktop_nodes WHERE device_token_hash = ?')
    .get(sha256Hex(rawToken)) as DesktopNodeRow | undefined;
}

function relayWsUrlForOrigin(publicOrigin: string): string {
  const trimmed = publicOrigin.replace(/\/+$/, '');
  const wsOrigin = trimmed.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  return `${wsOrigin}${DESKTOP_TUNNEL_WS_PATH}`;
}

function humanVerificationRefusal(reason: HumanVerificationRefusal): HttpError {
  return new HttpError(429, 'RATE_LIMITED', `sms send refused: ${humanVerificationMarker(reason)}`);
}

async function bindSmsCaptcha(app: AppContext, reqCtx: RequestCtx, body: unknown): Promise<void> {
  const phone = requireStringField(body, 'phone');
  if (!PHONE_RE.test(phone)) {
    throw new HttpError(400, 'INVALID_PHONE', 'expected a mainland China number like +861xxxxxxxxxx');
  }
  const existing = app.db.prepare('SELECT id, status FROM users WHERE phone_e164 = ?').get(phone) as
    | { id: string; status: string }
    | undefined;
  if (existing?.status === 'disabled') {
    throw new HttpError(403, 'USER_DISABLED', 'this account is disabled');
  }
  if (!app.config.desktopBindSms.enabled) {
    reqCtx.log('warn', 'desktop bind sms disabled by operator switch', { purpose: DESKTOP_BIND_PURPOSE });
    throw new HttpError(429, 'RATE_LIMITED', 'sms send refused: SMS_DESKTOP_BIND_DISABLED');
  }
  const result = createDesktopBindChallenge(app.db, app.config.masterKey, {
    phone,
    ip: reqCtx.ip,
    now: Date.now(),
  });
  if (!result.ok) {
    reqCtx.log('warn', 'desktop bind captcha rate limited', {
      purpose: DESKTOP_BIND_PURPOSE,
      phone: maskPhone(phone),
    });
    throw new HttpError(
      429,
      'RATE_LIMITED',
      `human verification refused: ${humanVerificationMarker(result.reason)}`,
    );
  }
  reqCtx.res.setHeader('Cache-Control', 'no-store');
  writeJson(reqCtx.res, 200, result.challenge);
}

async function bindSmsSend(app: AppContext, reqCtx: RequestCtx, body: unknown): Promise<void> {
  const phone = requireStringField(body, 'phone');
  if (!PHONE_RE.test(phone)) {
    throw new HttpError(400, 'INVALID_PHONE', 'expected a mainland China number like +861xxxxxxxxxx');
  }
  const existing = app.db.prepare('SELECT id, status FROM users WHERE phone_e164 = ?').get(phone) as
    | { id: string; status: string }
    | undefined;
  if (existing?.status === 'disabled') {
    throw new HttpError(403, 'USER_DISABLED', 'this account is disabled');
  }
  if (!app.config.desktopBindSms.enabled) {
    reqCtx.log('warn', 'desktop bind sms disabled by operator switch', { purpose: DESKTOP_BIND_PURPOSE });
    throw new HttpError(429, 'RATE_LIMITED', 'sms send refused: SMS_DESKTOP_BIND_DISABLED');
  }
  const now = Date.now();
  const budget = checkSmsPurposeBudget(app.db, {
    purpose: DESKTOP_BIND_PURPOSE,
    hourlyCap: app.config.desktopBindSms.hourlyCap,
    dailyCap: app.config.desktopBindSms.dailyCap,
    now,
  });
  if (!budget.allowed) {
    reqCtx.log('warn', 'sms global budget exhausted', { purpose: DESKTOP_BIND_PURPOSE });
    await maybeAlertSmsBudgetExhausted(app, DESKTOP_BIND_PURPOSE, now);
    throw new HttpError(429, 'RATE_LIMITED', 'sms send refused: SMS_GLOBAL_BUDGET');
  }

  const captchaId = optionalStringField(body, 'captchaId');
  const captchaAnswer = optionalStringField(body, 'captchaAnswer');
  if (!captchaId || !captchaAnswer || captchaId.trim().length === 0 || captchaAnswer.trim().length === 0) {
    reqCtx.log('info', 'desktop bind sms refused without human verification', {
      purpose: DESKTOP_BIND_PURPOSE,
      phone: maskPhone(phone),
    });
    throw humanVerificationRefusal('REQUIRED');
  }
  const verification = verifyAndConsumeDesktopBindChallenge(app.db, app.config.masterKey, {
    challengeId: captchaId,
    answer: captchaAnswer,
    phone,
    ip: reqCtx.ip,
    now,
  });
  if (!verification.ok) {
    reqCtx.log('info', 'desktop bind sms refused by human verification', {
      purpose: DESKTOP_BIND_PURPOSE,
      phone: maskPhone(phone),
      reason: verification.reason,
    });
    throw humanVerificationRefusal(verification.reason);
  }

  await issueSmsCode(app, reqCtx, phone, DESKTOP_BIND_PURPOSE);
  writeJson(reqCtx.res, 200, { resendAfterSec: 60 });
}

async function bindSmsVerify(app: AppContext, reqCtx: RequestCtx, body: unknown): Promise<void> {
  const phone = requireStringField(body, 'phone');
  const code = requireStringField(body, 'code');
  const rawDeviceName = requireStringField(body, 'deviceName');
  const rawPlatform = requireStringField(body, 'platform');
  const appVersion = optionalStringField(body, 'appVersion');
  const contractVersion = optionalStringField(body, 'contractVersion');

  if (!PHONE_RE.test(phone)) {
    throw new HttpError(400, 'INVALID_PHONE', 'expected a mainland China number like +861xxxxxxxxxx');
  }
  const deviceName = rawDeviceName.trim();
  if (deviceName.length === 0 || deviceName.length > MAX_DEVICE_NAME_LEN) {
    throw new HttpError(400, 'INVALID_ARGS', `deviceName must be 1-${MAX_DEVICE_NAME_LEN} characters`);
  }
  if (!VALID_PLATFORMS.has(rawPlatform as DesktopPlatform)) {
    throw new HttpError(400, 'INVALID_ARGS', 'platform must be darwin, win32, or linux');
  }
  if (appVersion !== null && appVersion.length > MAX_VERSION_LEN) {
    throw new HttpError(400, 'INVALID_ARGS', 'appVersion is too long');
  }
  if (contractVersion !== null && contractVersion.length > MAX_VERSION_LEN) {
    throw new HttpError(400, 'INVALID_ARGS', 'contractVersion is too long');
  }

  validateSmsCode(app, phone, DESKTOP_BIND_PURPOSE, code);

  const now = Date.now();
  const nodeId = newDesktopNodeId();
  const deviceToken = newDeviceToken();
  const gatewaySecret = newGatewaySecret();

  const result = app.db.transaction(() => {
    let user = app.db.prepare('SELECT * FROM users WHERE phone_e164 = ?').get(phone) as
      | UserRow
      | undefined;
    if (user) {
      if (user.status !== 'active') {
        throw new HttpError(403, 'USER_DISABLED', 'this account is disabled');
      }
    } else {
      const userId = newUserId();
      app.db
        .prepare(
          `INSERT INTO users (id, phone_e164, display_name, locale, status, invite_code, created_at)
           VALUES (?, ?, 'IDBots User', 'zh', 'active', NULL, ?)`,
        )
        .run(userId, phone, now);
      user = app.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as UserRow;
    }

    app.db
      .prepare(
        `INSERT INTO desktop_nodes (
           id, user_id, device_name, platform, device_token_hash,
           gateway_secret_enc, status, app_version, contract_version,
           created_at, last_seen_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
      )
      .run(
        nodeId,
        user.id,
        deviceName,
        rawPlatform,
        sha256Hex(deviceToken),
        encryptSecret(app.config.masterKey, gatewaySecret),
        appVersion,
        contractVersion,
        now,
        now,
      );

    consumeSmsCode(app, phone, DESKTOP_BIND_PURPOSE, code);
    return user;
  })();

  reqCtx.log('info', 'desktop node bound', {
    userId: result.id,
    nodeId,
    platform: rawPlatform,
    phone: maskPhone(phone),
  });

  writeJson(reqCtx.res, 200, {
    nodeId,
    deviceToken,
    gatewaySecret,
    user: publicUser(result),
  });
}

async function issueTunnelTicket(app: AppContext, reqCtx: RequestCtx, body: unknown): Promise<void> {
  const token = bearerTokenFrom(reqCtx);
  const node = findDesktopNodeByToken(app, token);
  if (!node) {
    throw new HttpError(401, 'UNAUTHORIZED', 'invalid device token');
  }
  if (node.status !== 'active') {
    throw new HttpError(403, 'NODE_REVOKED', 'this desktop node has been revoked');
  }
  const user = app.db.prepare('SELECT id, status FROM users WHERE id = ?').get(node.user_id) as
    | { id: string; status: string }
    | undefined;
  if (!user || user.status !== 'active') {
    throw new HttpError(403, 'USER_DISABLED', 'this account is disabled');
  }
  if (!app.desktopRelay) {
    throw new HttpError(503, 'RELAY_UNAVAILABLE', 'desktop relay hub is not enabled');
  }

  const appVersion = optionalStringField(body, 'appVersion');
  const contractVersion = optionalStringField(body, 'contractVersion');
  const rawDeviceName = optionalStringField(body, 'deviceName');

  const trimmedDeviceName = rawDeviceName?.trim() || null;
  if (trimmedDeviceName && trimmedDeviceName.length > MAX_DEVICE_NAME_LEN) {
    throw new HttpError(400, 'INVALID_ARGS', `deviceName must be <= ${MAX_DEVICE_NAME_LEN} characters`);
  }

  if (appVersion !== null || contractVersion !== null || trimmedDeviceName !== null) {
    app.db
      .prepare(
        `UPDATE desktop_nodes
         SET app_version = COALESCE(?, app_version),
             contract_version = COALESCE(?, contract_version),
             device_name = COALESCE(?, device_name)
         WHERE id = ?`,
      )
      .run(appVersion, contractVersion, trimmedDeviceName, node.id);
  }

  const { ticket, expiresAt } = app.desktopRelay.issueTicket(node.id, node.user_id);
  writeJson(reqCtx.res, 200, {
    relayUrl: relayWsUrlForOrigin(app.config.publicOrigin),
    ticket,
    expiresAt,
  });
}

async function unbindDesktop(app: AppContext, reqCtx: RequestCtx): Promise<void> {
  const token = bearerTokenFrom(reqCtx);
  const node = findDesktopNodeByToken(app, token);
  if (!node) {
    throw new HttpError(401, 'UNAUTHORIZED', 'invalid device token');
  }
  const now = Date.now();
  if (node.status === 'active') {
    app.db
      .prepare("UPDATE desktop_nodes SET status = 'revoked', revoked_at = ? WHERE id = ?")
      .run(now, node.id);
  }
  app.desktopRelay?.disconnectNode(node.id, 'desktop unbound');
  reqCtx.log('info', 'desktop node unbound', { userId: node.user_id, nodeId: node.id });
  reqCtx.res.writeHead(204);
  reqCtx.res.end();
}

export const desktopRoutes: Route[] = [
  { method: 'POST', path: '/api/v1/desktop/bind/sms/captcha', skipOriginCheck: true, handler: bindSmsCaptcha },
  { method: 'POST', path: '/api/v1/desktop/bind/sms/send', skipOriginCheck: true, handler: bindSmsSend },
  { method: 'POST', path: '/api/v1/desktop/bind/sms/verify', skipOriginCheck: true, handler: bindSmsVerify },
  { method: 'POST', path: '/api/v1/desktop/tunnel-ticket', skipOriginCheck: true, handler: issueTunnelTicket },
  { method: 'POST', path: '/api/v1/desktop/unbind', skipOriginCheck: true, handler: unbindDesktop },
];
