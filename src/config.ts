import { isIP } from 'node:net';
import { isAbsolute, parse, resolve } from 'node:path';

export type AppConfig = {
  port: number | string;
  publicBaseUrl: string;
  spalaApiBaseUrl: string;
  publicOAuthEncryptionSecret: string;
  publicOAuthReplayStatePath: string;
  publicOAuthTicketLifetimeSeconds: number;
  publicOAuthCodeLifetimeSeconds: number;
  publicOAuthClientLifetimeSeconds: number;
  publicOAuthRateLimitMax: number;
  publicOAuthBodyLimitBytes: number;
  publicMcpPlatformServiceSecret: string;
  publicMcpPlatformTimeoutMs: number;
  publicMcpStagingDatabaseTimeoutMs: number;
  publicMcpPlatformResponseLimitBytes: number;
  publicMcpTrustedSharedRuntimeOrigins: readonly string[];
  googleAgentIdentityRedirectUris: readonly string[];
  openaiAppsChallenge: string | null;
  spalaAgentA2aResourceUrl: string | null;
  dashboardUrl: string;
  pricingUrl: string;
  docsUrl: string;
  corsAllowedOrigins: readonly string[];
  mcpBodyLimitBytes: number;
  mcpRateLimitMax: number;
  mcpAnonymousGlobalRateLimitMax: number;
  mcpAuthenticatedGlobalRateLimitMax: number;
  mcpSharedEgressRateLimitMax: number;
  mcpSharedEgressCidrs: string[];
  telemetryStatePath: string | null;
};

type Environment = Record<string, string | undefined>;

function configError(name: string, message: string): never {
  throw new Error(`Invalid ${name}: ${message}`);
}

