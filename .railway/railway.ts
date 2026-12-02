import { defineRailway, postgres, preserve, project, service } from 'railway/iac';

export default defineRailway(() => {
  const database = postgres('Tazkir Postgres');

  // The GitHub source is intentionally left for the initial project setup,
  // because this repository does not yet have a configured GitHub remote.
  const api = service('Tazkir API', {
    build: 'npm ci --include=dev && npm run build',
    preDeploy: 'node dist/migrate.js',
    start: 'node dist/index.js',
    healthcheck: '/healthz',
    healthcheckTimeout: 120,
    replicas: 1,
    env: {
      DATABASE_URL: database.env.DATABASE_URL,
      DATABASE_SSL: 'true',
      NODE_ENV: 'production',
      APNS_TEAM_ID: 'DG7W699B46',
      APNS_TOPIC: 'com.danielbauman.tazkir.push-type.liveactivity',
      APNS_KEY_ID: preserve(),
      APNS_PRIVATE_KEY_BASE64: preserve(),
      SCHEDULER_INTERVAL_MS: '15000',
      GRACE_PERIOD_MINUTES: '60',
      DEVICE_REGISTRATION_LIMIT: '10',
    },
  });

  return project('Tazkir', { resources: [database, api] });
});
