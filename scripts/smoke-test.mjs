#!/usr/bin/env node

const baseURL = new URL(process.argv[2] ?? 'https://tazkir-api-production.up.railway.app');
if (baseURL.protocol !== 'https:') {
  throw new Error(`Expected an HTTPS server URL, got ${baseURL.protocol}`);
}

async function request(path, options = {}) {
  const response = await fetch(new URL(path, baseURL), {
    ...options,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: response.status, body };
}

function expect(name, result, status, predicate = () => true) {
  if (result.status !== status || !predicate(result.body)) {
    throw new Error(`${name} failed: expected HTTP ${status}, got HTTP ${result.status}: ${JSON.stringify(result.body)}`);
  }
  console.log(`PASS ${name} (HTTP ${status})`);
}

const health = await request('/healthz');
expect('HTTPS health and database check', health, 200, (body) => body?.status === 'ok');

const invalidRegistration = await request('/v1/devices', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({}),
});
expect('registration request validation', invalidRegistration, 400, (body) => typeof body?.error === 'string');

const invalidCredentials = await request('/v1/devices/00000000-0000-4000-8000-000000000001/push-to-start-token', {
  method: 'PUT',
  headers: {
    authorization: 'Bearer smoke-test-invalid-credential',
    'content-type': 'application/json',
  },
  body: JSON.stringify({ token: '00'.repeat(32) }),
});
expect('authenticated endpoint rejects unknown credentials', invalidCredentials, 401, (body) => typeof body?.error === 'string');

console.log(`Smoke test passed for ${baseURL.origin}. No device or reminder records were created.`);
