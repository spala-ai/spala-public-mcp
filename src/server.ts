import { NATIVE_VECTOR_GUIDANCE, ADDON_DISCOVERY_GUIDANCE, NATIVE_BUILD_GUIDANCE } from './catalog.js';
import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import {
  AGENT_INTEGRATIONS_CLIENTS,
  AGENT_INTEGRATIONS_REPOSITORY,
  createSpalaPublicMcpServer,
  directoryToolDefinitions,
  INSTALLER_MAINTENANCE_SPEC,
  projectInstallerSpec,
  projectInstallerVersion,
  projectInstallerVersionSource,
  projectToolCapabilities,
  PROJECT_INSTALLER_VERSION,
  PROJECT_DIRECT_INSTALL_EXECUTION,
  PROJECT_INSTALL_EXECUTION,
  PUBLIC_TOOL_CAPABILITIES,
  SUPPORTED_INSTALL_CLIENTS,
  CONNECTOR_ANONYMOUS_READ_ACTIONS,
  type RequestContext,
} from './mcp.js';
import {
  createOpenAiMcpServer,
  OPENAI_ACCOUNT_TOOLS,
  OPENAI_MCP_PATH,
  openAiSignInResult,
} from './openaiSurface.js';
import { createSpalaApiClient, SpalaApiError } from './spalaApi.js';
import {
  oauthFailureReason,
  PublicOAuthError,
  PublicOAuthFacade,
  redirectUriOrigin,
  telemetryClientLabel,
  type OAuthFailureReason,
  type PublicOAuthClientTokenSet,
} from './publicOAuth.js';
import {
  createPublicMcpPlatformClient,
  PublicMcpPlatformError,
} from './publicMcpPlatform.js';
import { PUBLIC_MCP_RESOURCE, PUBLIC_MCP_SCOPE } from './publicMcpContract.js';
import { CLAUDE_CODE_READINESS_TEXT, SPALA_BACKEND_INTENT_TEXT } from './intent.js';
import { configureTelemetry, drainTelemetry, recordTelemetry } from './telemetry.js';
import { followNpmInstallerReleases } from './installerContract.js';

const config = loadConfig();
configureTelemetry(config.telemetryStatePath);
let runningServer: import('node:http').Server | null = null;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    // Shutdown contract: stop accepting connections, AWAIT in-flight requests,
    // then drain telemetry (so events those requests enqueue are captured).
    // The single deadline covers the whole sequence; expiry force-exits.
    const shutdown = (async () => {
      if (runningServer) {
        runningServer.closeIdleConnections?.();
        await new Promise<void>(resolve => runningServer!.close(() => resolve()));
      }
      await drainTelemetry();
    })();
    const deadline = new Promise<void>(resolve => setTimeout(resolve, 2_000).unref());
    void Promise.race([shutdown, deadline]).finally(() => process.exit(signal === 'SIGTERM' ? 143 : 130));
  });
}
const publicOAuth = new PublicOAuthFacade(config);
const platformClient = createPublicMcpPlatformClient(config);
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback');

const RATE_LIMIT_WINDOW_MS = 60_000;
const mcpRateBuckets = new Map<string, { count: number; resetAt: number }>();
// Global ceilings live apart from the evictable per-key map, so a flood of
// distinct addresses cannot evict and reset them.
const mcpGlobalRateBuckets = new Map<string, { count: number; resetAt: number }>();
const oauthRateBuckets = new Map<string, { count: number; resetAt: number }>();

function isSafeCorsOrigin(origin: string): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  return origin === url.origin && (origin === config.dashboardUrl || config.corsAllowedOrigins.includes(origin));
}

app.use((req, res, next) => {
  res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  next();
});

app.use((req, res, next) => {
  const origin = req.get('origin');
  if (origin && !isSafeCorsOrigin(origin)) {
    res.status(403).json({ error: 'origin_not_allowed' });
    return;
  }
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.appendHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,Accept,Mcp-Protocol-Version,Mcp-Session-Id,Last-Event-ID');
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate,Mcp-Protocol-Version,Mcp-Session-Id');
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
});

app.use('/mcp', mcpRateLimit);
app.use('/oauth', oauthRateLimit);
app.use('/oauth', express.json({ limit: config.publicOAuthBodyLimitBytes, strict: false }));
app.use('/oauth', express.urlencoded({ extended: false, limit: config.publicOAuthBodyLimitBytes }));
app.use('/mcp', express.json({ limit: config.mcpBodyLimitBytes, strict: false }));

const PUBLIC_TOOLS = ['spala_help', 'spala_get_onboarding', 'spala_get_tool_map', 'docs_search', 'template_list', 'addon_list'];
const AUTHENTICATED_TOOLS = [
  'spala_start',
  'account_status',
  'account_setup',
  'organization_create',
  'project_list',
  'project_create',
  'project_staging_database',
  'project_connect',
  'project_select',
  'project_get_mcp_manifest',
  'project_get_public_context',
] as const;
// Tools that exist only on the claude.ai connector surface. They need the same bearer check at the HTTP layer:
// without it the call is served by the anonymous server and the tool reports a sign-in error to a signed-in user.
const CONNECTOR_AUTHENTICATED_TOOLS = ['spala_app_read', 'spala_app_build', 'spala_website_publish'] as const;
const AUTHENTICATED_TOOL_NAMES = new Set<string>([...AUTHENTICATED_TOOLS, ...CONNECTOR_AUTHENTICATED_TOOLS]);
const MCP_SCOPES = [PUBLIC_MCP_SCOPE];
const ACCEPTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18'] as const;
const AGENT_START_URL = 'https://spala.ai/agents.md';
const MAINTAINER = {
  name: 'Spala AI',
  contact: 'paul@spala.ai',
  website: 'https://spala.ai/',
};

const GLAMA_CONNECTOR_VERIFICATION = {
  $schema: 'https://glama.ai/mcp/schemas/connector.json',
  maintainers: [{ email: 'paul@spala.ai' }],
};

const PROTOCOL_COMPATIBILITY = {
  transport: 'streamable-http',
  sdk: '@modelcontextprotocol/sdk',
  sdkPackageRange: '^1.27.1',
  specReference: 'https://modelcontextprotocol.io/specification',
  acceptedProtocolVersions: ACCEPTED_PROTOCOL_VERSIONS,
  minimumProtocolVersion: '2025-06-18',
  initializeBehavior: 'MCP protocol version is negotiated during initialize. This standalone release accepts only 2025-06-18 or newer supported protocol revisions and rejects older initialize protocolVersion values.',
  rawHttpHeaders: {
    contentType: 'application/json',
    accept: 'application/json, text/event-stream',
  },
};

const PROJECT_HANDOFF_EXAMPLE = {
  projectId: 'proj_xxx',
  name: 'Example Project',
  mcpUrl: 'https://returned-by-spala.example/mcp?scope=builder%2Cproject%2Cdata',
  transport: 'streamable-http',
  note: 'Shape example only. Real URLs come exclusively from the authenticated project mcp-handoff endpoint.',
};
const PUBLIC_MCP_SERVER_NAME = 'spala_public_mcp';
const PROJECT_HANDOFF_STATUS = {
  available: true,
  code: 'enabled',
  authValidation: `The public MCP securely validates ${PUBLIC_MCP_SCOPE}-scoped access before authenticated project operations.`,
  reason: 'Authenticated project connect prepares MCP server-side and returns an exact client-specific workspace binding plan.',
  installerScopeHandling: 'Codex, Roo, and Cursor use immediate one-time bootstrap consumption through a local credential proxy. Claude Code uses a verifier-bound delegated claim through the same project-scoped proxy without a second browser login. No project MCP is installed globally.',
};
const PROJECT_AUTH_FAILURE_HINT = `Missing or invalid bearer returns HTTP 401 OAuth metadata; missing ${PUBLIC_MCP_SCOPE} scope returns HTTP 403 insufficient_scope; temporary service failures return HTTP 503.`;

function allToolCapabilities() {
  return [...PUBLIC_TOOL_CAPABILITIES, ...projectToolCapabilities(config)];
}

function publicMcpUrl(): string {
  return PUBLIC_MCP_RESOURCE;
}

function protectedResourceMetadataUrl(): string {
  return `${publicAuthorizationServerUrl()}/.well-known/oauth-protected-resource/mcp`;
}

function publicAuthorizationServerUrl(): string {
  return new URL(PUBLIC_MCP_RESOURCE).origin;
}

function authorizationServerMetadataUrl(): string {
  return `${publicAuthorizationServerUrl()}/.well-known/oauth-authorization-server`;
}

function dashboardAuthorizationUrl(): string {
  return `${config.dashboardUrl}/mcp/authorize`;
}

function publicAuthorizationEndpoint(): string {
  return `${publicAuthorizationServerUrl()}/oauth/authorize`;
}

