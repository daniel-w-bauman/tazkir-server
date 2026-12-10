import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pool } from './db.js';
import { hashSecret } from './security.js';
import { validateTimeZone } from './scheduling.js';

export class HttpError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

export const uuid = z.string().uuid();

export type AuthenticatedRequest = FastifyRequest & { deviceId?: string };

export function validateTimezone(timeZone: string): void {
  if (!validateTimeZone(timeZone)) throw new HttpError(400, 'timeZone must be a valid IANA time zone');
}

export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, result.error.issues.map((item) => item.message).join('; '));
  return result.data;
}

export async function authenticate(request: AuthenticatedRequest): Promise<void> {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '');
  if (!match) throw new HttpError(401, 'Bearer device secret required');
  const result = await pool.query<{ id: string }>(
    'SELECT id FROM devices WHERE secret_hash=$1 AND disabled_at IS NULL', [hashSecret(match[1])],
  );
  if (!result.rows[0]) throw new HttpError(401, 'Invalid device credentials');
  request.deviceId = result.rows[0].id;
}

export async function requireDevice(request: AuthenticatedRequest): Promise<string> {
  if (!request.deviceId) await authenticate(request);
  return request.deviceId!;
}
