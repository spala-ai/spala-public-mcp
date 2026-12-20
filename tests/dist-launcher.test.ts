import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { PublicOAuthFacade } from '../src/publicOAuth.js';

async function availablePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('Port probe did not bind');
  await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  return address.port;
}

async function startLauncher(env: Record<string, string>) {
  const port = await availablePort();
  const child = spawn(process.execPath, ['app.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), PUBLIC_BASE_URL: `http://127.0.0.1:${port}`, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  await Promise.race([
    new Promise<void>((resolve, reject) => {
      const poll = setInterval(() => {
        if (output.includes('mcp-spala-ai listening')) {
          clearInterval(poll);
          resolve();
        }
      }, 20);
      child.once('exit', code => {
        clearInterval(poll);
        reject(new Error(`dist launcher exited with ${code}: ${output}`));
      });
    }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`dist launcher timed out: ${output}`)), 5_000)),
  ]);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 2_000))]);
      }
    },
  };
}

function rateLimitEnv(replayStatePath: string, overrides: Record<string, string>) {
  return {
    PUBLIC_OAUTH_ENCRYPTION_SECRET: 'rate-limit-public-oauth-encryption-secret-32-bytes',
    PUBLIC_OAUTH_REPLAY_STATE_PATH: replayStatePath,
    PUBLIC_MCP_PLATFORM_SERVICE_SECRET: 'rate-limit-platform-service-secret-value-32-bytes',
    SPALA_API_BASE_URL: 'https://api.spala.ai',
    TELEMETRY_DISABLED: '1',
    ...overrides,
  };
}

// Mint access tokens the way /oauth/token does, with the server's secret.
function accessTokenMinter(env: Record<string, string>) {
  const facade = new PublicOAuthFacade(loadConfig({ ...env, PUBLIC_BASE_URL: 'http://localhost:4100' }));
  return (suffix: string) => {
    const { clientId } = facade.register({ redirect_uris: ['http://127.0.0.1:3939/callback'] });
    return `Bearer ${facade.wrapTokenSet({
      accessToken: `opaque-platform-access-${suffix}`,
      refreshToken: `opaque-platform-refresh-${suffix}`,
      expiresIn: 900,
    }, clientId).accessToken}`;
  };
}

function pinger(baseUrl: string) {
  return (authorization?: string) => fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }),
  });
}

test('an anonymous flood cannot lock out signed-in users, and extra OAuth clients cannot multiply one address budget', async () => {
  const replayStatePath = mkdtempSync(join(tmpdir(), 'mcp-spala-ai-rate-replay-'));
  const env = rateLimitEnv(replayStatePath, {
    MCP_RATE_LIMIT_MAX: '3',
    MCP_ANONYMOUS_GLOBAL_RATE_LIMIT_MAX: '2',
    MCP_AUTHENTICATED_GLOBAL_RATE_LIMIT_MAX: '100',
    MCP_SHARED_EGRESS_CIDRS: '',
  });
  const launcher = await startLauncher(env);
  try {
    const mint = accessTokenMinter(env);
    const ping = pinger(launcher.baseUrl);

    // Anonymous traffic hits its own global ceiling (2) before the per-IP limit (3).
    assert.equal((await ping()).status, 200);
    assert.equal((await ping()).status, 200);
    assert.equal((await ping()).status, 429);
    // An invalid bearer is anonymous too.
    assert.equal((await ping('Bearer v1a.not-a-real-token')).status, 429);

    // Signed-in users are unaffected by the anonymous flood.
    const clientA = mint('a');
    const first = await ping(clientA);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('ratelimit-limit'), '3');
    assert.equal(first.headers.get('ratelimit-remaining'), '2');

    // Fresh client registrations from the same address share its per-IP budget (3).
    assert.equal((await ping(mint('b'))).status, 200);
    assert.equal((await ping(mint('c'))).status, 200);
    const multiplied = await ping(mint('d'));
    assert.equal(multiplied.status, 429);
    assert.ok(multiplied.headers.get('retry-after'));
    assert.equal(((await multiplied.json()) as { error: { data: { error: string } } }).error.data.error, 'rate_limit_exceeded');
    assert.equal((await ping(clientA)).status, 429);
  } finally {
    await launcher.stop();
    rmSync(replayStatePath, { recursive: true, force: true });
  }
});

