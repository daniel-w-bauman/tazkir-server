import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().url().optional(),
  DATABASE_SSL: z.enum(['true', 'false']).optional(),
  APNS_TEAM_ID: z.string().default('DG7W699B46'),
  APNS_KEY_ID: z.string().optional(),
  APNS_PRIVATE_KEY_PATH: z.string().optional(),
  APNS_PRIVATE_KEY_BASE64: z.string().optional(),
  APNS_TOPIC: z.string().default('com.danielbauman.tazkir.push-type.liveactivity'),
  // Topic for regular (alert) pushes: the app's plain bundle ID.
  APNS_BUNDLE_ID: z.string().default('com.danielbauman.tazkir'),
  SCHEDULER_INTERVAL_MS: z.coerce.number().int().min(1000).default(15000),
  GRACE_PERIOD_MINUTES: z.coerce.number().int().min(1).max(480).default(60),
  // How long after the due time the Live Activity's progress bar keeps
  // filling (capped at the grace period, when the activity ends).
  PROGRESS_WINDOW_MINUTES: z.coerce.number().int().min(1).max(480).default(20),
  DEVICE_REGISTRATION_LIMIT: z.coerce.number().int().min(1).default(10),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  throw new Error(`Invalid environment configuration: ${parsed.error.message}`);
}

export const config = {
  ...parsed.data,
  databaseSsl: parsed.data.DATABASE_SSL ?? (parsed.data.NODE_ENV === 'production' ? 'true' : 'false'),
  databaseUrl: parsed.data.DATABASE_URL ?? (parsed.data.NODE_ENV === 'test'
    ? 'postgres://postgres:postgres@127.0.0.1:5432/tazkir_test'
    : undefined),
  apnsPrivateKey: parsed.data.APNS_PRIVATE_KEY_BASE64
    ? Buffer.from(parsed.data.APNS_PRIVATE_KEY_BASE64, 'base64').toString('utf8')
    : undefined,
};

if (config.NODE_ENV === 'production') {
  if (!config.databaseUrl) throw new Error('DATABASE_URL is required in production');
  if (!config.APNS_KEY_ID || (!config.APNS_PRIVATE_KEY_PATH && !config.apnsPrivateKey)) {
    throw new Error('APNS_KEY_ID and APNS_PRIVATE_KEY_PATH or APNS_PRIVATE_KEY_BASE64 are required in production');
  }
}
