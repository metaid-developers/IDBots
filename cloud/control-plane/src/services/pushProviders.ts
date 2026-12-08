import { createSign, randomUUID, sign as cryptoSign } from 'node:crypto';
import http2 from 'node:http2';
import type { ControlPlaneConfig } from '../config.js';

export interface AgentPushEvent {
  eventId: string;
  type: string;
  category: 'work' | 'action' | 'report' | 'system';
  title: string;
  body: string;
  priority: 'normal' | 'high';
  /**
   * CR-WSA-007: the notification is about a cross-user conversation (Bot
   * private chat, group task). It is not delivered to iOS devices.
   */
  crossUser?: boolean;
}

export class PushProviderError extends Error {
  constructor(readonly errorClass: string, readonly retryable: boolean, readonly invalidToken = false) {
    super(errorClass);
  }
}

export interface PushProvider {
  send(input: { token: string; event: AgentPushEvent }): Promise<{ messageId: string }>;
}

export class FakePushProvider implements PushProvider {
  readonly messages: Array<{ token: string; event: AgentPushEvent }> = [];
  failure: PushProviderError | null = null;

  async send(input: { token: string; event: AgentPushEvent }): Promise<{ messageId: string }> {
    if (this.failure) throw this.failure;
    this.messages.push(input);
    return { messageId: `fake:${randomUUID()}` };
  }
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

async function responseBody(response: Response): Promise<Record<string, unknown>> {
  try {
    return await response.json() as Record<string, unknown>;
  } catch {
    return {};
  }
}

export class FcmPushProvider implements PushProvider {
  private accessToken: { token: string; expiresAt: number } | null = null;

  constructor(
    private config: NonNullable<ControlPlaneConfig['push']['fcm']>,
    private fetchImpl: typeof fetch = fetch,
    private now: () => number = Date.now,
  ) {}

  private async token(): Promise<string> {
    if (this.accessToken && this.accessToken.expiresAt > this.now() + 60_000) return this.accessToken.token;
    const issuedAt = Math.floor(this.now() / 1000);
    const assertion = [
      base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' })),
      base64url(JSON.stringify({
        iss: this.config.clientEmail,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: 'https://oauth2.googleapis.com/token',
        iat: issuedAt,
        exp: issuedAt + 3600,
      })),
    ].join('.');
    const signer = createSign('RSA-SHA256');
    signer.update(assertion);
    const jwt = `${assertion}.${signer.sign(this.config.privateKey, 'base64url')}`;
    let response: Response;
    try {
      response = await this.fetchImpl('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new PushProviderError('FCM_AUTH_UNAVAILABLE', true);
    }
    const body = await responseBody(response);
    if (!response.ok || typeof body.access_token !== 'string') throw new PushProviderError('FCM_AUTH_REJECTED', response.status >= 500);
    this.accessToken = {
      token: body.access_token,
      expiresAt: this.now() + Math.max(60, Number(body.expires_in) || 3600) * 1000,
    };
    return this.accessToken.token;
  }

  async send(input: { token: string; event: AgentPushEvent }): Promise<{ messageId: string }> {
    const accessToken = await this.token();
    let response: Response;
    try {
      response = await this.fetchImpl(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.config.projectId)}/messages:send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          message: {
            token: input.token,
            notification: { title: input.event.title, body: input.event.body },
            data: { eventId: input.event.eventId, category: input.event.category, type: input.event.type },
            android: {
              priority: input.event.priority === 'high' ? 'HIGH' : 'NORMAL',
              notification: {
                channel_id: input.event.category,
                tag: input.event.eventId,
                notification_priority: input.event.priority === 'high' ? 'PRIORITY_HIGH' : 'PRIORITY_DEFAULT',
              },
            },
          },
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new PushProviderError('FCM_UNAVAILABLE', true);
    }
    const body = await responseBody(response);
    if (response.ok && typeof body.name === 'string') return { messageId: body.name };
    const details = body.error as { status?: unknown; details?: Array<{ errorCode?: unknown }> } | undefined;
    const errorCode = details?.details?.find((entry) => typeof entry.errorCode === 'string')?.errorCode;
    const status = String(errorCode ?? details?.status ?? 'FCM_REJECTED');
    const invalidToken = status === 'UNREGISTERED';
    throw new PushProviderError(`FCM_${status}`.slice(0, 100), !invalidToken && (response.status === 429 || response.status >= 500), invalidToken);
  }
}

export interface ApnsTransportResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  json: Record<string, unknown>;
}