test('shared connector egress gets a higher per-IP budget for signed-in clients, bounded per client and by the authenticated ceiling', async () => {
  const replayStatePath = mkdtempSync(join(tmpdir(), 'mcp-spala-ai-egress-replay-'));
  const env = rateLimitEnv(replayStatePath, {
    MCP_RATE_LIMIT_MAX: '2',
    MCP_ANONYMOUS_GLOBAL_RATE_LIMIT_MAX: '100',
    MCP_AUTHENTICATED_GLOBAL_RATE_LIMIT_MAX: '5',
    MCP_SHARED_EGRESS_RATE_LIMIT_MAX: '50',
    MCP_SHARED_EGRESS_CIDRS: '127.0.0.0/8',
  });
  const launcher = await startLauncher(env);
  try {
    const mint = accessTokenMinter(env);
    const ping = pinger(launcher.baseUrl);
    const clientA = mint('a');
    assert.equal((await ping(clientA)).status, 200);
    assert.equal((await ping(clientA)).status, 200);
    assert.equal((await ping(clientA)).status, 429, 'each client keeps its own limit');
    // Other users behind the same egress address are not limited per IP (2)...
    assert.equal((await ping(mint('b'))).status, 200);
    assert.equal((await ping(mint('c'))).status, 200);
    assert.equal((await ping(mint('d'))).status, 200);
    // ...until the authenticated global ceiling (5) is reached.
    assert.equal((await ping(mint('e'))).status, 429);
    // Anonymous traffic from the same address keeps the normal per-IP limit.
    assert.equal((await ping()).status, 200);
    assert.equal((await ping()).status, 200);
    assert.equal((await ping()).status, 429);
  } finally {
    await launcher.stop();
    rmSync(replayStatePath, { recursive: true, force: true });
  }
});