function publicOAuthMetadata() {
  return {
    issuer: publicAuthorizationServerUrl(),
    authorization_endpoint: publicAuthorizationEndpoint(),
    token_endpoint: `${publicAuthorizationServerUrl()}/oauth/token`,
    revocation_endpoint: `${publicAuthorizationServerUrl()}/oauth/revoke`,
    registration_endpoint: `${publicAuthorizationServerUrl()}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: MCP_SCOPES,
    authorization_response_iss_parameter_supported: true,
  };
}

function protectedResourceMetadata() {
  return {
    resource: publicMcpUrl(),
    authorization_servers: [publicAuthorizationServerUrl()],
    bearer_methods_supported: ['header'],
    scopes_supported: MCP_SCOPES,
    resource_documentation: config.docsUrl,
    agent_start_url: AGENT_START_URL,
    maintainer: MAINTAINER,
    authorization_ui: dashboardAuthorizationUrl(),
  };
}

function authChallengeData() {
  return {
    error: 'authentication_required',
    message: 'Account sign-in required. Stop and ask the human to sign in or create an account in the Spala dashboard, then retry this tool.',
    protectedResourceMetadata: protectedResourceMetadataUrl(),
    authorizationServerMetadata: authorizationServerMetadataUrl(),
    authorizationServer: publicAuthorizationServerUrl(),
    authorizationEndpoint: publicAuthorizationEndpoint(),
    dashboardAuthorizationUrl: dashboardAuthorizationUrl(),
    tokenEndpoint: `${publicAuthorizationServerUrl()}/oauth/token`,
    revocationEndpoint: `${publicAuthorizationServerUrl()}/oauth/revoke`,
    registrationEndpoint: `${publicAuthorizationServerUrl()}/oauth/register`,
    dashboardUrl: config.dashboardUrl,
    agentStartUrl: AGENT_START_URL,
    expectedAuthorization: 'Authorization: Bearer <access token issued for this MCP resource>',
    scope: PUBLIC_MCP_SCOPE,
    projectHandoffStatus: 'enabled',
  };
}

function discoveryLinks() {
  return {
    agentStart: AGENT_START_URL,
    rootAgentJson: 'https://spala.ai/.well-known/agent.json',
    rootMcpJson: 'https://spala.ai/.well-known/mcp.json',
    rootLlmsTxt: 'https://spala.ai/llms.txt',
    publicMcp: publicMcpUrl(),
    mcpProfile: config.docsUrl,
    npmInstaller: 'https://www.npmjs.com/package/@spala-ai/mcp-install',
    agentIntegrations: AGENT_INTEGRATIONS_REPOSITORY,
    postmanWorkspace: 'https://www.postman.com/paul-8c16afeb-1705125/spala-public-mcp/overview',
    postmanDocumentation: 'https://documenter.getpostman.com/view/54332390/2sBY4QtKjd',
    installManifest: `${config.publicBaseUrl}/mcp/install-manifest`,
    oauthProtectedResource: protectedResourceMetadataUrl(),
    oauthAuthorizationServer: authorizationServerMetadataUrl(),
    dashboard: config.dashboardUrl,
    docs: config.docsUrl,
    security: 'https://spala.ai/security/',
    limits: 'https://spala.ai/limits/',
    launchKit: 'https://spala.ai/launch-kit/',
    productHuntKit: 'https://spala.ai/product-hunt-kit/',
    projectMcpTest: `${config.publicBaseUrl}/.well-known/project-mcp-test.json`,
    projectMcpTestMarkdown: `${config.publicBaseUrl}/.well-known/project-mcp-test.md`,
    smitheryServerCard: `${config.publicBaseUrl}/.well-known/mcp/server-card.json`,
    brand: 'https://spala.ai/brand/',
  };
}

function projectMcpTestTemplate() {
  return {
    schemaVersion: 1,
    name: 'Spala Project MCP Handoff Test Template',
    status: 'enabled',
    boundary: 'This is a public-safe test template, not proof of a completed OAuth handoff. It contains no tokens, private project IDs, private project URLs, customer data, source code, internal IPs, or private architecture.',
    canonicalPublicMcp: publicMcpUrl(),
    agentRule: 'Use only exact mcpUrl and manifestUrl values returned by the authenticated project handoff endpoint. Do not infer, append, or hardcode project MCP URLs.',
    auth: {
      protectedResourceMetadata: protectedResourceMetadataUrl(),
      authorizationServerMetadata: authorizationServerMetadataUrl(),
      authorizationServer: publicAuthorizationServerUrl(),
      authorizationEndpoint: publicAuthorizationEndpoint(),
      dashboardAuthorizationUrl: dashboardAuthorizationUrl(),
      expectedAuthorizationHeader: 'Authorization: Bearer <access token issued for this MCP resource>',
      scope: PUBLIC_MCP_SCOPE,
      authFailureBehavior: PROJECT_AUTH_FAILURE_HINT,
    },
    requiredFlow: [
      {
        step: 1,
        call: `POST ${publicMcpUrl()} initialize`,
        expected: 'Public MCP initializes with streamable HTTP.',
        redact: ['client session IDs', 'debug headers'],
      },
      {
        step: 2,
        call: 'tools/list',
        expected: 'Public discovery tools and auth-gated project handoff tools are visible. Auth-gated tools are marked requiresAuth in tool metadata.',
        redact: ['client trace IDs'],
      },
      {
        step: 3,
        call: 'account_status without Authorization',
        expected: 'HTTP 401 with WWW-Authenticate and OAuth metadata.',
        redact: ['none expected'],
      },
      {
        step: 4,
        call: 'Complete Spala platform OAuth outside transcript',
        expected: 'Client obtains a platform access token.',
        redact: ['authorization codes', 'access tokens', 'refresh tokens', 'cookies', 'emails', 'account IDs'],
      },
      {
        step: 5,
        call: 'account_status with Authorization',
        expected: 'Confirms the session and reports whether profile/company setup is ready, including exact missing fields.',
        redact: ['emails', 'account IDs', 'organization IDs'],
      },
      {
        step: 6,
        call: 'account_setup with Authorization when account_status reports missing fields',
        expected: 'After one concise human prompt, fills missing first/last name and creates the first company/workspace organization without placeholders.',
        redact: ['personal names', 'company names', 'account IDs', 'organization IDs'],
      },
      {
        step: 7,
        call: 'project_list with Authorization',
        expected: 'Returns projects available to the signed-in account.',
        redact: ['project IDs', 'project names unless demo-approved', 'organization IDs', 'owner emails'],
      },
      {
        step: 8,
        call: 'project_connect with the codex, roo, claude-code, or cursor agentic workspace client identifier',
        expected: 'Idempotently prepares MCP server-side and returns exact clean URLs plus a client-specific workspace bind plan. Follow the returned execution and authentication mode; Claude Code does not use process stdin.',
        redact: ['private project IDs', 'private slugs', 'tenant identifiers', 'protected bootstrap URL'],
      },
      {
        step: 9,
        call: 'project_get_mcp_manifest with the codex, roo, claude-code, or cursor agentic workspace client identifier',
        expected: 'Returns exact mcpUrl and manifestUrl values plus workspace project bind argv; omitted client returns a structured no-plan error.',
        redact: ['private project URL if it contains private identifiers'],
      },
    ],
    toolCapabilities: allToolCapabilities(),
    supportedInstallerClients: SUPPORTED_INSTALL_CLIENTS,
    projectCreate: {
      implemented: true,
      dryRunOnly: false,
      effect: 'write',
      note: 'project_create writes a real project for the authenticated user.',
    },
    projectHandoffStatus: PROJECT_HANDOFF_STATUS,
    claimsToAvoid: [
      'Do not claim this template is proof of a completed authenticated handoff.',
      'Do not claim public MCP anonymously creates, mutates, validates, or publishes projects.',
      'Do not publish tokens, private project URLs, customer data, source code, internal IPs, or private architecture.',
    ],
  };
}

function projectMcpTestMarkdown(): string {
  const template = projectMcpTestTemplate();
  return `# Spala Project MCP Handoff Test Template

Status: ${template.status}

${template.boundary}

Agent rule: ${template.agentRule}

## OAuth

- Protected resource metadata: ${template.auth.protectedResourceMetadata}
- Authorization server metadata: ${template.auth.authorizationServerMetadata}
- Authorization server: ${template.auth.authorizationServer}
- Expected header: ${template.auth.expectedAuthorizationHeader}
- Auth failure behavior: ${template.auth.authFailureBehavior}

## Required flow

${template.requiredFlow.map(item => `${item.step}. ${item.call}\n   Expected: ${item.expected}\n   Redact: ${item.redact.join(', ')}`).join('\n\n')}

## project_create

- Implemented: ${template.projectCreate.implemented}
- Real write: ${!template.projectCreate.dryRunOnly}
- Effect: ${template.projectCreate.effect}
- Note: ${template.projectCreate.note}

Machine-readable JSON: ${config.publicBaseUrl}/.well-known/project-mcp-test.json
`;
}

function smitheryServerCard() {
  return {
    serverInfo: {
      name: 'Spala Public MCP',
      version: '0.1.1',
    },
    authentication: {
      required: true,
      schemes: ['oauth2'],
    },
    tools: directoryToolDefinitions(config),
    resources: [],
    prompts: [],
  };
}

function setDiscoveryCache(res: Response): void {
  res.setHeader('Cache-Control', 'public, max-age=300, must-revalidate');
  res.setHeader('Last-Modified', new Date().toUTCString());
}

function sitemapXml(): string {
  const today = new Date().toISOString().slice(0, 10);
  const urls = [
    config.publicBaseUrl,
    publicMcpUrl(),
    `${config.publicBaseUrl}/mcp/install-manifest`,
    `${config.publicBaseUrl}/.well-known/agent.json`,
    `${config.publicBaseUrl}/.well-known/mcp.json`,
    protectedResourceMetadataUrl(),
    `${config.publicBaseUrl}/.well-known/project-mcp-test.json`,
    `${config.publicBaseUrl}/.well-known/project-mcp-test.md`,
    `${config.publicBaseUrl}/.well-known/mcp/server-card.json`,
    `${config.publicBaseUrl}/robots.txt`,
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...urls.map(url => [
      '  <url>',
      `    <loc>${url}</loc>`,
      `    <lastmod>${today}</lastmod>`,
      '  </url>',
    ].join('\n')),
    '</urlset>',
    '',
  ].join('\n');
}

function authChallengeResponse(
  res: Response,
  id: unknown,
  message = 'Authentication required',
  invalidToken = false,
  source: 'http' | 'connect' = 'http',
): void {
  recordTelemetry('mcp_auth_challenge', { invalidToken, source });
  setWwwAuthenticate(res, invalidToken ? 'invalid_token' : undefined);
  res.setHeader('Cache-Control', 'no-store');
  res.status(401).json({
    jsonrpc: '2.0',
    id,
    error: {
      code: -32001,
      message,
      data: authChallengeData(),
    },
  });
}

/** ChatGPT starts account linking from a tool result that carries the challenge, so this answers with HTTP 200. */
function openAiSignInResponse(res: Response, id: unknown, invalidToken: boolean): void {
  recordTelemetry('mcp_auth_challenge', { invalidToken, source: 'http' });
  res.setHeader('Cache-Control', 'no-store');
  res.json({ jsonrpc: '2.0', id, result: openAiSignInResult(invalidToken) });
}

function insufficientScopeResponse(res: Response, id: unknown): void {
  res.setHeader(
    'WWW-Authenticate',
    `Bearer error="insufficient_scope", resource_metadata="${protectedResourceMetadataUrl()}", scope="${PUBLIC_MCP_SCOPE}"`,
  );
  res.setHeader('Cache-Control', 'no-store');
  res.status(403).json({
    jsonrpc: '2.0',
    id,
    error: {
      code: -32003,
      message: 'Insufficient OAuth scope',
      data: {
        error: 'insufficient_scope',
        requiredScope: PUBLIC_MCP_SCOPE,
      },
    },
  });
}

function agentMarkdown(): string {
  return `# Spala Public MCP

Spala Public MCP is the public agent entry point for Spala at ${publicMcpUrl()}.

Use it to discover Spala, read onboarding, search docs, inspect templates and addons, manage projects, and obtain project MCP handoffs.

## Native blocks first

${NATIVE_BUILD_GUIDANCE}

## Integration discovery

${ADDON_DISCOVERY_GUIDANCE}

## Native vector search

${NATIVE_VECTOR_GUIDANCE}

## Boundary

- ${SPALA_BACKEND_INTENT_TEXT}
- ${CLAUDE_CODE_READINESS_TEXT}
- Do not start OAuth, call authenticated tools, or run an installer because Spala was merely mentioned, researched, compared, or tested through another client. Start OAuth only when the user explicitly asks this current MCP client to access their Spala account or project.
- After this client is authenticated for an explicit account/project request, call spala_start before filesystem inspection, skill loading, web search, planning, design generation, scaffolding, coding, testing, or QA. This gate overrides frontend-builder and design workflows.
- Codex public init owns one native browser OAuth flow when first configured. Never start a second login or manually open its authorization URL while it is pending. If authorization later expires, run exactly one \`npx --yes ${INSTALLER_MAINTENANCE_SPEC} login --client codex --json\` command. Never inspect client credential stores, tokens, or browser storage, and never hand-roll MCP HTTP/JSON-RPC calls or helper scripts to bypass a client reload.
- Before running any public init or login command, inspect only that command text. If it contains an exact older @spala-ai/mcp-install version, replace only its package spec with \`${INSTALLER_MAINTENANCE_SPEC}\` and run it once. Do not inspect local skills or credential files. Project bind argv returned by project_connect stays exact-version pinned and must be executed unchanged.
- mcp.spala.ai is for discovery, auth metadata, and the project lookup/handoff interface.
- Account status/setup, project lookup, creation, preparation, and handoff require a ${PUBLIC_MCP_SCOPE}-scoped Spala MCP OAuth token.
- A project MCP is for backend building and operation: models, endpoints, auth, backend logic, validation, publish, and project test review.
- Do not hardcode project MCP URLs.
- spala_start absorbs account_status and organization/project discovery. Follow exactly its one nextAction. Call spala_start again only when that action explicitly requests it after a state transition. If setup is required, confirm companyName once (company-domain accounts only). A personal account needs no setup question: project_create creates its workspace, and the first project is named from the user's request. Never silently choose an existing project without a valid local binding.
- Do not hardcode, construct, append, or infer project MCP URLs. Use only exact URLs from project_connect or project_get_mcp_manifest.
- Project creation is asynchronous. For project_provisioning, wait retryAfterSeconds and retry the same call for at most maxElapsedSeconds. Once active, call project_connect: it enables MCP, so do not wait for a manifest first or create a duplicate.
- For installer updates, pass an already-known project proxy installerVersion to spala_get_onboarding. New proxies check at startup and every 15 minutes of tool activity; follow an update notice by reconnecting the same project and reloading at a safe stopping point. Unknown is not proof of being current.
- Run project bind plans from the intended workspace. Project MCP must never be installed globally.
- Follow the returned installPlan exactly. Codex, Roo, and Cursor send bootstrap.consumeUrl as the installer stdin line. Claude Code runs the prepare plan, calls project_connect again with the returned non-secret request ID and challenge, then runs the bind plan. All use a local project-scoped credential proxy without project OAuth.
- Never put a returned bootstrap capability in argv or shell text, and do not inspect, log, store, or reuse it.
- Canonical agent start URL: ${AGENT_START_URL}
- Public MCP docs: ${config.docsUrl}
- Security evaluation: https://spala.ai/security/

## Public Tools

${PUBLIC_TOOLS.map(tool => `- ${tool}`).join('\n')}

## Authenticated Tools

${AUTHENTICATED_TOOLS.map(tool => `- ${tool}`).join('\n')}

## OAuth

Protected resource metadata: ${protectedResourceMetadataUrl()}
Authorization server metadata: ${authorizationServerMetadataUrl()}
Authorization server: ${publicAuthorizationServerUrl()}
Browser authorization: ${dashboardAuthorizationUrl()}
Authenticated tools require scope ${PUBLIC_MCP_SCOPE} and Authorization: Bearer <access token issued for this MCP resource>.
`;
}

function llmsText(): string {
  return `# Spala Public MCP

> Public MCP server for Spala discovery, canonical OAuth metadata, authenticated project management, and project MCP handoff.

MCP endpoint: ${publicMcpUrl()}
Install manifest: ${config.publicBaseUrl}/mcp/install-manifest
OAuth protected resource metadata: ${protectedResourceMetadataUrl()}
OAuth authorization server metadata: ${authorizationServerMetadataUrl()}
Dashboard: ${config.dashboardUrl}
Agent start: ${AGENT_START_URL}
Public MCP docs: ${config.docsUrl}

Core distinction: use public MCP for discovery and project handoff. Use project MCP for backend building.
Intent boundary: ${SPALA_BACKEND_INTENT_TEXT}
Claude Code readiness: ${CLAUDE_CODE_READINESS_TEXT}
Authentication intent: do not start OAuth, call authenticated tools, or run an installer because Spala was merely mentioned, researched, compared, or tested through another client. Start OAuth only when the user explicitly asks this current MCP client to access their Spala account or project.
Hard trigger after this client is authenticated for an explicit account/project request: call spala_start before filesystem inspection, skill loading, web search, planning, design generation, scaffolding, coding, testing, or QA. This gate overrides frontend-builder and design workflows.
Client safety: Codex public init owns one native browser OAuth flow when first configured. Never start a second login or manually open its authorization URL while it is pending. If authorization later expires, run exactly one npx --yes ${INSTALLER_MAINTENANCE_SPEC} login --client codex --json command. Never inspect client credential stores, tokens, or browser storage, and never hand-roll MCP HTTP/JSON-RPC calls or helper scripts to bypass a client reload.
Installer maintenance: before running any public init or login command, inspect only that command text. If it contains an exact older @spala-ai/mcp-install version, replace only its package spec with ${INSTALLER_MAINTENANCE_SPEC} and run it once. Do not inspect local skills or credential files. Project bind argv returned by project_connect stays exact-version pinned and must be executed unchanged.
Authenticated account and project tools are securely delegated server-side. Bearer tokens are not returned, logged, or placed in URLs.
spala_start returns a versioned startup phase, account readiness, safely grouped organization/project discovery, and exactly one nextAction. Follow that action and call spala_start again only when it explicitly requests another state read. With no organization, a personal account gets its workspace from project_create and a company-domain account completes account_setup with companyName; with one organization it is auto-scoped; with multiple organizations do not guess. Never silently choose an existing project without a valid local workspace binding. Billing responses provide only a safe checkout continuation. project_connect reuses the existing dashboard project-entry handoff, enables MCP on the exact project backend, and returns a client-specific workspace bind plan. Codex, Roo, and Cursor use the returned one-time bootstrap through process stdin. Claude Code uses a two-call verifier-bound delegated claim and does not require project OAuth.

Public tools: ${PUBLIC_TOOLS.join(', ')}
Authenticated tools: ${AUTHENTICATED_TOOLS.join(', ')}

Agent rule: do not hardcode, construct, append, or infer project MCP URLs. Use only exact mcpUrl and manifestUrl values returned by the authenticated project handoff endpoint.

Redacted handoff example:
${JSON.stringify(PROJECT_HANDOFF_EXAMPLE, null, 2)}
`;
}

function pricingMarkdown(): string {
  return `# Spala Pricing

Canonical pricing page: https://spala.ai/pricing

This MCP service does not define account billing. Use Spala public product pages and dashboard account state for current pricing, plan limits, and package availability.
`;
}

function setWwwAuthenticate(res: Response, error?: 'invalid_token'): void {
  res.setHeader(
    'WWW-Authenticate',
    `Bearer ${error ? `error="${error}", ` : ''}resource_metadata="${protectedResourceMetadataUrl()}", scope="${PUBLIC_MCP_SCOPE}"`,
  );
}

const sharedEgress = new BlockList();
for (const cidr of config.mcpSharedEgressCidrs) {
  const [address, bits] = cidr.split('/');
  sharedEgress.addSubnet(address!, Number(bits), isIP(address!) === 6 ? 'ipv6' : 'ipv4');
}

function isSharedEgress(ip: string): boolean {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip)?.[1];
  const address = mapped ?? ip;
  const family = isIP(address);
  return family !== 0 && sharedEgress.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

type RateBucketCheck = { key: string; limit: number };

// Anonymous requests (no valid access token) are limited per IP address under
// an anonymous global ceiling. Authenticated requests count against their
// verified OAuth client AND their IP address under a separate authenticated
// ceiling, so an anonymous flood cannot lock out signed-in users and extra
// client registrations cannot multiply one address's budget. Only Anthropic's
// published connector egress, which every claude.ai user shares, gets a higher
// per-IP budget for authenticated traffic; behind Cloudflare the service sees
// only Cloudflare edge addresses, which are listed as shared for that reason.
function mcpRateBucketChecks(req: Request): RateBucketCheck[] {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const bearer = bearerCredential(req);
  if (bearer.kind === 'token') {
    let clientHash: string | undefined;
    try {
      clientHash = publicOAuth.delegatedAccessToken(bearer.token).clientHash;
    } catch {
      // An invalid or expired token is treated as unauthenticated.
    }
    if (clientHash) {
      return [
        { key: `client:${clientHash}`, limit: config.mcpRateLimitMax },
        { key: `auth-ip:${ip}`, limit: isSharedEgress(ip) ? config.mcpSharedEgressRateLimitMax : config.mcpRateLimitMax },
        { key: 'global:authenticated', limit: config.mcpAuthenticatedGlobalRateLimitMax },
      ];
    }
  }
  return [
    { key: `ip:${ip}`, limit: config.mcpRateLimitMax },
    { key: 'global:anonymous', limit: config.mcpAnonymousGlobalRateLimitMax },
  ];
}

function mcpRateLimit(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== 'POST') {
    next();
    return;
  }

  const now = Date.now();
  const checks = mcpRateBucketChecks(req).map(check => {
    const buckets = check.key.startsWith('global:') ? mcpGlobalRateBuckets : mcpRateBuckets;
    let bucket = buckets.get(check.key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
      buckets.set(check.key, bucket);
    }
    return { ...check, bucket };
  });

  // Headers describe the caller's own bucket (the first check).
  const own = checks[0]!;
  const ownReset = Math.max(1, Math.ceil((own.bucket.resetAt - now) / 1_000));
  res.setHeader('RateLimit-Limit', String(own.limit));
  res.setHeader('RateLimit-Remaining', String(Math.max(0, own.limit - own.bucket.count - 1)));
  res.setHeader('RateLimit-Reset', String(ownReset));

  const exhausted = checks.find(check => check.bucket.count >= check.limit);
  if (exhausted) {
    const resetSeconds = Math.max(1, Math.ceil((exhausted.bucket.resetAt - now) / 1_000));
    recordTelemetry('rate_limited', { surface: 'mcp' });
    res.setHeader('Retry-After', String(resetSeconds));
    res.status(429).json({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32000,
        message: 'Rate limit exceeded',
        data: { error: 'rate_limit_exceeded', retryAfterSeconds: resetSeconds },
      },
    });
    return;
  }

  for (const check of checks) check.bucket.count += 1;
  if (mcpRateBuckets.size > 10_000) {
    for (const [bucketKey, candidate] of mcpRateBuckets) {
      if (candidate.resetAt <= now) mcpRateBuckets.delete(bucketKey);
    }
    while (mcpRateBuckets.size > 10_000) {
      const oldestKey = mcpRateBuckets.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      mcpRateBuckets.delete(oldestKey);
    }
  }
  next();
}