function integerEnv(
  env: Environment,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = env[name]?.trim() || String(fallback);
  if (!/^\d+$/.test(raw)) configError(name, 'must be an integer');
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    configError(name, `must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function listenTargetEnv(
  env: Environment,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number | string {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (/^\d+$/.test(raw)) {
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
      configError(name, `must be between ${minimum} and ${maximum}`);
    }
    return value;
  }
  if (raw.startsWith('/') && raw.length <= 512 && !/[\0\r\n]/.test(raw)) return raw;
  return configError(name, 'must be an integer TCP port or absolute Unix socket path');
}

function absoluteUrl(
  env: Environment,
  name: string,
  fallback: string,
  options: { originOnly?: boolean; allowHttpLocalhost?: boolean } = {},
): string {
  const raw = env[name]?.trim() || fallback;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return configError(name, 'must be an absolute URL');
  }

  const localHttp = options.allowHttpLocalhost
    && url.protocol === 'http:'
    && ['localhost', '127.0.0.1', '::1'].includes(url.hostname.toLowerCase());
  if (url.protocol !== 'https:' && !localHttp) {
    configError(name, 'must use HTTPS (HTTP is allowed only for localhost)');
  }
  if (url.username || url.password) configError(name, 'must not contain credentials');
  if (url.hash) configError(name, 'must not contain a fragment');
  if (options.originOnly && (url.pathname !== '/' || url.search)) {
    configError(name, 'must be an origin without a path or query');
  }

  return options.originOnly ? url.origin : url.toString().replace(/\/+$/, '');
}

function requiredOriginUrl(
  env: Environment,
  name: string,
  options: { allowHttpLocalhost?: boolean } = {},
): string {
  const value = env[name]?.trim();
  if (!value) configError(name, 'is required');
  return absoluteUrl(env, name, value, { originOnly: true, ...options });
}

function corsOrigins(env: Environment): readonly string[] {
  const raw = env['CORS_ALLOWED_ORIGINS']?.trim();
  if (!raw) return [];

  const values = raw.split(',').map(value => value.trim());
  if (values.some(value => !value)) configError('CORS_ALLOWED_ORIGINS', 'contains an empty entry');
  if (values.includes('*')) configError('CORS_ALLOWED_ORIGINS', 'wildcards are not allowed');

  return [...new Set(values.map(value => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return configError('CORS_ALLOWED_ORIGINS', `${JSON.stringify(value)} is not an absolute origin`);
    }
    const localHttp = url.protocol === 'http:'
      && ['localhost', '127.0.0.1', '::1'].includes(url.hostname.toLowerCase());
    if (url.protocol !== 'https:' && !localHttp) {
      configError('CORS_ALLOWED_ORIGINS', `${JSON.stringify(value)} must use HTTPS or localhost HTTP`);
    }
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      configError('CORS_ALLOWED_ORIGINS', `${JSON.stringify(value)} must be an origin only`);
    }
    return url.origin;
  }))];
}

function trustedSharedRuntimeOrigins(env: Environment): readonly string[] {
  const raw = env['PUBLIC_MCP_TRUSTED_SHARED_RUNTIME_ORIGINS']?.trim();
  if (!raw) return [];

  const values = raw.split(',').map(value => value.trim());
  if (values.some(value => !value)) {
    configError('PUBLIC_MCP_TRUSTED_SHARED_RUNTIME_ORIGINS', 'contains an empty entry');
  }
  if (values.includes('*')) {
    configError('PUBLIC_MCP_TRUSTED_SHARED_RUNTIME_ORIGINS', 'wildcards are not allowed');
  }

  return [...new Set(values.map(value => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return configError(
        'PUBLIC_MCP_TRUSTED_SHARED_RUNTIME_ORIGINS',
        'entries must be exact HTTPS origins',
      );
    }
    if (
      url.protocol !== 'https:'
      || url.username
      || url.password
      || url.pathname !== '/'
      || url.search
      || url.hash
    ) {
      configError(
        'PUBLIC_MCP_TRUSTED_SHARED_RUNTIME_ORIGINS',
        'entries must be exact HTTPS origins without credentials, paths, queries, or fragments',
      );
    }
    return url.origin;
  }))];
}

const GOOGLE_AGENT_IDENTITY_CALLBACK_HOST = 'agentidentitycredentials.googleapis.com';
const GOOGLE_AGENT_IDENTITY_CALLBACK_PATH =
  /^\/v1(?:alpha)?\/projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/locations\/[a-z0-9-]+\/authProviders\/[a-z][a-z0-9-]{0,62}\/oauthcallback$/;

// Verified production Google Agent Identity callback (project wide-memento-446116-s7,
// location us-central1, provider spala-oauth-v2). Overridable via
// PUBLIC_MCP_GOOGLE_AGENT_IDENTITY_REDIRECT_URIS, which replaces this list in full so that
// any additional customer/staging callback must be explicitly and exactly registered.
const DEFAULT_GOOGLE_AGENT_IDENTITY_REDIRECT_URIS: readonly string[] = [
  'https://agentidentitycredentials.googleapis.com/v1/projects/wide-memento-446116-s7/locations/us-central1/authProviders/spala-oauth-v2/oauthcallback',
];

function googleAgentIdentityRedirectUris(env: Environment): readonly string[] {
  const raw = env['PUBLIC_MCP_GOOGLE_AGENT_IDENTITY_REDIRECT_URIS'];
  const entries = raw === undefined
    ? [...DEFAULT_GOOGLE_AGENT_IDENTITY_REDIRECT_URIS]
    : raw.trim() === ''
      ? []
      : raw.split(',').map(value => value.trim());
  if (entries.some(value => !value)) {
    configError('PUBLIC_MCP_GOOGLE_AGENT_IDENTITY_REDIRECT_URIS', 'contains an empty entry');
  }
  if (entries.includes('*')) {
    configError('PUBLIC_MCP_GOOGLE_AGENT_IDENTITY_REDIRECT_URIS', 'wildcards are not allowed');
  }

  return [...new Set(entries.map(value => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return configError(
        'PUBLIC_MCP_GOOGLE_AGENT_IDENTITY_REDIRECT_URIS',
        'entries must be exact HTTPS callback URLs',
      );
    }
    if (
      url.protocol !== 'https:'
      || url.hostname.toLowerCase() !== GOOGLE_AGENT_IDENTITY_CALLBACK_HOST
      || url.port !== ''
      || url.username
      || url.password
      || url.search
      || url.hash
      || !GOOGLE_AGENT_IDENTITY_CALLBACK_PATH.test(url.pathname)
      || url.toString() !== value
    ) {
      configError(
        'PUBLIC_MCP_GOOGLE_AGENT_IDENTITY_REDIRECT_URIS',
        `entries must be exact https://${GOOGLE_AGENT_IDENTITY_CALLBACK_HOST}`
          + '/v1/projects/{project}/locations/{location}/authProviders/{provider}/oauthcallback URLs'
          + ' without credentials, ports, queries, or fragments',
      );
    }
    return url.toString();
  }))];
}

/** Public domain-verification token that the OpenAI plugin portal shows for this host. */
function openaiAppsChallenge(env: Environment): string | null {
  const token = env['PUBLIC_MCP_OPENAI_APPS_CHALLENGE']?.trim();
  if (!token) return null;
  if (!/^[\x21-\x7e]{8,512}$/.test(token)) {
    configError('PUBLIC_MCP_OPENAI_APPS_CHALLENGE', 'must be the exact token from the OpenAI plugin portal, 8 to 512 printable characters without spaces');
  }
  return token;
}