test('OAuth failure telemetry records a reason and non-secret client context, and separates parameterless scanners', async () => {
  const replayStatePath = mkdtempSync(join(tmpdir(), 'mcp-spala-ai-telemetry-replay-'));
  const telemetryPath = mkdtempSync(join(tmpdir(), 'mcp-spala-ai-telemetry-'));
  const launcher = await startLauncher({
    PUBLIC_OAUTH_ENCRYPTION_SECRET: 'telemetry-public-oauth-encryption-secret-32-bytes',
    PUBLIC_OAUTH_REPLAY_STATE_PATH: replayStatePath,
    PUBLIC_MCP_PLATFORM_SERVICE_SECRET: 'telemetry-platform-service-secret-value-32-bytes',
    SPALA_API_BASE_URL: 'https://api.spala.ai',
    TELEMETRY_STATE_PATH: telemetryPath,
  });
  try {
    assert.equal((await fetch(`${launcher.baseUrl}/oauth/authorize`, { redirect: 'manual' })).status, 400);
    const rejected = await fetch(`${launcher.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Probe <script>client@example.com',
        redirect_uris: ['https://Unknown.Example:8443/oauth/callback?code=secret-code#frag'],
      }),
    });
    assert.equal(rejected.status, 400);
    const registered = await fetch(`${launcher.baseUrl}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }),
    });
    assert.equal(registered.status, 201);
    const registration = await registered.json() as Record<string, unknown>;
    assert.equal('client_id_expires_at' in registration, false);
    const refresh = await fetch(`${launcher.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: 'v1r.forged.forged.forged',
        client_id: String(registration.client_id),
      }),
    });
    assert.equal(refresh.status, 400);

    let events: Array<Record<string, unknown>> = [];
    for (let attempt = 0; attempt < 100 && events.length < 4; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 20));
      events = readdirSync(telemetryPath)
        .flatMap(name => readFileSync(join(telemetryPath, name), 'utf8').trim().split('\n'))
        .filter(Boolean)
        .map(line => JSON.parse(line) as Record<string, unknown>)
        .filter(event => String(event.event).startsWith('oauth_'));
    }
    const strip = ({ ts: _ts, ...rest }: Record<string, unknown>) => rest;
    assert.deepEqual(events.map(strip), [
      { event: 'oauth_authorize_redirect', ok: false, code: 'invalid_request', reason: 'missing_params' },
      {
        event: 'oauth_register',
        ok: false,
        code: 'invalid_request',
        reason: 'redirect_uri_not_allowed',
        redirectHost: 'https://unknown.example',
      },
      { event: 'oauth_register', ok: true, redirectHost: 'https://claude.ai', clientName: 'Claude' },
      {
        event: 'oauth_token',
        ok: false,
        grant: 'refresh_token',
        code: 'invalid_grant',
        reason: 'refresh_token_invalid',
        clientName: 'Claude',
      },
    ]);
    const raw = readdirSync(telemetryPath).map(name => readFileSync(join(telemetryPath, name), 'utf8')).join('');
    assert.doesNotMatch(raw, /secret-code|8443|callback|frag|@|v1r\./);
  } finally {
    await launcher.stop();
    rmSync(replayStatePath, { recursive: true, force: true });
    rmSync(telemetryPath, { recursive: true, force: true });
  }
});

test('production app.js launcher serves rebuilt dist and enforces MCP and shared OAuth rate limits', async () => {
  const port = await availablePort();
  const replayStatePath = mkdtempSync(join(tmpdir(), 'mcp-spala-ai-dist-replay-'));
  const child = spawn(process.execPath, ['app.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
      PUBLIC_OAUTH_ENCRYPTION_SECRET: 'dist-launcher-public-oauth-encryption-secret-32-bytes',
      PUBLIC_OAUTH_REPLAY_STATE_PATH: replayStatePath,
      PUBLIC_MCP_PLATFORM_SERVICE_SECRET: 'dist-launcher-platform-service-secret-value-32-bytes',
      SPALA_API_BASE_URL: 'https://api.spala.ai',
      SPALA_DASHBOARD_URL: 'https://dashboard.spala.ai',
      SPALA_PRICING_URL: 'https://spala.ai/pricing/',
      MCP_RATE_LIMIT_MAX: '2',
      PUBLIC_OAUTH_RATE_LIMIT_MAX: '2',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });

  try {
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        const poll = setInterval(() => {
          if (output.includes('mcp-spala-ai listening')) {
            clearInterval(poll);
            resolve();
          }
        }, 20);
        child.once('exit', code => {
          clearInterval(poll);
          reject(new Error(`dist launcher exited with ${code}: ${output}`));
        });
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`dist launcher timed out: ${output}`)), 5_000)),
    ]);

    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, service: 'mcp-spala-ai' });

    const request = () => fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }),
    });
    assert.equal((await request()).status, 200);
    assert.equal((await request()).status, 200);
    const limited = await request();
    assert.equal(limited.status, 429);
    const body = await limited.json() as { jsonrpc: string; error: { data: { error: string } } };
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.error.data.error, 'rate_limit_exceeded');
    assert.ok(limited.headers.get('retry-after'));

    const registration = () => fetch(`http://127.0.0.1:${port}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:3939/callback'] }),
    });
    assert.equal((await registration()).status, 201);
    const authorization = await fetch(`http://127.0.0.1:${port}/oauth/authorize`, { redirect: 'manual' });
    assert.equal(authorization.status, 400);
    const oauthLimited = await fetch(`http://127.0.0.1:${port}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=authorization_code',
    });
    assert.equal(oauthLimited.status, 429);
    const oauthBody = await oauthLimited.json() as { error: string };
    assert.equal(oauthBody.error, 'temporarily_unavailable');
    assert.equal(oauthLimited.headers.get('cache-control'), 'no-store');
    assert.ok(oauthLimited.headers.get('retry-after'));
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 2_000))]);
    }
    rmSync(replayStatePath, { recursive: true, force: true });
  }
});