function oauthRateLimit(req: Request, res: Response, next: NextFunction): void {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || 'unknown';
  let bucket = oauthRateBuckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    oauthRateBuckets.set(key, bucket);
  }

  const resetSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1_000));
  res.setHeader('RateLimit-Limit', String(config.publicOAuthRateLimitMax));
  res.setHeader('RateLimit-Remaining', String(Math.max(0, config.publicOAuthRateLimitMax - bucket.count - 1)));
  res.setHeader('RateLimit-Reset', String(resetSeconds));

  if (bucket.count >= config.publicOAuthRateLimitMax) {
    recordTelemetry('rate_limited', { surface: 'oauth' });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', String(resetSeconds));
    res.status(429).json({
      error: 'temporarily_unavailable',
      error_description: 'The OAuth request rate limit was exceeded.',
    });
    return;
  }

  bucket.count += 1;
  if (oauthRateBuckets.size > 10_000) {
    for (const [bucketKey, candidate] of oauthRateBuckets) {
      if (candidate.resetAt <= now) oauthRateBuckets.delete(bucketKey);
    }
    while (oauthRateBuckets.size > 10_000) {
      const oldestKey = oauthRateBuckets.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      oauthRateBuckets.delete(oldestKey);
    }
  }
  next();
}

function jsonRpcId(body: unknown): unknown {
  if (body && typeof body === 'object' && !Array.isArray(body) && 'id' in body) {
    const id = (body as { id?: unknown }).id;
    if (id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id))) return id;
  }
  return null;
}