export interface ApnsTransport {
  send(input: {
    host: string;
    path: string;
    headers: Record<string, string>;
    body: string;
    timeoutMs: number;
  }): Promise<ApnsTransportResponse>;
  close?(): void;
}

class Http2ApnsTransport implements ApnsTransport {
  private sessions = new Map<string, http2.ClientHttp2Session>();

  private session(host: string): http2.ClientHttp2Session {
    const existing = this.sessions.get(host);
    if (existing && !existing.destroyed && !existing.closed) return existing;
    const session = http2.connect(`https://${host}`);
    session.on('error', () => this.sessions.delete(host));
    session.on('goaway', () => this.sessions.delete(host));
    session.on('close', () => this.sessions.delete(host));
    this.sessions.set(host, session);
    return session;
  }

  async send(input: { host: string; path: string; headers: Record<string, string>; body: string; timeoutMs: number }): Promise<ApnsTransportResponse> {
    const session = this.session(input.host);
    return await new Promise<ApnsTransportResponse>((resolve, reject) => {
      const stream = session.request({
        ':method': 'POST',
        ':path': input.path,
        ...input.headers,
      });
      const timer = setTimeout(() => {
        stream.close(http2.constants.NGHTTP2_CANCEL);
        reject(new Error('APNS_TIMEOUT'));
      }, input.timeoutMs);
      const chunks: Buffer[] = [];
      let status = 0;
      let headers: Record<string, string | string[] | undefined> = {};
      stream.on('response', (responseHeaders) => {
        headers = responseHeaders as Record<string, string | string[] | undefined>;
        status = Number(responseHeaders[':status'] ?? 0);
      });
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      stream.on('end', () => {
        clearTimeout(timer);
        const raw = Buffer.concat(chunks).toString('utf8');
        let json: Record<string, unknown> = {};
        try {
          json = raw ? JSON.parse(raw) as Record<string, unknown> : {};
        } catch {
          json = {};
        }
        resolve({ status, headers, json });
      });
      stream.end(input.body);
    });
  }

  close(): void {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
  }
}

