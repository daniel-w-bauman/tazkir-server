import { readFile } from 'node:fs/promises';
import { createSign } from 'node:crypto';
import http2 from 'node:http2';
import type { ClientHttp2Session } from 'node:http2';
import { config } from './config.js';

export type ApnsEnvironment = 'sandbox' | 'production';
export type ApnsResult = { ok: true; apnsId: string | null } | { ok: false; status: number; reason: string; retryable: boolean };

let privateKeyPromise: Promise<string> | undefined;
let cachedJwt: { value: string; createdAt: number } | undefined;
const sessions = new Map<string, ClientHttp2Session>();

async function privateKey(): Promise<string> {
  if (config.apnsPrivateKey) return config.apnsPrivateKey;
  if (!config.APNS_PRIVATE_KEY_PATH) throw new Error('APNs private key is not configured');
  privateKeyPromise ??= readFile(config.APNS_PRIVATE_KEY_PATH, 'utf8');
  return privateKeyPromise;
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

async function providerToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedJwt && now - cachedJwt.createdAt < 45 * 60) return cachedJwt.value;
  if (!config.APNS_KEY_ID) throw new Error('APNS_KEY_ID is not configured');
  const header = base64url(JSON.stringify({ alg: 'ES256', kid: config.APNS_KEY_ID }));
  const claims = base64url(JSON.stringify({ iss: config.APNS_TEAM_ID, iat: now }));
  const unsigned = `${header}.${claims}`;
  const signer = createSign('SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign({ key: await privateKey(), dsaEncoding: 'ieee-p1363' });
  const value = `${unsigned}.${base64url(signature)}`;
  cachedJwt = { value, createdAt: now };
  return value;
}

function sessionFor(host: string): ClientHttp2Session {
  const current = sessions.get(host);
  if (current && !current.closed && !current.destroyed) return current;
  const session = http2.connect(host);
  session.setTimeout(5 * 60_000, () => {
    session.destroy(new Error('APNs connection timed out'));
    sessions.delete(host);
  });
  session.on('error', () => sessions.delete(host));
  session.on('close', () => sessions.delete(host));
  sessions.set(host, session);
  return session;
}

type PushKind = { pushType: 'liveactivity' | 'alert'; topic: string };
const LIVE_ACTIVITY: PushKind = { pushType: 'liveactivity', topic: config.APNS_TOPIC };
const ALERT: PushKind = { pushType: 'alert', topic: config.APNS_BUNDLE_ID };

async function sendOnce(kind: PushKind, host: string, token: string, payload: unknown, expiration: number): Promise<ApnsResult> {
  const client = sessionFor(host);
  const jwt = await providerToken();
  const body = JSON.stringify(payload);
  return new Promise<ApnsResult>((resolve, reject) => {
    const request = client.request({
      ':method': 'POST',
      ':path': `/3/device/${token}`,
      authorization: `bearer ${jwt}`,
      'apns-push-type': kind.pushType,
      'apns-topic': kind.topic,
      'apns-priority': '10',
      'apns-expiration': String(expiration),
      'content-type': 'application/json',
    });
    const chunks: Buffer[] = [];
    let status = 0;
    let apnsId: string | null = null;
    request.setTimeout(15_000, () => request.close(http2.constants.NGHTTP2_CANCEL));
    request.on('response', (headers) => {
      status = Number(headers[':status'] ?? 0);
      apnsId = typeof headers['apns-id'] === 'string' ? headers['apns-id'] : null;
    });
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('error', reject);
    request.on('end', () => {
      if (status === 200) return resolve({ ok: true, apnsId });
      let reason = Buffer.concat(chunks).toString('utf8');
      try { reason = (JSON.parse(reason) as { reason?: string }).reason ?? reason; } catch { /* keep body */ }
      const retryable = status === 429 || status >= 500 || status === 403 || status === 0;
      resolve({ ok: false, status, reason: reason.slice(0, 128), retryable });
    });
    request.end(body);
  });
}

async function send(
  kind: PushKind,
  environment: ApnsEnvironment,
  token: string,
  payload: unknown,
  expiration: number,
): Promise<ApnsResult> {
  const host = environment === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  try {
    let result = await sendOnce(kind, host, token, payload, expiration);
    if (!result.ok && result.status === 403) {
      cachedJwt = undefined;
      result = await sendOnce(kind, host, token, payload, expiration);
    }
    return result;
  } catch (error) {
    return { ok: false, status: 0, reason: error instanceof Error ? error.message : 'APNs request failed', retryable: true };
  }
}

/** Push-to-start, update and end pushes for Live Activities. */
export async function sendLiveActivityPush(
  environment: ApnsEnvironment,
  token: string,
  payload: unknown,
  expiration: number,
): Promise<ApnsResult> {
  return send(LIVE_ACTIVITY, environment, token, payload, expiration);
}

/** Regular notification (banner/sound, optionally content-available) to the
 * app's device token. Same .p8 key; topic is the plain bundle ID. */
export async function sendAlertPush(
  environment: ApnsEnvironment,
  token: string,
  payload: unknown,
  expiration: number,
): Promise<ApnsResult> {
  return send(ALERT, environment, token, payload, expiration);
}

/** The device token is gone for good (app deleted, token rotated). */
export function isDeadToken(result: ApnsResult): boolean {
  return !result.ok && (result.status === 410 || result.reason === 'BadDeviceToken' || result.reason === 'Unregistered');
}

export function resetApnsTokenForTests(): void {
  cachedJwt = undefined;
  privateKeyPromise = undefined;
  for (const session of sessions.values()) session.close();
  sessions.clear();
}