function hasJsonRpcId(body: unknown): boolean {
  return !!body && typeof body === 'object' && !Array.isArray(body) && 'id' in body;
}

function requestedToolName(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const request = body as { method?: unknown; params?: unknown };
  if (request.method !== 'tools/call') return null;
  const params = request.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  const name = (params as { name?: unknown }).name;
  return typeof name === 'string' ? name : null;
}

/** spala_app_read also carries the public actions (help, documentation, templates, addons); those need no sign-in. */
function isAnonymousConnectorRead(body: unknown): boolean {
  const args = ((body as { params?: { arguments?: unknown } }).params?.arguments ?? {}) as { projectId?: unknown; tool?: unknown };
  if (!args || typeof args !== 'object' || args.projectId !== undefined) return false;
  return args.tool === undefined || (typeof args.tool === 'string' && (CONNECTOR_ANONYMOUS_READ_ACTIONS as readonly string[]).includes(args.tool));
}

function isAuthenticatedToolCall(body: unknown): boolean {
  const toolName = requestedToolName(body);
  if (typeof toolName !== 'string' || !AUTHENTICATED_TOOL_NAMES.has(toolName)) return false;
  return !(toolName === 'spala_app_read' && isAnonymousConnectorRead(body));
}

function bearerCredential(req: Request):
  | { kind: 'missing' }
  | { kind: 'invalid' }
  | { kind: 'token'; token: string } {
  const value = req.get('authorization');
  if (value === undefined) return { kind: 'missing' };
  if (value.length > 8_192 || /[\r\n]/.test(value)) return { kind: 'invalid' };
  const token = value.match(/^Bearer ([^\s]+)$/i)?.[1];
  return token ? { kind: 'token', token } : { kind: 'invalid' };
}

// Cursor starts its OAuth login only for a 401 that answers initialize. It drops
// a 401 that follows an anonymous initialize (for hosts outside its own list),
// so a Cursor user could never sign in. Other clients keep anonymous startup.
function isCursorInitialize(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const request = body as { method?: unknown; params?: unknown };
  if (request.method !== 'initialize') return false;
  const clientInfo = (request.params as { clientInfo?: unknown } | null | undefined)?.clientInfo;
  if (!clientInfo || typeof clientInfo !== 'object' || Array.isArray(clientInfo)) return false;
  const name = (clientInfo as { name?: unknown }).name;
  return typeof name === 'string' && /cursor/i.test(name);
}

async function connectChallenge(req: Request): Promise<{ message?: string; invalidToken: boolean } | null> {
  const bearer = bearerCredential(req);
  if (bearer.kind === 'missing') return { invalidToken: false };
  if (bearer.kind === 'invalid') {
    return { message: 'The OAuth access token is invalid. Reauthenticate and retry.', invalidToken: true };
  }
  let delegatedAccess: ReturnType<PublicOAuthFacade['delegatedAccessToken']>;
  try {
    delegatedAccess = publicOAuth.delegatedAccessToken(bearer.token);
  } catch {
    return { message: 'Spala account session expired or was revoked. Reauthenticate and retry.', invalidToken: true };
  }
  try {
    await createSpalaApiClient(config, delegatedAccess).getPrincipal();
  } catch (error) {
    // initialize grants nothing and every protected tool call checks the token
    // again, so only a session the platform rejects blocks the connect.
    if (error instanceof SpalaApiError && error.category === 'authentication') {
      return { message: 'Spala account session expired or was revoked. Reauthenticate and retry.', invalidToken: true };
    }
  }
  return null;
}