function es256Jwt(config: NonNullable<ControlPlaneConfig['push']['apns']>, nowSeconds: number): string {
  const unsigned = [
    base64url(JSON.stringify({ alg: 'ES256', kid: config.keyId })),
    base64url(JSON.stringify({ iss: config.teamId, iat: nowSeconds })),
  ].join('.');
  const signature = cryptoSign('sha256', Buffer.from(unsigned), {
    key: config.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return `${unsigned}.${signature.toString('base64url')}`;
}

export class ApnsPushProvider implements PushProvider {
  private cachedJwt: { token: string; issuedAtSeconds: number } | null = null;
  private transport: ApnsTransport;

  constructor(
    private config: NonNullable<ControlPlaneConfig['push']['apns']>,
    transport?: ApnsTransport,
    private now: () => number = Date.now,
  ) {
    this.transport = transport ?? new Http2ApnsTransport();
  }

  private token(): string {
    const nowSeconds = Math.floor(this.now() / 1000);
    if (this.cachedJwt && nowSeconds - this.cachedJwt.issuedAtSeconds < 50 * 60) return this.cachedJwt.token;
    const token = es256Jwt(this.config, nowSeconds);
    this.cachedJwt = { token, issuedAtSeconds: nowSeconds };
    return token;
  }

  async send(input: { token: string; event: AgentPushEvent }): Promise<{ messageId: string }> {
    const host = this.config.production ? 'api.push.apple.com' : 'api.sandbox.push.apple.com';
    let response: ApnsTransportResponse;
    const authorization = this.token();
    try {
      response = await this.transport.send({
        host,
        path: `/3/device/${encodeURIComponent(input.token)}`,
        timeoutMs: 10_000,
        headers: {
          authorization: `bearer ${authorization}`,
          'apns-topic': this.config.bundleId,
          'apns-push-type': 'alert',
          'apns-priority': input.event.priority === 'high' ? '10' : '5',
          'apns-collapse-id': Buffer.from(input.event.eventId, 'utf8').subarray(0, 64).toString('utf8'),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          aps: {
            alert: { title: input.event.title, body: input.event.body },
            sound: 'default',
            'thread-id': input.event.category,
          },
          eventId: input.event.eventId,
          category: input.event.category,
        }),
      });
    } catch {
      throw new PushProviderError('APNS_UNAVAILABLE', true);
    }
    if (response.status === 200) {
      const apnsId = response.headers['apns-id'];
      return { messageId: typeof apnsId === 'string' ? apnsId : `apns:${randomUUID()}` };
    }
    const reason = typeof response.json.reason === 'string' ? response.json.reason : 'APNS_REJECTED';
    if (response.status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered' || reason === 'DeviceTokenNotForTopic') {
      throw new PushProviderError(`APNS_${reason}`.slice(0, 100), false, true);
    }
    if (response.status === 403 && (reason === 'ExpiredProviderToken' || reason === 'InvalidProviderToken')) {
      this.cachedJwt = null;
      throw new PushProviderError(`APNS_${reason}`, true);
    }
    throw new PushProviderError(
      `APNS_${reason}`.slice(0, 100),
      response.status === 429 || response.status === 500 || response.status === 503,
    );
  }
}

export class JpushPushProvider implements PushProvider {
  constructor(
    private config: NonNullable<ControlPlaneConfig['push']['jpush']>,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async send(input: { token: string; event: AgentPushEvent }): Promise<{ messageId: string }> {
    let response: Response;
    try {
      response = await this.fetchImpl('https://api.jpush.cn/v3/push', {
        method: 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`${this.config.appKey}:${this.config.masterSecret}`).toString('base64')}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          platform: 'android',
          audience: { registration_id: [input.token] },
          notification: {
            android: {
              title: input.event.title,
              alert: input.event.body,
              priority: input.event.priority === 'high' ? 1 : 0,
              extras: { eventId: input.event.eventId, category: input.event.category },
            },
          },
          options: {
            time_to_live: 86400,
            third_party_channel: Object.fromEntries(
              ['xiaomi', 'huawei', 'honor', 'oppo', 'vivo'].map((channel) => [channel, { distribution: 'first_ospush' }]),
            ),
          },
        }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new PushProviderError('JPUSH_UNAVAILABLE', true);
    }
    const body = await responseBody(response);
    if (response.ok && typeof body.msg_id === 'string') return { messageId: body.msg_id };
    const nestedError = body.error as { code?: unknown; message?: unknown } | undefined;
    const code = typeof nestedError?.code === 'number'
      ? nestedError.code
      : typeof body.code === 'number'
        ? body.code
        : null;
    const name = `JPUSH_${code ?? `HTTP_${response.status}`}`;
    if (code === 1011) throw new PushProviderError(name, false, true);
    if (response.status === 401 || code === 1004) throw new PushProviderError(name, false);
    throw new PushProviderError(name, response.status === 429 || response.status >= 500 || code === 1030);
  }
}

export function createPushProviders(config: ControlPlaneConfig['push']): Record<string, PushProvider> {
  const providers: Record<string, PushProvider> = {};
  for (const provider of config.providers) {
    if (provider === 'fake') providers[provider] = new FakePushProvider();
    if (provider === 'fcm' && config.fcm) providers[provider] = new FcmPushProvider(config.fcm);
    if (provider === 'apns' && config.apns) providers[provider] = new ApnsPushProvider(config.apns);
    if (provider === 'jpush' && config.jpush) providers[provider] = new JpushPushProvider(config.jpush);
  }
  return providers;
}

export function createPushProvider(config: ControlPlaneConfig['push']): PushProvider | null {
  return createPushProviders(config)[config.provider] ?? null;
}