// Addresses that many users share, so signed-in traffic from them gets a
// higher per-address budget (per-client limits still apply):
// - Anthropic's published connector egress
//   (https://platform.claude.com/docs/en/api/ip-addresses, "Outbound IP
//   addresses": connectors come from 160.79.104.0/21 or 153.61.216.0/21);
// - Cloudflare's published edge ranges (https://www.cloudflare.com/ips-v4 and
//   /ips-v6). mcp.spala.ai is proxied by Cloudflare and the host forwards no
//   client address, so the service sees only these edge addresses.
const DEFAULT_SHARED_EGRESS_CIDRS = [
  '160.79.104.0/21', '153.61.216.0/21',
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
  '2a06:98c0::/29', '2c0f:f248::/32',
];

function sharedEgressCidrs(env: Environment): string[] {
  const raw = env['MCP_SHARED_EGRESS_CIDRS'];
  if (raw === undefined) return [...DEFAULT_SHARED_EGRESS_CIDRS];
  const entries = raw.split(',').map(entry => entry.trim()).filter(Boolean);
  for (const entry of entries) {
    const [address, bits, extra] = entry.split('/');
    const family = isIP(address ?? '');
    const prefix = Number(bits);
    if (
      extra !== undefined
      || !family
      || !/^\d{1,3}$/.test(bits ?? '')
      || prefix < 8
      || prefix > (family === 4 ? 32 : 128)
    ) {
      configError('MCP_SHARED_EGRESS_CIDRS', 'must be a comma-separated list of IPv4 or IPv6 CIDRs with prefixes of at least /8');
    }
  }
  return entries;
}

function oauthEncryptionSecret(env: Environment): string {
  const value = env['PUBLIC_OAUTH_ENCRYPTION_SECRET'] || '';
  if (!value) configError('PUBLIC_OAUTH_ENCRYPTION_SECRET', 'is required');
  const byteLength = Buffer.byteLength(value, 'utf8');
  if (value.length < 32 || byteLength < 32 || byteLength > 4_096 || /[\0\r\n]/.test(value)) {
    configError('PUBLIC_OAUTH_ENCRYPTION_SECRET', 'must contain at least 32 characters and between 32 and 4096 UTF-8 bytes without control line breaks');
  }
  return value;
}

function platformServiceSecret(env: Environment): string {
  const value = env['PUBLIC_MCP_PLATFORM_SERVICE_SECRET'] || '';
  if (!value) configError('PUBLIC_MCP_PLATFORM_SERVICE_SECRET', 'is required');
  const byteLength = Buffer.byteLength(value, 'utf8');
  if (value.length < 32 || byteLength < 32 || byteLength > 4_096 || /\s/.test(value)) {
    configError('PUBLIC_MCP_PLATFORM_SERVICE_SECRET', 'must contain at least 32 characters and between 32 and 4096 UTF-8 bytes without whitespace');
  }
  return value;
}

function oauthReplayStatePath(env: Environment, required: boolean): string {
  const value = env['PUBLIC_OAUTH_REPLAY_STATE_PATH']?.trim();
  if (!value && required) {
    configError('PUBLIC_OAUTH_REPLAY_STATE_PATH', 'is required for a hosted public MCP service');
  }
  if (!value) return resolve('.state/public-oauth-replay');
  if (!isAbsolute(value) || value.length > 1_024 || /[\0\r\n]/.test(value)) {
    configError('PUBLIC_OAUTH_REPLAY_STATE_PATH', 'must be an absolute filesystem path without control line breaks');
  }
  const normalized = resolve(value);
  if (normalized === parse(normalized).root) {
    configError('PUBLIC_OAUTH_REPLAY_STATE_PATH', 'must be a dedicated directory below the filesystem root');
  }
  return normalized;
}

function telemetryStatePath(env: Environment): string | null {
  const disabled = (env['TELEMETRY_DISABLED'] ?? '').trim().toLowerCase();
  if (disabled === '1' || disabled === 'true') return null;
  const value = env['TELEMETRY_STATE_PATH']?.trim();
  if (!value) return resolve('.state/telemetry');
  if (!isAbsolute(value) || value.length > 1_024 || /[\0\r\n]/.test(value)) {
    configError('TELEMETRY_STATE_PATH', 'must be an absolute filesystem path without control line breaks');
  }
  const normalized = resolve(value);
  if (normalized === parse(normalized).root) {
    configError('TELEMETRY_STATE_PATH', 'must be a dedicated directory below the filesystem root');
  }
  return normalized;
}

function optionalA2aResourceUrl(env: Environment): string | null {
  const value = env['SPALA_AGENT_A2A_RESOURCE_URL']?.trim();
  if (!value) return null;
  const normalized = absoluteUrl(env, 'SPALA_AGENT_A2A_RESOURCE_URL', value, {
    allowHttpLocalhost: true,
  });
  const url = new URL(normalized);
  if (url.search || url.pathname !== '/a2a/jsonrpc') {
    configError('SPALA_AGENT_A2A_RESOURCE_URL', 'must be an exact /a2a/jsonrpc resource URL without a query');
  }
  return normalized;
}