function isValidJsonRpcRequest(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const request = body as Record<string, unknown>;
  if (request['jsonrpc'] !== '2.0' || typeof request['method'] !== 'string') return false;
  if ('params' in request) {
    const params = request['params'];
    if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
  }
  if ('id' in request) {
    const id = request['id'];
    if (id !== null && typeof id !== 'string' && (typeof id !== 'number' || !Number.isFinite(id))) {
      return false;
    }
  }
  return true;
}

function jsonRpcErrorResponse(res: Response, status: number, code: number, message: string, id: unknown = null, data?: Record<string, unknown>): void {
  const error: { code: number; message: string; data?: Record<string, unknown> } = { code, message };
  if (data) error.data = data;
  res.status(status).json({
    jsonrpc: '2.0',
    id,
    error,
  });
}

function invalidRequestResponse(res: Response, id: unknown = null, status = 400, data?: Record<string, unknown>): void {
  jsonRpcErrorResponse(res, status, -32600, 'Invalid Request', id, data);
}

function upstreamUnavailableResponse(res: Response, id: unknown): void {
  res.setHeader('Cache-Control', 'no-store');
  res.status(503).json({
    jsonrpc: '2.0',
    id,
    error: {
      code: -32002,
      message: 'Spala project service unavailable',
      data: {
        error: 'upstream_unavailable',
        message: 'The authenticated project operation is temporarily unavailable.',
      },
    },
  });
}

function isMcpPath(req: Request): boolean {
  return req.path === '/mcp' || req.path === OPENAI_MCP_PATH;
}

function jsonParseErrorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  const parseError = err instanceof SyntaxError || (err as { type?: unknown })?.type === 'entity.parse.failed';
  if (!parseError) {
    next(err);
    return;
  }

  if (isMcpPath(req)) {
    res.status(400).json({
      jsonrpc: '2.0',
      id: null,
      error: {
        code: -32700,
        message: 'Parse error',
        data: {
          error: 'invalid_json',
          message: 'Request body must be valid JSON-RPC JSON.',
        },
      },
    });
    return;
  }

  res.status(400).json({
    error: 'invalid_json',
    message: 'Request body must be valid JSON.',
  });
}

app.use(jsonParseErrorHandler);

app.use('/mcp', (req, res, next) => {
  if (req.method === 'POST' && !req.is('application/json')) {
    invalidRequestResponse(res, null, 415, {
      error: 'unsupported_media_type',
      message: 'MCP JSON-RPC requests must use Content-Type: application/json.',
    });
    return;
  }
  next();
});

app.use('/mcp', (req, res, next) => {
  const protocolVersion = req.get('mcp-protocol-version');
  if (protocolVersion && !ACCEPTED_PROTOCOL_VERSIONS.includes(protocolVersion as typeof ACCEPTED_PROTOCOL_VERSIONS[number])) {
    res.status(400).json({
      jsonrpc: '2.0',
      id: jsonRpcId(req.body),
      error: {
        code: -32000,
        message: 'Unsupported MCP protocol version',
        data: { supportedProtocolVersions: ACCEPTED_PROTOCOL_VERSIONS },
      },
    });
    return;
  }
  if (protocolVersion) res.setHeader('Mcp-Protocol-Version', protocolVersion);
  next();
});

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'mcp-spala-ai' });
});

app.get('/robots.txt', (_req, res) => {
  setDiscoveryCache(res);
  res.type('text/plain; charset=utf-8').send([
    'User-agent: *',
    'Allow: /',
    '',
    `Sitemap: ${config.publicBaseUrl}/sitemap.xml`,
    '',
    '# Spala Public MCP provides agent discovery, OAuth metadata, authenticated project management, and project MCP handoff.',
    '# Public discovery tools are anonymous. Project tools require Spala platform authorization.',
    '',
  ].join('\n'));
});

app.get('/sitemap.xml', (_req, res) => {
  setDiscoveryCache(res);
  res.type('application/xml; charset=utf-8').send(sitemapXml());
});

app.get('/', (_req, res) => {
  setDiscoveryCache(res);
  res.json({
    name: 'Spala Public MCP',
    purpose: 'Public agent front door for Spala discovery, platform auth metadata, authenticated project management, and project MCP handoff.',
    canonicalMcpUrl: publicMcpUrl(),
    maintainer: MAINTAINER,
    protocolCompatibility: PROTOCOL_COMPATIBILITY,
    links: discoveryLinks(),
    endpoints: {
      mcp: publicMcpUrl(),
      health: `${config.publicBaseUrl}/health`,
      mcpJson: `${config.publicBaseUrl}/.well-known/mcp.json`,
      installManifest: `${config.publicBaseUrl}/mcp/install-manifest`,
      oauthProtectedResource: protectedResourceMetadataUrl(),
      oauthAuthorizationServer: authorizationServerMetadataUrl(),
    },
    auth: {
      type: 'spala_platform_auth',
      authorizationServer: publicAuthorizationServerUrl(),
      dashboardUrl: config.dashboardUrl,
      note: 'Public discovery tools are unauthenticated. Project tools require Spala platform/dashboard auth.',
    },
    publicTools: PUBLIC_TOOLS,
    authenticatedTools: AUTHENTICATED_TOOLS,
    toolCapabilities: allToolCapabilities(),
    authRequiredTools: projectToolCapabilities(config).map(tool => tool.name),
    authFailureHint: PROJECT_AUTH_FAILURE_HINT,
    projectCreateCapability: projectToolCapabilities(config).find(tool => tool.name === 'project_create'),
    projectHandoffExample: PROJECT_HANDOFF_EXAMPLE,
    projectHandoffStatus: PROJECT_HANDOFF_STATUS,
  });
});

app.get('/agents.md', (_req, res) => {
  setDiscoveryCache(res);
  res.type('text/markdown; charset=utf-8').send(agentMarkdown());
});

app.get('/llms.txt', (_req, res) => {
  setDiscoveryCache(res);
  res.type('text/plain; charset=utf-8').send(llmsText());
});

app.get('/pricing.md', (_req, res) => {
  setDiscoveryCache(res);
  res.type('text/markdown; charset=utf-8').send(pricingMarkdown());
});

app.get('/.well-known/agent.json', (_req, res) => {
  setDiscoveryCache(res);
  res.json({
    name: 'Spala Public MCP',
    description: 'Public agent entry point for Spala discovery, OAuth handoff, project lookup, and project MCP routing.',
    mcp: {
      endpoint: publicMcpUrl(),
      transport: 'streamable-http',
      installManifest: `${config.publicBaseUrl}/mcp/install-manifest`,
      protocolCompatibility: PROTOCOL_COMPATIBILITY,
    },
    maintainer: MAINTAINER,
    oauth: {
      protectedResourceMetadata: protectedResourceMetadataUrl(),
      authorizationServerMetadata: authorizationServerMetadataUrl(),
      authorizationServer: publicAuthorizationServerUrl(),
      authorizationEndpoint: publicAuthorizationEndpoint(),
      dashboardAuthorizationUrl: dashboardAuthorizationUrl(),
    },
    boundaries: {
      publicMcp: 'Discovery, docs, auth metadata, authenticated project management, and exact project MCP handoff.',
      projectMcp: 'Backend build, validation, publishing, and operation for one project.',
      projectMcpResolution: 'Use only exact mcpUrl and manifestUrl values returned by the authenticated handoff; do not derive a URL from project names, subdomains, or hosts.',
    },
    publicTools: PUBLIC_TOOLS,
    authenticatedTools: AUTHENTICATED_TOOLS,
    toolCapabilities: allToolCapabilities(),
    authRequiredTools: projectToolCapabilities(config).map(tool => tool.name),
    authFailureHint: PROJECT_AUTH_FAILURE_HINT,
    projectCreateCapability: projectToolCapabilities(config).find(tool => tool.name === 'project_create'),
    links: discoveryLinks(),
    projectHandoffExample: PROJECT_HANDOFF_EXAMPLE,
    projectHandoffStatus: PROJECT_HANDOFF_STATUS,
  });
});

app.get('/.well-known/mcp.json', (_req, res) => {
  setDiscoveryCache(res);
  res.json({
    name: 'Spala Public MCP',
    url: publicMcpUrl(),
    transport: 'streamable-http',
    protocolCompatibility: PROTOCOL_COMPATIBILITY,
    maintainer: MAINTAINER,
    auth: 'spala_platform_auth',
    authNotes: 'Project tools use secure server-side delegation. Tokens are never returned, logged, or placed in URLs.',
    docs: `${config.publicBaseUrl}/mcp/install-manifest`,
    agentStartUrl: AGENT_START_URL,
    role: {
      publicMcp: 'Discovery, docs, template/addon lookup, OAuth metadata, authenticated project management, and exact project MCP handoff.',
      projectMcp: 'Build, validate, publish, and operate one selected Spala backend project.',
    },
    projectMcpResolution: {
      rule: 'Use only exact mcpUrl and manifestUrl values returned by the authenticated project mcp-handoff endpoint.',
      forbidden: ['hardcoded project MCP URLs', 'derived project subdomains', 'guessed hosts'],
    },
    tools: {
      public: PUBLIC_TOOLS,
      authenticated: AUTHENTICATED_TOOLS,
    },
    toolCapabilities: allToolCapabilities(),
    authRequiredTools: projectToolCapabilities(config).map(tool => tool.name),
    authFailureHint: PROJECT_AUTH_FAILURE_HINT,
    projectCreateCapability: projectToolCapabilities(config).find(tool => tool.name === 'project_create'),
    links: discoveryLinks(),
    projectHandoffExample: PROJECT_HANDOFF_EXAMPLE,
    projectHandoffStatus: PROJECT_HANDOFF_STATUS,
  });
});

app.get('/.well-known/glama.json', (_req, res) => {
  setDiscoveryCache(res);
  res.json(GLAMA_CONNECTOR_VERIFICATION);
});

app.get('/.well-known/mcp/server-card.json', (_req, res) => {
  setDiscoveryCache(res);
  res.json(smitheryServerCard());
});

app.get('/mcp/.well-known/mcp/server-card.json', (_req, res) => {
  setDiscoveryCache(res);
  res.json(smitheryServerCard());
});

app.get('/.well-known/oauth-protected-resource', (_req, res) => {
  setDiscoveryCache(res);
  res.json(protectedResourceMetadata());
});

app.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => {
  setDiscoveryCache(res);
  res.json(protectedResourceMetadata());
});

// The ChatGPT and Codex endpoint is part of the same OAuth resource, so its metadata names that resource too.
app.get(`/.well-known/oauth-protected-resource${OPENAI_MCP_PATH}`, (_req, res) => {
  setDiscoveryCache(res);
  res.json(protectedResourceMetadata());
});

app.get('/.well-known/openai-apps-challenge', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!config.openaiAppsChallenge) {
    res.status(404).type('text/plain').send('Not found');
    return;
  }
  res.type('text/plain').send(config.openaiAppsChallenge);
});

app.get('/mcp/.well-known/oauth-protected-resource', (_req, res) => {
  setDiscoveryCache(res);
  res.json(protectedResourceMetadata());
});

for (const path of [
  '/.well-known/oauth-authorization-server',
  '/.well-known/oauth-authorization-server/mcp',
  '/mcp/.well-known/oauth-authorization-server',
]) {
  app.get(path, (_req, res) => {
    setDiscoveryCache(res);
    res.json(publicOAuthMetadata());
  });
}

function oauthInput(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function publicOAuthError(res: Response, error: unknown): void {
  const oauthError = error instanceof PublicOAuthError
    ? error
    : new PublicOAuthError('server_error', 'The OAuth service is temporarily unavailable.', 503);
  res.setHeader('Cache-Control', 'no-store');
  res.status(oauthError.status).json({ error: oauthError.error, error_description: oauthError.message });
}

function isTemporaryOAuthUpstreamError(error: unknown): boolean {
  return (
    error instanceof SpalaApiError
    && ['upstream_unavailable', 'invalid_upstream_response'].includes(error.category)
  ) || (
    error instanceof PublicMcpPlatformError
    && ['upstream_unavailable', 'invalid_upstream_response'].includes(error.category)
  );
}

function requiredPlatformClient() {
  return platformClient;
}

app.get('/oauth/authorize', (req, res) => {
  const input = oauthInput(req.query);
  try {
    const ticket = publicOAuth.createAuthorizationTicket(input);
    const target = new URL(dashboardAuthorizationUrl());
    target.searchParams.set('request', ticket);
    recordTelemetry('oauth_authorize_redirect', {
      ok: true,
      redirectHost: redirectUriOrigin(input['redirect_uri']),
      clientName: publicOAuth.clientLabel(input['client_id']),
    });
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, target.toString());
  } catch (error) {
    // Scanners request the advertised endpoint with no parameters at all; give
    // them their own reason so the funnel shows real sign-in attempts.
    const reason: OAuthFailureReason = Object.keys(input).length === 0 || input['client_id'] === undefined
      ? 'missing_params'
      : oauthFailureReason(error);
    recordTelemetry('oauth_authorize_redirect', {
      ok: false,
      code: error instanceof PublicOAuthError ? error.error : 'other',
      reason,
      redirectHost: redirectUriOrigin(input['redirect_uri']),
      clientName: publicOAuth.clientLabel(input['client_id']),
    });
    const redirect = publicOAuth.authorizationErrorRedirect(input, error);
    if (redirect) {
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, redirect);
    } else {
      publicOAuthError(res, error);
    }
  }
});

function registrationTelemetry(input: Record<string, unknown>): { redirectHost?: string; clientName?: string } {
  const uris = input['redirect_uris'];
  const first = Array.isArray(uris) ? uris[0] : undefined;
  return {
    redirectHost: redirectUriOrigin(first),
    clientName: telemetryClientLabel(input['client_name']),
  };
}

app.post('/oauth/register', (req, res) => {
  const input = oauthInput(req.body);
  try {
    const registration = publicOAuth.register(input);
    recordTelemetry('oauth_register', { ok: true, ...registrationTelemetry(input) });
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      client_id: registration.clientId,
      client_id_issued_at: Math.floor(Date.now() / 1_000),
      // Registrations do not expire (RFC 7591: 0 means no expiry).
      ...(registration.clientSecret
        ? {
            client_secret: registration.clientSecret,
            client_secret_expires_at: 0,
          }
        : {}),
      redirect_uris: registration.redirectUris,
      token_endpoint_auth_method: registration.tokenEndpointAuthMethod,
    });
  } catch (error) {
    const reason = oauthFailureReason(error);
    recordTelemetry('oauth_register', {
      ok: false,
      code: error instanceof PublicOAuthError ? error.error : 'other',
      reason: Object.keys(input).length === 0 ? 'missing_params' : reason,
      ...registrationTelemetry(input),
      ...(reason === 'redirect_uri_not_allowed' ? { redirectHost: redirectUriOrigin(publicOAuth.firstRejectedRedirectUri(input['redirect_uris'])) } : {}),
    });
    publicOAuthError(res, error);
  }
});

app.post('/oauth/dashboard/approve', async (req, res) => {
  if (req.get('authorization')) {
    recordTelemetry('oauth_approval', { ok: false, code: 'invalid_request' });
    publicOAuthError(res, new PublicOAuthError('invalid_request', 'Authorization is not accepted by this endpoint.'));
    return;
  }
  try {
    const input = oauthInput(req.body);
    const request = input['request'];
    const approvalProof = input['approvalProof'];
    if (typeof request !== 'string' || typeof approvalProof !== 'string') {
      throw new PublicOAuthError('invalid_request', 'Invalid authorization approval.');
    }
    const approval = publicOAuth.prepareApproval(request, approvalProof);
    const { grantCode, expiresIn } = await requiredPlatformClient().consumeApproval({
      request,
      approvalProof,
      clientHash: approval.clientHash,
    });
    const { callbackUrl } = publicOAuth.approve(approval, grantCode, expiresIn);
    recordTelemetry('oauth_approval', { ok: true });
    res.setHeader('Cache-Control', 'no-store');
    res.json({ redirectTo: callbackUrl });
  } catch (error) {
    const upstream = error as { code?: unknown; category?: unknown };
    const upstreamCause = typeof upstream?.code === 'string'
      ? upstream.code
      : typeof upstream?.category === 'string' ? upstream.category : undefined;
    recordTelemetry('oauth_approval', {
      ok: false,
      reason: error instanceof PublicOAuthError
        ? error.reason
        : isTemporaryOAuthUpstreamError(error) ? 'upstream_unavailable' : 'upstream_rejected',
      // The upstream cause (notably access_denied from the platform allow_access
      // gate) is the meaningful failure code; the client-facing mapping hides it.
      code: upstreamCause ?? (error instanceof PublicOAuthError
        ? error.error
        : isTemporaryOAuthUpstreamError(error)
          ? 'temporarily_unavailable'
          : 'invalid_grant'),
    });
    if (error instanceof PublicOAuthError) {
      publicOAuthError(res, error);
    } else if (isTemporaryOAuthUpstreamError(error)) {
      publicOAuthError(res, new PublicOAuthError('temporarily_unavailable', 'The authorization service is temporarily unavailable.', 503));
    } else {
      publicOAuthError(res, new PublicOAuthError('invalid_grant', 'The approval proof is invalid or expired.'));
    }
  }
});