export function loadConfig(env: Environment = process.env): AppConfig {
  const publicBaseUrl = absoluteUrl(env, 'PUBLIC_BASE_URL', 'http://localhost:4100', {
    originOnly: true,
    allowHttpLocalhost: true,
  });
  const spalaApiBaseUrl = requiredOriginUrl(env, 'SPALA_API_BASE_URL', {
    allowHttpLocalhost: true,
  });
  const hostedPublicService = new URL(publicBaseUrl).protocol === 'https:';

  return {
    port: listenTargetEnv(env, 'PORT', 4100, 1, 65_535),
    publicBaseUrl,
    spalaApiBaseUrl,
    publicOAuthEncryptionSecret: oauthEncryptionSecret(env),
    publicOAuthReplayStatePath: oauthReplayStatePath(env, hostedPublicService),
    publicOAuthTicketLifetimeSeconds: integerEnv(env, 'PUBLIC_OAUTH_TICKET_LIFETIME_SECONDS', 300, 30, 900),
    publicOAuthCodeLifetimeSeconds: integerEnv(env, 'PUBLIC_OAUTH_CODE_LIFETIME_SECONDS', 60, 15, 300),
    publicOAuthClientLifetimeSeconds: integerEnv(env, 'PUBLIC_OAUTH_CLIENT_LIFETIME_SECONDS', 2_592_000, 3_600, 31_536_000),
    publicOAuthRateLimitMax: integerEnv(env, 'PUBLIC_OAUTH_RATE_LIMIT_MAX', 120, 1, 10_000),
    publicOAuthBodyLimitBytes: integerEnv(env, 'PUBLIC_OAUTH_BODY_LIMIT_BYTES', 32_768, 4_096, 1_048_576),
    publicMcpPlatformServiceSecret: platformServiceSecret(env),
    publicMcpPlatformTimeoutMs: integerEnv(env, 'PUBLIC_MCP_PLATFORM_TIMEOUT_MS', 8_000, 100, 60_000),
    // Capped below the 300 s at which Node's fetch gives up waiting for response headers by itself.
    publicMcpStagingDatabaseTimeoutMs: integerEnv(env, 'PUBLIC_MCP_STAGING_DATABASE_TIMEOUT_MS', 230_000, 100, 290_000),
    publicMcpPlatformResponseLimitBytes: integerEnv(env, 'PUBLIC_MCP_PLATFORM_RESPONSE_LIMIT_BYTES', 1_048_576, 1_024, 10_485_760),
    publicMcpTrustedSharedRuntimeOrigins: trustedSharedRuntimeOrigins(env),
    googleAgentIdentityRedirectUris: googleAgentIdentityRedirectUris(env),
    openaiAppsChallenge: openaiAppsChallenge(env),
    spalaAgentA2aResourceUrl: optionalA2aResourceUrl(env),
    dashboardUrl: absoluteUrl(env, 'SPALA_DASHBOARD_URL', 'https://dashboard.spala.ai', {
      originOnly: true,
      allowHttpLocalhost: true,
    }),
    pricingUrl: absoluteUrl(env, 'SPALA_PRICING_URL', 'https://spala.ai/pricing/', {
      allowHttpLocalhost: true,
    }),
    docsUrl: absoluteUrl(env, 'SPALA_DOCS_URL', 'https://docs.spala.ai/agents/mcp', {
      allowHttpLocalhost: true,
    }),
    corsAllowedOrigins: corsOrigins(env),
    mcpBodyLimitBytes: integerEnv(env, 'MCP_BODY_LIMIT_BYTES', 1_048_576, 16_384, 10_485_760),
    mcpRateLimitMax: integerEnv(env, 'MCP_RATE_LIMIT_MAX', 120, 1, 10_000),
    mcpAnonymousGlobalRateLimitMax: integerEnv(env, 'MCP_ANONYMOUS_GLOBAL_RATE_LIMIT_MAX', 1_200, 1, 100_000),
    mcpAuthenticatedGlobalRateLimitMax: integerEnv(env, 'MCP_AUTHENTICATED_GLOBAL_RATE_LIMIT_MAX', 3_000, 1, 100_000),
    mcpSharedEgressRateLimitMax: integerEnv(env, 'MCP_SHARED_EGRESS_RATE_LIMIT_MAX', 3_000, 1, 100_000),
    mcpSharedEgressCidrs: sharedEgressCidrs(env),
    telemetryStatePath: telemetryStatePath(env),
  };
}