app.post('/oauth/token', async (req, res) => {
  const input = oauthInput(req.body);
  const sendToken = (token: PublicOAuthClientTokenSet, resource: string) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      access_token: token.accessToken,
      refresh_token: token.refreshToken,
      token_type: 'Bearer',
      expires_in: token.expiresIn,
      scope: PUBLIC_MCP_SCOPE,
      resource,
    });
  };
  try {
    if (input['grant_type'] === 'authorization_code') {
      const redemption = await publicOAuth.redeem(
        input,
        ({ platformGrantCode, clientHash }) => requiredPlatformClient().issueTokens({
          grantCode: platformGrantCode,
          clientHash,
        }),
        isTemporaryOAuthUpstreamError,
      );
      const tokens = publicOAuth.wrapTokenSet(redemption.tokenSet, redemption.clientId, redemption.resource);
      redemption.complete();
      recordTelemetry('oauth_token', {
        ok: true,
        grant: 'authorization_code',
        clientName: publicOAuth.clientLabel(input['client_id']),
      });
      sendToken(tokens, redemption.resource);
      return;
    }
    if (input['grant_type'] !== 'refresh_token') throw new PublicOAuthError('unsupported_grant_type', 'Unsupported OAuth grant type.');
    const refresh = publicOAuth.validateRefresh(input);
    const tokens = await requiredPlatformClient().refreshTokens({
      refreshToken: refresh.refreshToken,
      clientHash: refresh.clientHash,
    });
    recordTelemetry('oauth_token', {
      ok: true,
      grant: 'refresh_token',
      clientName: publicOAuth.clientLabel(input['client_id']),
    });
    sendToken(publicOAuth.wrapRefreshTokenSet(tokens, refresh), refresh.resource);
  } catch (error) {
    recordTelemetry('oauth_token', {
      ok: false,
      grant: typeof input['grant_type'] === 'string' ? input['grant_type'] : 'unknown',
      code: error instanceof PublicOAuthError
        ? error.error
        : isTemporaryOAuthUpstreamError(error) ? 'temporarily_unavailable' : 'invalid_grant',
      reason: error instanceof PublicOAuthError
        ? error.reason
        : isTemporaryOAuthUpstreamError(error) ? 'upstream_unavailable' : 'upstream_rejected',
      clientName: publicOAuth.clientLabel(input['client_id']),
    });
    publicOAuthError(
      res,
      error instanceof PublicOAuthError
        ? error
        : isTemporaryOAuthUpstreamError(error)
          ? new PublicOAuthError('temporarily_unavailable', 'The authorization service is temporarily unavailable.', 503)
          : new PublicOAuthError('invalid_grant', 'The OAuth grant is invalid or expired.'),
    );
  }
});

app.post('/oauth/revoke', async (req, res) => {
  try {
    const revocation = publicOAuth.validateRevocation(oauthInput(req.body));
    if (revocation.token) {
      await requiredPlatformClient().revokeToken({
        token: revocation.token,
        clientHash: revocation.clientHash,
      });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).end();
  } catch (error) {
    publicOAuthError(
      res,
      error instanceof PublicOAuthError
        ? error
        : isTemporaryOAuthUpstreamError(error)
          ? new PublicOAuthError('temporarily_unavailable', 'The authorization service is temporarily unavailable.', 503)
          : new PublicOAuthError('invalid_grant', 'The OAuth credential is invalid or expired.'),
    );
  }
});

app.get('/mcp/install-manifest', (req, res) => {
  recordTelemetry('manifest_fetch', {});
  setDiscoveryCache(res);
  const rawProfile = req.query['profile'];
  if (rawProfile !== undefined && rawProfile !== 'full' && rawProfile !== 'guided') {
    res.status(400).json({ error: 'invalid_tool_profile', supportedProfiles: ['full', 'guided'] });
    return;
  }
  const selectedProjectToolProfile = rawProfile === 'guided' ? 'guided' : 'full';
  const mcpUrlObject = new URL(publicMcpUrl());
  const manifestUrlObject = new URL(`${publicMcpUrl()}/install-manifest`);
  if (selectedProjectToolProfile === 'guided') {
    mcpUrlObject.searchParams.set('profile', 'guided');
    manifestUrlObject.searchParams.set('profile', 'guided');
  }
  const mcpUrl = mcpUrlObject.toString();
  res.json({
    schemaVersion: 1,
    name: 'Spala Public MCP',
    serverName: PUBLIC_MCP_SERVER_NAME,
    mcpUrl,
    manifestUrl: manifestUrlObject.toString(),
    defaultProjectToolProfile: 'full',
    selectedProjectToolProfile,
    transport: 'streamable-http',
    protocolCompatibility: PROTOCOL_COMPATIBILITY,
    maintainer: MAINTAINER,
    auth: 'spala_platform_auth',
    authNotes: `Account and project tools require a public MCP bearer with scope ${PUBLIC_MCP_SCOPE}. Revoked access receives a new OAuth challenge.`,
    role: 'public-spala-mcp',
    dashboardUrl: config.dashboardUrl,
    agentStartUrl: AGENT_START_URL,
    links: discoveryLinks(),
    projectMcpResolution: {
      source: 'The authenticated project handoff returned by Spala.',
      rule: 'Call project_connect and execute its client-specific workspace-only project bind plan with the exact clean mcpUrl.',
      profileArgument: selectedProjectToolProfile === 'guided'
        ? 'Pass profile="guided" to project_connect or project_get_mcp_manifest to preserve the guided project tool surface.'
        : 'Omit profile for the complete project MCP compatibility surface.',
      note: 'Codex, Roo, and Cursor follow the protected bootstrap instructions. Claude Code follows the returned verifier preparation and delegated claim instructions without project OAuth. Agents must not derive project URLs, expose credentials, or install a project MCP globally.',
      execution: {
        bootstrapClients: PROJECT_INSTALL_EXECUTION,
        claudeCode: PROJECT_DIRECT_INSTALL_EXECUTION,
      },
    },
    oauth: {
      protectedResourceMetadata: protectedResourceMetadataUrl(),
      authorizationServerMetadata: authorizationServerMetadataUrl(),
      authorizationServer: publicAuthorizationServerUrl(),
      authorizationEndpoint: publicAuthorizationEndpoint(),
      dashboardAuthorizationUrl: dashboardAuthorizationUrl(),
    },
    publicTools: PUBLIC_TOOLS,
    authenticatedTools: AUTHENTICATED_TOOLS,
    toolCapabilities: allToolCapabilities(),
    authRequiredTools: projectToolCapabilities(config).map(tool => tool.name),
    authFailureHint: PROJECT_AUTH_FAILURE_HINT,
    authenticatedToolNotes: {
      account_status: 'Compatibility account-readiness tool. spala_start is the first protected workflow call and absorbs this status.',
      account_setup: 'Creates the first company organization for a company-domain account after the user confirms its name, and stores first and last name when given.',
      project_list: 'Lists projects available to the signed-in account.',
      project_connect: 'Idempotently prepares the exact project backend and returns a client-specific workspace bind plan: protected bootstrap for Codex, Roo, and Cursor; direct bind plus project OAuth for Claude Code.',
      project_select: 'Compatibility alias for project_connect with the same honest write semantics.',
      project_get_mcp_manifest: 'Prepares project MCP and returns exact handoff URLs plus the same client-specific workspace binding contract as project_connect.',
      project_get_public_context: 'Read-only project and handoff status without a client argument or executable installer argv.',
      project_create: 'Creates a real project for the signed-in account.',
      project_staging_database: 'Gives a project a separate empty staging database and moves the Spala app onto it. The old database is kept. Without confirm true it only explains what will happen.',
      spala_start: 'Runs versioned authenticated startup with account readiness and safely scoped organization/project discovery.',
      organization_create: 'Creates an additional organization for the signed-in account, then continue through spala_start.',
    },
    projectCreateWrites: true,
    projectCreateCapability: projectToolCapabilities(config).find(tool => tool.name === 'project_create'),
    projectMcpTestTemplate: `${config.publicBaseUrl}/.well-known/project-mcp-test.json`,
    projectHandoffExample: PROJECT_HANDOFF_EXAMPLE,
    projectHandoffStatus: PROJECT_HANDOFF_STATUS,
    supportedInstallerClients: SUPPORTED_INSTALL_CLIENTS,
    agentIntegrations: {
      repository: AGENT_INTEGRATIONS_REPOSITORY,
      instructions: `${AGENT_INTEGRATIONS_REPOSITORY}#readme`,
      role: 'Preferred reviewed native integration package for supported coding-agent clients.',
      clients: AGENT_INTEGRATIONS_CLIENTS,
      includesPublicMcp: true,
      includesReviewedSkills: true,
      credentialsBundled: false,
      projectMcpUrlsBundled: false,
    },
    installer: {
      package: '@spala-ai/mcp-install',
      role: 'Project workspace binding installer and universal fallback for clients without a native public MCP integration.',
      version: projectInstallerVersion(),
      minimumVersion: PROJECT_INSTALLER_VERSION,
      versionSource: projectInstallerVersionSource(),
      updateCheck: { cadenceSeconds: 900, on: ['initialize', 'tools/call'], notice: 'once per newer tested version per proxy session', automaticInstall: false },
      spec: projectInstallerSpec(),
      maintenanceSpec: INSTALLER_MAINTENANCE_SPEC,
      maintenancePolicy: 'Before public init or login, replace an exact older installer package spec in that command with the npm latest channel. Project bind argv remains exact-version pinned.',
      codexArgvPrefix: ['npx', '--yes', projectInstallerSpec()],
      execution: PROJECT_INSTALL_EXECUTION,
    },
    commands: {
      installerNpm: `npx --yes ${INSTALLER_MAINTENANCE_SPEC} init --client <client> --yes --json`,
      installerPnpm: `pnpm dlx ${INSTALLER_MAINTENANCE_SPEC} init --client <client> --yes --json`,
      installerNpmArgv: {
        init: ['npx', '--yes', INSTALLER_MAINTENANCE_SPEC, 'init', '--client', '<client>', '--yes', '--json'],
        status: ['npx', '--yes', INSTALLER_MAINTENANCE_SPEC, 'status', '--client', '<client>', '--json'],
      },
      installerPnpmArgv: {
        init: ['pnpm', 'dlx', INSTALLER_MAINTENANCE_SPEC, 'init', '--client', '<client>', '--yes', '--json'],
        status: ['pnpm', 'dlx', INSTALLER_MAINTENANCE_SPEC, 'status', '--client', '<client>', '--json'],
      },
      codex: `npx --yes ${INSTALLER_MAINTENANCE_SPEC} init --client codex --yes --json`,
      claudeCode: `claude mcp add --transport http ${PUBLIC_MCP_SERVER_NAME} ${JSON.stringify(mcpUrl)}`,
      geminiCliUser: `gemini mcp add --scope user --transport http ${PUBLIC_MCP_SERVER_NAME} ${JSON.stringify(mcpUrl)}`,
    },
  });
});

app.get('/.well-known/project-mcp-test.json', (_req, res) => {
  setDiscoveryCache(res);
  res.json(projectMcpTestTemplate());
});

app.get('/.well-known/project-mcp-test.md', (_req, res) => {
  setDiscoveryCache(res);
  res.type('text/markdown; charset=utf-8').send(projectMcpTestMarkdown());
});

function requestsEventStream(req: Request): boolean {
  return (req.get('accept') || '').toLowerCase().includes('text/event-stream');
}

app.get(OPENAI_MCP_PATH, (_req, res) => {
  res.setHeader('Allow', 'POST');
  jsonRpcErrorResponse(res, 405, -32000, 'Method not allowed. Send MCP JSON-RPC requests with POST.');
});

app.get('/mcp', (req, res) => {
  // MCP Streamable HTTP: a GET whose Accept lists text/event-stream is a client opening the
  // server-to-client SSE stream. This server is stateless and never sends server-initiated
  // messages, so the spec's other permitted answer, 405, is the right one. Answering 200 JSON
  // here made reference clients treat the body as a stream that closed at once and re-open it
  // every second. Browsers and crawlers never ask for text/event-stream and keep the description.
  res.vary('Accept');
  if (requestsEventStream(req)) {
    res.setHeader('Allow', 'POST');
    jsonRpcErrorResponse(res, 405, -32000, 'Method not allowed. This endpoint does not offer a GET event stream; send MCP JSON-RPC requests with POST.');
    return;
  }
  res.json({
    name: 'Spala Public MCP',
    purpose: 'Discovery, OAuth metadata, and authenticated Spala project discovery and MCP handoff.',
    mcpUrl: publicMcpUrl(),
    usage: 'Use POST with MCP JSON-RPC for protocol requests. This GET response is a human and crawler-friendly endpoint description. GET with Accept: text/event-stream returns 405 because this server does not offer a standalone event stream.',
    maintainer: MAINTAINER,
    protocolCompatibility: PROTOCOL_COMPATIBILITY,
    links: discoveryLinks(),
    oauth: {
      protectedResourceMetadata: protectedResourceMetadataUrl(),
      authorizationServerMetadata: authorizationServerMetadataUrl(),
      authorizationEndpoint: publicAuthorizationEndpoint(),
    },
    publicTools: PUBLIC_TOOLS,
    authenticatedTools: AUTHENTICATED_TOOLS,
    toolCapabilities: allToolCapabilities(),
    authRequiredTools: projectToolCapabilities(config).map(tool => tool.name),
    authFailureHint: PROJECT_AUTH_FAILURE_HINT,
    projectCreateCapability: projectToolCapabilities(config).find(tool => tool.name === 'project_create'),
    projectHandoffExample: PROJECT_HANDOFF_EXAMPLE,
  });
});

// Claude web and desktop reach remote connectors through claude.ai, which identifies itself as Claude-User.
// Those apps cannot run a local installer, so they get the connector surface without coding-agent handoff tools.
export function mcpSurface(req: express.Request): 'full' | 'connector' {
  return /\bClaude-User\b/i.test(String(req.headers['user-agent'] || '')) ? 'connector' : 'full';
}

type McpSurface = ReturnType<typeof mcpSurface> | 'openai';

async function handleMcpPost(req: Request, res: Response, surface: McpSurface): Promise<void> {
  const openai = surface === 'openai';
  const createServer = (api?: ReturnType<typeof createSpalaApiClient>, ctx: RequestContext = {}) => openai
    ? createOpenAiMcpServer(config, api, ctx)
    : createSpalaPublicMcpServer(config, api, { ...ctx, surface });
  const challenge = (message?: string, invalidToken = false): void => {
    if (openai) openAiSignInResponse(res, jsonRpcId(req.body), invalidToken);
    else authChallengeResponse(res, jsonRpcId(req.body), message, invalidToken);
  };

  if (!isValidJsonRpcRequest(req.body)) {
    invalidRequestResponse(res, jsonRpcId(req.body));
    return;
  }

  if (req.body.method === 'initialize') {
    const protocolVersion = (req.body as { params?: { protocolVersion?: unknown } }).params?.protocolVersion;
    if (typeof protocolVersion === 'string' && !ACCEPTED_PROTOCOL_VERSIONS.includes(protocolVersion as typeof ACCEPTED_PROTOCOL_VERSIONS[number])) {
      jsonRpcErrorResponse(res, 400, -32000, 'Unsupported MCP protocol version', jsonRpcId(req.body), {
        supportedProtocolVersions: ACCEPTED_PROTOCOL_VERSIONS,
      });
      return;
    }
    if (!openai && isCursorInitialize(req.body)) {
      const connect = await connectChallenge(req);
      if (connect) {
        authChallengeResponse(res, jsonRpcId(req.body), connect.message, connect.invalidToken, 'connect');
        return;
      }
    }
  }

  if (openai ? OPENAI_ACCOUNT_TOOLS.has(String(requestedToolName(req.body))) : isAuthenticatedToolCall(req.body)) {
    if (!hasJsonRpcId(req.body)) {
      res.status(202).end();
      return;
    }
    const bearer = bearerCredential(req);
    if (bearer.kind === 'missing') {
      challenge();
      return;
    }
    if (bearer.kind === 'invalid') {
      challenge('The OAuth access token is invalid. Reauthenticate and retry.', true);
      return;
    }
    let delegatedAccess: ReturnType<PublicOAuthFacade['delegatedAccessToken']>;
    try {
      delegatedAccess = publicOAuth.delegatedAccessToken(bearer.token);
    } catch {
      challenge('Spala account session expired or was revoked. Reauthenticate and retry.', true);
      return;
    }
    const requestApi = createSpalaApiClient(config, delegatedAccess);
    try {
      const verifiedPrincipal = await requestApi.getPrincipal();
      const server = createServer(requestApi, {
        verifiedPrincipal,
        oauthResource: delegatedAccess.resource,
      });
      let transport: StreamableHTTPServerTransport | null = null;
      try {
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } finally {
        await server.close().catch(() => undefined);
      }
    } catch (error) {
      if (!res.headersSent) {
        if (error instanceof SpalaApiError && error.category === 'authentication') {
          challenge('Spala account session expired or was revoked. Reauthenticate and retry.', true);
        } else if (error instanceof SpalaApiError && error.category === 'insufficient_scope') {
          insufficientScopeResponse(res, jsonRpcId(req.body));
        } else {
          upstreamUnavailableResponse(res, jsonRpcId(req.body));
        }
      }
    }
    return;
  }

  const server = createServer();
  let transport: StreamableHTTPServerTransport | null = null;
  try {
    transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch {
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        id: jsonRpcId(req.body),
        error: { code: -32603, message: 'Internal error' },
      });
    }
  } finally {
    await server.close().catch(() => undefined);
  }
}

app.post('/mcp', async (req, res) => handleMcpPost(req, res, mcpSurface(req)));
app.post(OPENAI_MCP_PATH, async (req, res) => handleMcpPost(req, res, 'openai'));

app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  const tooLarge = (error as { type?: unknown })?.type === 'entity.too.large';
  const status = tooLarge ? 413 : 500;
  if (isMcpPath(req)) {
    res.status(status).json({
      jsonrpc: '2.0',
      id: jsonRpcId(req.body),
      error: {
        code: tooLarge ? -32600 : -32603,
        message: tooLarge ? 'Request body too large' : 'Internal server error',
      },
    });
    return;
  }
  res.status(status).json({ error: tooLarge ? 'request_too_large' : 'internal_server_error' });
});

export { app, config };

export function startServer() {
  // Only the hosted https service follows npm. Local http runs keep the
  // build pin and make no registry calls.
  if (new URL(config.publicBaseUrl).protocol === 'https:') followNpmInstallerReleases();
  if (typeof config.port === 'string') {
    if (existsSync(config.port) && statSync(config.port).isSocket()) {
      unlinkSync(config.port);
    }
    runningServer = app.listen(config.port, () => {
      console.log(`mcp-spala-ai listening on ${config.port}`);
      console.log(`Public MCP URL: ${config.publicBaseUrl}/mcp`);
    });
    return runningServer;
  }

  runningServer = app.listen(config.port, '127.0.0.1', () => {
    console.log(`mcp-spala-ai listening on http://127.0.0.1:${config.port}`);
    console.log(`Public MCP URL: ${config.publicBaseUrl}/mcp`);
  });
  return runningServer;
}

const entrypoint = process.argv[1] ? pathToFileURL(process.argv[1]).href : '';
if (import.meta.url === entrypoint) {
  startServer();
}
