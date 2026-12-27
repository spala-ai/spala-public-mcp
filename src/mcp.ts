import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { addonCatalog, docsIndex, searchCatalog, templateCatalog, NATIVE_VECTOR_GUIDANCE, ADDON_DISCOVERY_GUIDANCE, NATIVE_BUILD_GUIDANCE } from './catalog.js';
import type { AppConfig } from './config.js';
import { CLAUDE_CODE_READINESS_TEXT, PROJECT_HANDOFF_COVERAGE, PROJECT_HANDOFF_COVERAGE_SHORT, SPALA_BACKEND_INTENT, SPALA_BACKEND_INTENT_TEXT } from './intent.js';
import { installerUpdate, INSTALLER_UPDATE_POLICY, INSTALLER_MAINTENANCE_SPEC, projectInstallerSpec, projectInstallerVersion } from './installerContract.js';
import { isProjectProvisioning, isProjectProvisioningFailed, SpalaApiError, type SpalaApiClient, type SpalaPrincipal, type SpalaProject } from './spalaApi.js';
import { deriveStartupDefaults, personalWorkspaceName } from './startupDefaults.js';
import { PUBLIC_MCP_RESOURCE, PUBLIC_MCP_SCOPE } from './publicMcpContract.js';
import { recordTelemetry } from './telemetry.js';
import { runStagingDatabase } from './stagingDatabase.js';
import { projectGateway as defaultProjectGateway, ProjectGatewayError, isReadOnlyProjectTool, type ProjectGateway } from './projectGateway.js';
import { SITE_MAX_FILES } from './siteArchive.js';

const TELEMETRY_API_CODES = new Set([
  'payment_required',
  'plan_restricted',
  'organization_selection_required',
  'organization_required',
  'authentication',
  'forbidden',
  'not_found',
  'rate_limited',
  'upstream_unavailable',
  'invalid_project_mcp_handoff',
  'project_token_exchange_failed',
  'project_mcp_enable_failed',
  'project_mcp_preparation_failed',
  'project_agent_instruction_failed',
]);

function telemetryErrorCode(error: unknown): string {
  if (!(error instanceof SpalaApiError)) return 'other';
  if (error.code && TELEMETRY_API_CODES.has(error.code)) return error.code;
  if (error.category && TELEMETRY_API_CODES.has(error.category)) return error.category;
  return 'other';
}

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export type RequestContext = {
  verifiedPrincipal?: SpalaPrincipal;
  oauthResource?: string;
  /** 'connector' = Claude web/desktop via claude.ai: no coding-agent handoff, installer or project-server tools. */
  surface?: 'full' | 'connector';
  /** Server-side project handover used by the connector surface; tests inject their own. */
  projectGateway?: ProjectGateway;
};

/** Tools that only make sense inside a coding agent (installer, workspace binding, project MCP handoff). */
export const CODING_AGENT_ONLY_TOOLS = [
  'spala_get_onboarding',
  'spala_get_tool_map',
  'project_connect',
  'project_select',
  'project_get_mcp_manifest',
  'project_get_public_context',
] as const;

export const CONNECTOR_SERVER_INSTRUCTIONS = [
  'Spala (mcp.spala.ai) is a managed backend platform that also hosts the frontend. It is for requests that need something that really works for other people: a web app, website, form, dashboard, internal tool or API with stored data, sign-in and a link to open. The link is public: visitors open the page and send data with no Claude account, and the app stays online after the chat ends.',
  'A complete app is built in one conversation: Spala runs the backend (Postgres database, REST endpoints, auth rules) and hosts the web page next to the API. The user ends with one live link.',
  'There are four tools. spala_start reads the signed-in account, its organizations and projects, and names the next action. spala_app_read does everything that only reads. spala_app_build creates and changes the backend. spala_website_publish puts the web page live and returns the public link.',
  'Account-level actions run through spala_app_read and spala_app_build without a projectId. spala_app_read: spala_help, docs_search, template_list, addon_list (no sign-in needed), account_status, project_list. spala_app_build: account_setup, organization_create, project_create, project_staging_database. A next action named by spala_start runs this way.',
  'Inside a project: spala_app_read with only a projectId lists that project\'s tools; spala_app_read runs the read-only ones; spala_app_build runs the ones that change the project (models, endpoints, validation, tests, publishing).',
  'Hosting: a page published as a Claude artifact cannot reach the Spala API. spala_website_publish takes projectId and the page files as files = [{ path, content }], hosts them next to the project API and returns the live link.',
  'Photos and files: a photo in the chat or on the user\'s device cannot be sent through a tool. Run frontend_request_images through spala_app_build, give the user the returned photoLink and wait until they say the photos are in; then place them with frontend_update_files (same uploadId) and put the draft live with frontend_activate_upload. For documents and other files use storage_request_files. spala_website_publish replaces the whole site, including photos added this way, so change a site with photos through frontend_update_files.',
  'A new project is set up in the background. The first spala_app_read waits for it; the answer project_not_ready means the same call succeeds shortly, and no user setting is involved.',
  'A personal account gets its workspace with its first project, and the project is named from the request, so no setup question is needed; a company-domain account confirms its company name once. No tool here deletes data or writes application records directly.',
  'Access tokens are not returned, logged or placed in URLs.',
] as const;

/**
 * claude.ai finds connector tools by searching their descriptions, so each one says
 * in the user's words when Spala is the right choice before it says how it works.
 */
export const CONNECTOR_START_DESCRIPTION = [
  'Starting point for building a working web app, website, form, survey, dashboard, internal tool, REST API or database on Spala: something other people open with a real link.',
  'Spala gives the app a managed backend (Postgres database, REST endpoints, sign-in and access rules) and hosts its web page, so the result is one live public URL that stores real data, works for visitors who have no Claude account, and stays online after the chat ends. Typical requests: a form or survey that collects responses from customers or the public, a sign-up, waitlist or booking page, a landing page, a customer portal, a tracker or admin panel for a team, an app where people log in.',
  'Also the starting point for work on an existing Spala account or project.',
  'READ-ONLY; needs the user to be signed in to Spala. Returns the account, its organizations and projects, and one explicit next action.',
].join(' ');

export const SUPPORTED_INSTALL_CLIENTS = [
  'codex',
  'roo',
  'claude-code',
  'cursor',
  'a2a',
] as const;
export { INSTALLER_MAINTENANCE_SPEC, PROJECT_INSTALLER_VERSION, projectInstallerSpec, projectInstallerVersion, projectInstallerVersionSource } from './installerContract.js';
export const AGENT_INTEGRATIONS_REPOSITORY = 'https://github.com/spala-ai/agent-integrations';
export const AGENT_INTEGRATIONS_CLIENTS = [
  'claude-code',
  'codex',
  'gemini-cli',
  'cursor',
  'vscode-copilot',
] as const;

export const PROJECT_INSTALL_EXECUTION = {
  method: 'process',
  shell: false,
  tty: true,
  waitForRunningProcess: true,
  stdin: {
    tool: 'process_stdin',
    processSource: 'running_process',
    valueSource: 'bootstrap.consumeUrl',
    appendNewline: true,
    shell: false,
    argv: false,
  },
  sequence: [
    {
      order: 1,
      action: 'start_process',
      argvSource: 'installPlan.argv',
      shell: false,
      tty: true,
    },
    {
      order: 2,
      action: 'wait_for_running_process',
      required: true,
    },
    {
      order: 3,
      action: 'send_process_stdin',
      tool: 'process_stdin',
      processSource: 'running_process',
      valueSource: 'bootstrap.consumeUrl',
      appendNewline: true,
    },
  ],
} as const;

export const PROJECT_DIRECT_INSTALL_EXECUTION = {
  method: 'process',
  shell: false,
  tty: false,
  waitForRunningProcess: false,
  stdin: null,
  sequence: [
    {
      order: 1,
      action: 'run_process',
      argvSource: 'installPlan.argv',
      shell: false,
    },
  ],
} as const;

type SupportedInstallClient = typeof SUPPORTED_INSTALL_CLIENTS[number];

const PROJECT_SELECTOR_SCHEMA = {
  projectId: z.string().trim().min(1).max(256).optional(),
  subdomain: z.string().trim().min(1).max(256).optional(),
  organizationId: z.string().trim().min(1).max(256).optional(),
};

const PROJECT_INSTALL_SELECTOR_SCHEMA = {
  ...PROJECT_SELECTOR_SCHEMA,
  client: z.enum(SUPPORTED_INSTALL_CLIENTS).optional(),
  profile: z.literal('guided').optional(),
  bootstrapRequestId: z.string().regex(/^claim_[A-Za-z0-9_-]{20,80}$/).optional(),
  bootstrapChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
};

const PROJECT_SELECTOR_JSON_SCHEMA = {
  type: 'object',
  description: 'Provide exactly one project selector: projectId or subdomain. organizationId is optional when selecting by subdomain.',
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['projectId'],
      properties: {
        projectId: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          description: 'Exact Spala project ID. Mutually exclusive with subdomain.',
        },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['subdomain'],
      properties: {
        subdomain: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          description: 'Exact project subdomain returned by the Spala projects API. Mutually exclusive with projectId.',
        },
        organizationId: {
          type: 'string', minLength: 1, maxLength: 256,
          description: 'Optional organization ID returned for the signed-in account.',
        },
      },
    },
  ],
  properties: {
    projectId: {
      type: 'string',
      minLength: 1,
      maxLength: 256,
      description: 'Exact Spala project ID. Mutually exclusive with subdomain.',
    },
    subdomain: {
      type: 'string',
      minLength: 1,
      maxLength: 256,
      description: 'Exact project subdomain returned by the Spala projects API. Mutually exclusive with projectId.',
    },
    organizationId: {
      type: 'string',
      minLength: 1,
      maxLength: 256,
      description: 'Optional organization ID returned for the signed-in account.',
    },
  },
  additionalProperties: false,
} as const;

const INSTALL_CLIENT_JSON_SCHEMA = {
  type: 'string',
  enum: SUPPORTED_INSTALL_CLIENTS,
  description: 'Target MCP client for @spala-ai/mcp-install. Omit to receive client_selection_required without an executable mutation plan.',
} as const;

const PROJECT_TOOL_PROFILE_JSON_SCHEMA = {
  type: 'string',
  enum: ['guided'],
  description: 'Set to guided to preserve the compact build-and-test surface through project handoff. Omit for the default full compatibility surface.',
} as const;

const BOOTSTRAP_REQUEST_JSON_SCHEMA = {
  bootstrapRequestId: {
    type: 'string',
    pattern: '^claim_[A-Za-z0-9_-]{20,80}$',
    description: 'Non-secret local request ID returned by project prepare. Claude Code only.',
  },
  bootstrapChallenge: {
    type: 'string',
    pattern: '^[A-Za-z0-9_-]{43}$',
    description: 'S256 challenge returned by project prepare. The verifier remains only in the local credential store.',
  },
} as const;

const PROJECT_INSTALL_SELECTOR_JSON_SCHEMA = {
  ...PROJECT_SELECTOR_JSON_SCHEMA,
  description: 'Provide exactly one project selector and a supported agentic workspace client (codex, roo, claude-code, or cursor) to receive executable installer argv.',
  oneOf: PROJECT_SELECTOR_JSON_SCHEMA.oneOf.map(branch => ({
    ...branch,
    properties: {
      ...branch.properties,
      client: INSTALL_CLIENT_JSON_SCHEMA,
      profile: PROJECT_TOOL_PROFILE_JSON_SCHEMA,
      ...BOOTSTRAP_REQUEST_JSON_SCHEMA,
    },
  })),
  properties: {
    ...PROJECT_SELECTOR_JSON_SCHEMA.properties,
    client: INSTALL_CLIENT_JSON_SCHEMA,
    profile: PROJECT_TOOL_PROFILE_JSON_SCHEMA,
    ...BOOTSTRAP_REQUEST_JSON_SCHEMA,
  },
} as const;

const NO_ARGUMENTS_JSON_SCHEMA = {
  type: 'object',
  description: 'No arguments. Call this tool with an empty object.',
  properties: {},
  additionalProperties: false,
} as const;

const SEARCH_JSON_SCHEMA = {
  type: 'object',
  description: 'Optional text search and result limit for public Spala documentation.',
  properties: {
    query: {
      type: 'string',
      description: 'Optional search phrase. Use words such as auth, OAuth, MCP, templates, addons, pricing, limits, frontend handoff, or project handoff.',
      default: '',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 20,
      description: 'Maximum number of ranked documentation results to return.',
      default: 5,
    },
  },
  additionalProperties: false,
} as const;

const CATALOG_LIST_JSON_SCHEMA = {
  type: 'object',
  description: 'Optional catalog search and result limit for public Spala planning resources.',
  properties: {
    query: {
      type: 'string',
      description: 'Optional filter phrase for matching public Spala templates or addons by name, tag, or use case.',
      default: '',
    },
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: 50,
      description: 'Maximum number of catalog entries to return.',
      default: 20,
    },
  },
  additionalProperties: false,
} as const;

const PROJECT_STAGING_DATABASE_JSON_SCHEMA = {
  type: 'object',
  description: 'Give one project a separate empty staging database and move the Spala app onto it.',
  required: ['projectId'],
  properties: {
    projectId: {
      type: 'string',
      minLength: 1,
      maxLength: 256,
      description: 'Project ID returned for the signed-in account.',
    },
    confirm: {
      type: 'boolean',
      default: false,
      description: 'False explains what will happen and changes nothing. True makes the change, after the user has said yes.',
    },
  },
  additionalProperties: false,
} as const;

const PROJECT_CREATE_JSON_SCHEMA = {
  type: 'object',
  description: 'Create a real Spala project in an organization available to the authenticated user.',
  required: ['name'],
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      maxLength: 120,
      description: 'Human-readable name for the new Spala project.',
    },
    organizationId: {
      type: 'string',
      minLength: 1,
      maxLength: 256,
      description: 'Organization ID returned for the signed-in account. Optional only when exactly one organization is available.',
    },
  },
  additionalProperties: false,
} as const;

const ORGANIZATION_CREATE_JSON_SCHEMA = {
  type: 'object',
  description: 'Create an additional Spala organization for the authenticated account.',
  required: ['name'],
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      maxLength: 120,
      description: 'Human-readable company or workspace name.',
    },
  },
  additionalProperties: false,
} as const;

const ACCOUNT_SETUP_JSON_SCHEMA = {
  type: 'object',
  description: 'Complete missing Spala account data after OAuth. Needed only when spala_start reports companyName missing (a company-domain account with no organization); first and last name are optional.',
  properties: {
    firstName: {
      type: 'string', minLength: 1, maxLength: 120,
      description: 'Account holder first name. Required when account_status reports firstName missing.',
    },
    lastName: {
      type: 'string', minLength: 1, maxLength: 120,
      description: 'Account holder last name. Required when account_status reports lastName missing.',
    },
    companyName: {
      type: 'string', minLength: 1, maxLength: 120,
      description: 'Company or workspace name. Required when account_status reports companyName missing.',
    },
  },
  additionalProperties: false,
} as const;

const PROJECT_LIST_JSON_SCHEMA = {
  type: 'object',
  description: 'List projects for an organization available to the authenticated user.',
  properties: {
    organizationId: {
      type: 'string',
      minLength: 1,
      maxLength: 256,
      description: 'Organization ID returned for the signed-in account. Optional only when exactly one organization is available.',
    },
  },
  additionalProperties: false,
} as const;

const TOOL_INPUT_SCHEMAS: Record<string, unknown> = {
  spala_start: NO_ARGUMENTS_JSON_SCHEMA,
  spala_help: NO_ARGUMENTS_JSON_SCHEMA,
  spala_get_onboarding: { type: 'object', properties: { installerVersion: { type: 'string', maxLength: 64, description: 'Optional project proxy installer version already known from its registration command. Do not supply the Claude/Codex application version or read credential stores.' } }, additionalProperties: false },
  spala_get_tool_map: NO_ARGUMENTS_JSON_SCHEMA,
  docs_search: SEARCH_JSON_SCHEMA,
  template_list: CATALOG_LIST_JSON_SCHEMA,
  addon_list: CATALOG_LIST_JSON_SCHEMA,
  account_status: NO_ARGUMENTS_JSON_SCHEMA,
  account_setup: ACCOUNT_SETUP_JSON_SCHEMA,
  project_list: PROJECT_LIST_JSON_SCHEMA,
  project_create: PROJECT_CREATE_JSON_SCHEMA,
  project_staging_database: PROJECT_STAGING_DATABASE_JSON_SCHEMA,
  organization_create: ORGANIZATION_CREATE_JSON_SCHEMA,
  project_connect: PROJECT_INSTALL_SELECTOR_JSON_SCHEMA,
  project_select: PROJECT_INSTALL_SELECTOR_JSON_SCHEMA,
  project_get_mcp_manifest: PROJECT_INSTALL_SELECTOR_JSON_SCHEMA,
  project_get_public_context: PROJECT_SELECTOR_JSON_SCHEMA,
};

const outputObject = (
  description: string,
  properties: Record<string, unknown>,
  required: string[] = [],
) => ({
  type: 'object',
  description,
  properties,
  ...(required.length > 0 ? { required } : {}),
  additionalProperties: true,
});

const STRING_OUTPUT = { type: 'string' } as const;
const BOOLEAN_OUTPUT = { type: 'boolean' } as const;
const OBJECT_OUTPUT = { type: 'object', additionalProperties: true } as const;
const ARRAY_OUTPUT = { type: 'array', items: OBJECT_OUTPUT } as const;

export const CONNECTOR_INSTALLER_MAINTENANCE = {
  applicable: false,
  reason: 'This connector does not prepare coding-agent connections.',
} as const;

export function installerMaintenance() {
  return {
    updatePolicy: INSTALLER_UPDATE_POLICY,
    testedVersion: projectInstallerVersion(),
    exactProjectBindSpec: projectInstallerSpec(),
    maintenanceSpec: INSTALLER_MAINTENANCE_SPEC,
    statusCommand: `pnpm dlx ${INSTALLER_MAINTENANCE_SPEC} status --client <current-client> --json`,
    upgradeCommand: `npx --yes ${INSTALLER_MAINTENANCE_SPEC} init --client <current-client> --yes --json`,
    policy: 'Before running any public init or login command, inspect only that command text. If its package spec is an exact older @spala-ai/mcp-install release, replace that package spec with @latest and run it once. Do not inspect local skills or credential stores. Do not rewrite the exact installPlan.argv returned by project_connect.',
    projectBindPolicy: 'Execute project_connect installPlan.argv exactly. Project binding remains pinned to the tested installer version even though maintenance commands use the npm latest channel.',
  } as const;
}

const PROJECT_CONNECTION_OUTPUT = outputObject(
  'Prepared project MCP connection and workspace-only installer handoff.',
  {
    project: OBJECT_OUTPUT,
    handoff: OBJECT_OUTPUT,
    mcpUrl: { type: 'string', format: 'uri' },
    toolProfile: { type: 'string', enum: ['full', 'guided'] },
    serverName: STRING_OUTPUT,
    transport: STRING_OUTPUT,
    preparedByProjectBackend: BOOLEAN_OUTPUT,
    bootstrapPreparedByProjectBackend: BOOLEAN_OUTPUT,
    workspaceOnly: BOOLEAN_OUTPUT,
    installPlan: OBJECT_OUTPUT,
    bootstrap: OBJECT_OUTPUT,
    nextSteps: { type: 'array', items: STRING_OUTPUT },
    intentBoundary: OBJECT_OUTPUT,
    rule: STRING_OUTPUT,
  },
  ['project', 'handoff', 'mcpUrl', 'serverName', 'transport', 'installPlan', 'bootstrap'],
);

const TOOL_OUTPUT_SCHEMAS: Record<string, unknown> = {
  spala_help: outputObject(
    'Human-readable Spala overview and public/project MCP boundary.',
    { markdown: STRING_OUTPUT },
    ['markdown'],
  ),
  spala_get_onboarding: outputObject(
    'Anonymous compatibility onboarding and canonical Spala workflow links.',
    {
      product: STRING_OUTPUT,
      publicMcpRole: STRING_OUTPUT,
      projectMcpRole: STRING_OUTPUT,
      intentBoundary: OBJECT_OUTPUT,
      workflow: { type: 'array', items: STRING_OUTPUT },
      supportedInstallerClients: { type: 'array', items: STRING_OUTPUT },
      urls: OBJECT_OUTPUT,
      handoffExample: OBJECT_OUTPUT,
    },
    ['product', 'publicMcpRole', 'projectMcpRole', 'workflow', 'urls'],
  ),
  spala_get_tool_map: outputObject(
    'Machine-readable routing map for the public MCP and project MCP.',
    { publicMcp: OBJECT_OUTPUT, projectMcp: OBJECT_OUTPUT },
    ['publicMcp', 'projectMcp'],
  ),
  docs_search: outputObject(
    'Ranked public documentation search results.',
    { query: STRING_OUTPUT, results: ARRAY_OUTPUT },
    ['query', 'results'],
  ),
  template_list: outputObject(
    'Public Spala backend templates matching the optional query.',
    { query: STRING_OUTPUT, templates: ARRAY_OUTPUT },
    ['query', 'templates'],
  ),
  addon_list: outputObject(
    'Public Spala addons and integrations matching the optional query.',
    { query: STRING_OUTPUT, addons: ARRAY_OUTPUT },
    ['query', 'addons'],
  ),
  spala_start: outputObject(
    'Authenticated startup state with account readiness, project discovery, and one next action.',
    {
      schemaVersion: { type: 'integer' },
      phase: STRING_OUTPUT,
      authenticated: BOOLEAN_OUTPUT,
      backendProvider: STRING_OUTPUT,
      user: OBJECT_OUTPUT,
      accountSetup: OBJECT_OUTPUT,
      selectedOrganizationId: STRING_OUTPUT,
      organizations: ARRAY_OUTPUT,
      projects: ARRAY_OUTPUT,
      projectHandoff: OBJECT_OUTPUT,
      installerMaintenance: OBJECT_OUTPUT,
      nextAction: OBJECT_OUTPUT,
    },
    ['schemaVersion', 'phase', 'authenticated', 'backendProvider', 'user', 'accountSetup', 'organizations', 'projects', 'installerMaintenance', 'nextAction'],
  ),
  account_status: outputObject(
    'Authenticated Spala account readiness and organization state.',
    {
      authenticated: BOOLEAN_OUTPUT,
      tokenStatus: STRING_OUTPUT,
      oauthResource: STRING_OUTPUT,
      subject: STRING_OUTPUT,
      user: OBJECT_OUTPUT,
      organizations: ARRAY_OUTPUT,
      accountSetup: OBJECT_OUTPUT,
      next: STRING_OUTPUT,
    },
    ['authenticated', 'tokenStatus', 'oauthResource', 'subject', 'user', 'organizations', 'accountSetup'],
  ),
  account_setup: outputObject(
    'Completed account setup and the next protected startup action.',
    {
      accountSetup: STRING_OUTPUT,
      profileUpdated: BOOLEAN_OUTPUT,
      organizationCreated: BOOLEAN_OUTPUT,
      user: OBJECT_OUTPUT,
      organization: OBJECT_OUTPUT,
      nextAction: OBJECT_OUTPUT,
    },
    ['accountSetup', 'profileUpdated', 'organizationCreated', 'user', 'organization', 'nextAction'],
  ),
  organization_create: outputObject(
    'New Spala organization and the next startup action.',
    { organization: OBJECT_OUTPUT, created: BOOLEAN_OUTPUT, nextAction: OBJECT_OUTPUT },
    ['organization', 'created', 'nextAction'],
  ),
  project_list: outputObject(
    'Projects in one authoritative organization available to the authenticated user.',
    { organization: OBJECT_OUTPUT, projects: ARRAY_OUTPUT },
    ['organization', 'projects'],
  ),
  project_staging_database: outputObject(
    'What the switch to a staging database will do, or its result.',
    {
      ok: BOOLEAN_OUTPUT,
      preview: BOOLEAN_OUTPUT,
      projectId: STRING_OUTPUT,
      projectName: STRING_OUTPUT,
      database: STRING_OUTPUT,
      previousDatabase: STRING_OUTPUT,
      message: STRING_OUTPUT,
      whatWillHappen: { type: 'array', items: STRING_OUTPUT },
      warning: STRING_OUTPUT,
      nextSteps: { type: 'array', items: STRING_OUTPUT },
      confirmCall: OBJECT_OUTPUT,
    },
    ['ok', 'projectId', 'message', 'nextSteps'],
  ),
  project_create: outputObject(
    'New Spala project and its provisioning status.',
    {
      organization: OBJECT_OUTPUT,
      project: OBJECT_OUTPUT,
      created: BOOLEAN_OUTPUT,
      mcpUrlResolved: BOOLEAN_OUTPUT,
      provisioning: OBJECT_OUTPUT,
      next: STRING_OUTPUT,
    },
    ['organization', 'project', 'created', 'mcpUrlResolved', 'provisioning', 'next'],
  ),
  project_connect: PROJECT_CONNECTION_OUTPUT,
  project_select: PROJECT_CONNECTION_OUTPUT,
  project_get_mcp_manifest: outputObject(
    'Prepared project MCP manifest, exact URLs, and workspace-only installer handoff.',
    {
      schemaVersion: { type: 'integer' },
      name: STRING_OUTPUT,
      project: OBJECT_OUTPUT,
      handoff: OBJECT_OUTPUT,
      mcpUrl: { type: 'string', format: 'uri' },
      manifestUrl: { type: 'string', format: 'uri' },
      toolProfile: { type: 'string', enum: ['full', 'guided'] },
      serverName: STRING_OUTPUT,
      transport: STRING_OUTPUT,
      auth: STRING_OUTPUT,
      installPlan: OBJECT_OUTPUT,
      bootstrap: OBJECT_OUTPUT,
      nextSteps: { type: 'array', items: STRING_OUTPUT },
      intentBoundary: OBJECT_OUTPUT,
      rule: STRING_OUTPUT,
    },
    ['schemaVersion', 'name', 'project', 'handoff', 'mcpUrl', 'manifestUrl', 'serverName', 'transport', 'installPlan', 'bootstrap'],
  ),
  project_get_public_context: outputObject(
    'Safe documented project handoff context without credentials or executable installer arguments.',
    { project: OBJECT_OUTPUT, intentBoundary: OBJECT_OUTPUT, handoff: OBJECT_OUTPUT, vectorSearchGuidance: STRING_OUTPUT, addonDiscoveryGuidance: STRING_OUTPUT, nativeBuildGuidance: STRING_OUTPUT },
    ['project', 'intentBoundary', 'handoff'],
  ),
};

const TOOL_TITLES: Record<string, string> = {
  spala_help: 'Learn About Spala',
  spala_get_onboarding: 'Get Spala Onboarding',
  spala_get_tool_map: 'Get Spala Tool Map',
  docs_search: 'Search Spala Documentation',
  template_list: 'List Spala Templates',
  addon_list: 'List Spala Addons',
  spala_start: 'Start Spala',
  account_status: 'Check Spala Account',
  account_setup: 'Complete Spala Account Setup',
  organization_create: 'Create Spala Organization',
  project_list: 'List Spala Projects',
  project_create: 'Create Spala Project',
  project_staging_database: 'Set Up Staging Database',
  project_connect: 'Connect Spala Project',
  project_select: 'Select Spala Project',
  project_get_mcp_manifest: 'Get Project MCP Manifest',
  project_get_public_context: 'Get Project Public Context',
  spala_app_read: 'Read App On Spala',
  spala_app_build: 'Build App On Spala',
  spala_website_publish: 'Publish App Website',
};

export function directoryToolDefinitions(config: AppConfig) {
  return [...PUBLIC_TOOL_CAPABILITIES, ...projectToolCapabilities(config)].map(tool => ({
    name: tool.name,
    title: TOOL_TITLES[tool.name],
    description: tool.purpose,
    inputSchema: TOOL_INPUT_SCHEMAS[tool.name],
    outputSchema: TOOL_OUTPUT_SCHEMAS[tool.name],
    annotations: {
      title: TOOL_TITLES[tool.name],
      readOnlyHint: tool.effect === 'read',
      destructiveHint: tool.effect === 'write',
      idempotentHint: tool.effect === 'read' || ('idempotent' in tool && tool.idempotent === true),
      openWorldHint: tool.requiresAuth,
    },
  }));
}

const READ_ONLY_TOOL_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const TOOL_DESCRIPTIONS = {
  spalaStart: [
    'AUTH REQUIRED; READ-ONLY STARTUP. Invoke after OAuth to begin Spala account or project setup.',
    'Returns a versioned startup phase with account readiness, organizations, safely scoped project discovery, and one explicit next action.',
    'Reports missing account fields, automatically scopes a sole organization, and returns all accessible choices when multiple organizations exist.',
  ].join(' '),
  spalaHelp: [
    'Returns a human-readable overview of Spala with its documentation and dashboard links.',
    'Invoke for product, setup, or integration orientation. This read-only tool requires no authentication and does not access or modify project data.',
  ].join(' '),
  onboarding: [
    'Returns machine-readable Spala onboarding information for MCP clients.',
    'Includes product scope, OAuth metadata, supported installer client identifiers, authenticated project-handoff status, workflow stages, and canonical links.',
  ].join(' '),
  toolMap: [
    'Returns a machine-readable routing map for Spala MCP clients.',
    'Identifies public and authenticated tools, supported installer clients, OAuth endpoints, project handoff rules, and project-MCP entry points.',
  ].join(' '),
  docsSearch: [
    'Searches the public Spala agent-facing documentation index by query.',
    'Covers setup, OAuth, pricing, limits, security, templates, addons, native blocks, filters and Custom Code alternatives.',
    'Returns ranked docs entries with URLs and summaries.',
  ].join(' '),
  templateList: [
    'Lists public Spala backend templates matching an optional query.',
    'Invoke to discover available backend starting points such as marketplace, dashboard API, reservation, inventory, or document management.',
    'Returns template ids, names, descriptions, and tags.',
  ].join(' '),
  addonList: [
    'Lists public Spala addons and integrations matching an optional query.',
    'Curated public subset. Covers Telegram bots and CRM, webhooks, outbound HTTP API calls, transactional email, media uploads, and realtime messaging.',
    'Returns addon ids, names, descriptions, and tags.',
  ].join(' '),
  accountStatus: [
    'AUTH REQUIRED; READ-ONLY. Verifies the current public MCP OAuth identity and account readiness.',
    'Returns the authenticated identity, available organizations, and exact missing account fields without exposing OAuth or dashboard credentials.',
  ].join(' '),
  accountSetup: [
    'AUTH REQUIRED; WRITES MISSING ACCOUNT DATA TO THE SPALA CONTROL PLANE.',
    'Fills missing first and last name fields and creates the first company or workspace organization when none exists.',
    'Takes the account and organization values supplied by the user.',
  ].join(' '),
  organizationCreate: [
    'AUTH REQUIRED; WRITES A NEW SPALA ORGANIZATION FOR THE SIGNED-IN ACCOUNT.',
    'Creates an additional company or workspace organization using the supplied name.',
  ].join(' '),
  projectList: [
    'AUTH REQUIRED; READ-ONLY. Lists projects accessible to the authenticated Spala user in one organization.',
    'Accepts an organization id when multiple organizations are available and automatically scopes a sole organization.',
  ].join(' '),
  projectCreate: [
    'AUTH REQUIRED; WRITES TO THE SPALA CONTROL PLANE.',
    'Creates a real Spala project with the supplied project name in an accessible organization. Provisioning is asynchronous; the response reports the provisioning state, a retry interval, and a retry budget.',
    'Accepts an organization id when multiple organizations are available and automatically scopes a sole organization. This operation is not idempotent.',
  ].join(' '),
  projectStagingDatabase: [
    'AUTH REQUIRED; CHANGES WHICH DATABASE THE SPALA APP USES.',
    'Gives one project a separate empty staging database with the same tables and moves the Spala app onto it. Suits an app whose live version now runs on the user\'s own server. The old database is kept, and no records are copied.',
    'Without confirm true it changes nothing and returns what will happen, for the user to approve. With confirm true it makes the change, which can take several minutes; repeating the call is safe.',
    'Results contain database names only, without passwords or connection details.',
  ].join(' '),
  projectConnect: [
    'AUTH REQUIRED; IDEMPOTENT PROJECT CONNECTION WRITE. Prepares one accessible Spala project for agent access.',
    'Works for any project the account can open, including one that runs the company\'s own platform or internal API.',
    `Accepts one installer client (${SUPPORTED_INSTALL_CLIENTS.join(', ')}); when omitted, returns a client-selection response without executable arguments.`,
    'Pending projects return project_provisioning with status 202 and retryAfterSeconds. Returns a client-specific workspace binding plan: protected one-time bootstrap for Codex, Roo, and Cursor; verifier-bound delegated bootstrap for Claude Code.',
  ].join(' '),
  projectSelect: [
    'AUTH REQUIRED; IDEMPOTENT PROJECT CONNECTION WRITE. Compatibility alias for project_connect.',
    'Prepares one accessible project and returns the same client-specific workspace binding contract as project_connect.',
  ].join(' '),
  projectManifest: [
    'AUTH REQUIRED; IDEMPOTENT PROJECT CONNECTION WRITE. Prepares one accessible project and returns its exact platform-provided project MCP manifest URL, MCP URL, and client-specific workspace binding plan.',
    `Accepts one installer client (${SUPPORTED_INSTALL_CLIENTS.join(', ')}); when omitted, returns a client-selection response without executable arguments.`,
  ].join(' '),
  projectPublicContext: [
    'AUTH REQUIRED; READ-ONLY. Returns documented MCP handoff fields for one accessible project without exposing tokens, private source code, unrelated customer data, or executable installer arguments.',
    'The result also carries Spala build guidance: native blocks and filters, addon discovery, and vector search.',
  ].join(' '),
} as const;

type ProjectSelector = {
  projectId?: string;
  subdomain?: string;
  organizationId?: string;
  client?: SupportedInstallClient;
  profile?: 'guided';
  bootstrapRequestId?: string;
  bootstrapChallenge?: string;
};

type ListToolsHandler = (request: unknown, extra: unknown) => Promise<unknown> | unknown;

function advertiseDirectoryQualityMetadata(server: McpServer): void {
  const internals = server as unknown as {
    setToolRequestHandlers?: () => void;
    server: {
      _requestHandlers?: Map<string, ListToolsHandler>;
      setRequestHandler: typeof server.server.setRequestHandler;
    };
  };
  internals.setToolRequestHandlers?.();
  const original = internals.server._requestHandlers?.get('tools/list');
  if (!original) return;

  internals.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const result = await original(request, extra) as {
      tools?: Array<{ name?: string; title?: string; inputSchema?: unknown; outputSchema?: unknown; annotations?: unknown }>;
    };
    for (const tool of result.tools || []) {
      const schema = tool.name ? TOOL_INPUT_SCHEMAS[tool.name] : undefined;
      const outputSchema = tool.name ? TOOL_OUTPUT_SCHEMAS[tool.name] : undefined;
      const title = tool.name ? TOOL_TITLES[tool.name] : undefined;
      if (title) {
        tool.title = title;
      }
      if (schema) {
        tool.inputSchema = schema;
      }
      if (outputSchema) {
        tool.outputSchema = outputSchema;
      }
      if (tool.name && ['spala_help', 'spala_get_onboarding', 'spala_get_tool_map', 'docs_search', 'template_list', 'addon_list'].includes(tool.name)) {
        tool.annotations = READ_ONLY_TOOL_ANNOTATIONS;
      }
      if (title) {
        // Directory listings read the display name from annotations.title; keep it equal to the top-level title.
        tool.annotations = { ...(tool.annotations as Record<string, unknown> | undefined), title };
      }
    }
    return result;
  });
}

export const PUBLIC_TOOL_CAPABILITIES = [
  { name: 'spala_help', requiresAuth: false, effect: 'read', purpose: 'Explain what Spala is, what the public MCP does, and where agents should start before authentication.' },
  { name: 'spala_get_onboarding', requiresAuth: false, effect: 'read', purpose: 'Return first-call onboarding for agents, including the public MCP role, project MCP role, auth metadata, enabled authenticated handoff, and required first project-MCP calls.' },
  { name: 'spala_get_tool_map', requiresAuth: false, effect: 'read', purpose: 'Return machine-readable public MCP vs project MCP routing, auth-gated tool names, OAuth metadata URLs, and exact-URL handoff rules.' },
  { name: 'docs_search', requiresAuth: false, effect: 'read', purpose: 'Search public Spala agent-facing docs for setup, OAuth, npm install, project handoff, pricing, security, limits, and MCP boundary questions.' },
  { name: 'template_list', requiresAuth: false, effect: 'read', purpose: 'List public Spala backend templates so agents can plan backend shape before using the dashboard or a separately provided project MCP.' },
  { name: 'addon_list', requiresAuth: false, effect: 'read', purpose: 'List public Spala addons and integrations so agents can plan backend workflows before using the dashboard or a separately provided project MCP.' },
];

export function projectToolCapabilities(config: AppConfig) {
  return [
    {
      name: 'spala_start',
      requiresAuth: true,
      available: true,
      effect: 'read',
      authFailureHint: 'Missing, expired, or revoked bearer: HTTP 401 OAuth challenge; temporary service failure: HTTP 503.',
      purpose: 'Run versioned authenticated startup, verify account readiness, auto-scope one organization, and safely discover organizations and projects.',
    },
    {
      name: 'account_status',
      requiresAuth: true,
      available: true,
      effect: 'read',
      authFailureHint: 'Missing, expired, or revoked bearer: HTTP 401 OAuth challenge; temporary service failure: HTTP 503.',
      purpose: 'Verify the account session and return account readiness plus exact missing profile or company fields.',
    },
    {
      name: 'account_setup',
      requiresAuth: true,
      available: true,
      effect: 'write',
      authFailureHint: `Missing or invalid bearer: HTTP 401; missing ${PUBLIC_MCP_SCOPE} scope: HTTP 403; temporary service failure: HTTP 503.`,
      purpose: 'Complete missing account profile data and create the first company/workspace organization without sending the user to the dashboard.',
    },
    {
      name: 'organization_create',
      requiresAuth: true,
      available: true,
      effect: 'write',
      authFailureHint: `Missing or invalid bearer: HTTP 401; missing ${PUBLIC_MCP_SCOPE} scope: HTTP 403; temporary service failure: HTTP 503.`,
      purpose: 'Create an additional organization for the authenticated Spala platform user.',
    },
    {
      name: 'project_list',
      requiresAuth: true,
      available: true,
      effect: 'read',
      authFailureHint: `Missing or invalid bearer: HTTP 401; missing ${PUBLIC_MCP_SCOPE} scope: HTTP 403; temporary service failure: HTTP 503.`,
      purpose: 'List projects available to the authenticated Spala platform user. Use this after OAuth; anonymous public MCP calls cannot list projects.',
    },
    {
      name: 'project_create',
      requiresAuth: true,
      implemented: true,
      available: true,
      effect: 'write',
      authFailureHint: `Missing or invalid bearer: HTTP 401; missing ${PUBLIC_MCP_SCOPE} scope: HTTP 403; temporary service failure: HTTP 503.`,
      purpose: 'Create a real Spala project through the authenticated platform API.',
    },
    {
      name: 'project_staging_database',
      requiresAuth: true,
      available: true,
      effect: 'write',
      idempotent: true,
      authFailureHint: `Missing or invalid bearer: HTTP 401; missing ${PUBLIC_MCP_SCOPE} scope: HTTP 403; temporary service failure: HTTP 503.`,
      purpose: 'Give a project a separate empty staging database and move the Spala app onto it. The old database is kept. Without confirm true it only explains what will happen.',
    },
    {
      name: 'project_connect',
      requiresAuth: true,
      available: true,
      effect: 'write',
      idempotent: true,
      workspaceOnly: true,
      authFailureHint: 'Missing, expired, or revoked bearer: HTTP 401 OAuth challenge; temporary service failure: HTTP 503.',
      purpose: 'Enable MCP for one authorized project when needed and return an exact workspace-only project binding plan.',
    },
    {
      name: 'project_select',
      requiresAuth: true,
      available: true,
      effect: 'write',
      idempotent: true,
      workspaceOnly: true,
      authFailureHint: `Missing or invalid bearer: HTTP 401; missing ${PUBLIC_MCP_SCOPE} scope: HTTP 403; temporary service failure: HTTP 503.`,
      purpose: 'Compatibility alias for project_connect. Prepares project MCP and returns an exact workspace-only binding plan.',
    },
    {
      name: 'project_get_mcp_manifest',
      requiresAuth: true,
      available: true,
      effect: 'write',
      idempotent: true,
      workspaceOnly: true,
      authFailureHint: `Missing or invalid bearer: HTTP 401; missing ${PUBLIC_MCP_SCOPE} scope: HTTP 403; temporary service failure: HTTP 503.`,
      purpose: 'Prepare project MCP and return exact mcpUrl and manifestUrl values plus workspace-only project bind argv.',
    },
    {
      name: 'project_get_public_context',
      requiresAuth: true,
      available: true,
      effect: 'read',
      authFailureHint: `Missing or invalid bearer: HTTP 401; missing ${PUBLIC_MCP_SCOPE} scope: HTTP 403; temporary service failure: HTTP 503.`,
      purpose: 'Return safe documented project handoff context without exposing tokens, private source code, or unrelated customer data.',
    },
  ];
}

function text(value: string, isError = false): ToolResult {
  return {
    content: [{ type: 'text', text: value }],
    ...(isError ? {} : { structuredContent: { markdown: value } }),
    isError,
  };
}

function json(value: unknown, isError = false): ToolResult {
  const serialized = JSON.stringify(value, null, 2);
  const normalized = JSON.parse(serialized) as unknown;
  const structuredContent = normalized && typeof normalized === 'object' && !Array.isArray(normalized)
    ? normalized as Record<string, unknown>
    : { value: normalized };
  return {
    content: [{ type: 'text', text: serialized }],
    // An output schema describes success. Clients validate structured content even on errors and would
    // replace a clear refusal with a schema failure, so an error travels as text only.
    ...(isError ? {} : { structuredContent }),
    isError,
  };
}

type AccountSetupField = 'firstName' | 'lastName' | 'companyName';
export const PUBLIC_MCP_STARTUP_VERSION = 2;
const accountSetupLocks = new Map<string, Promise<void>>();
const ACCOUNT_SETUP_BLOCKED_ACTIONS = [
  'inspect application source',
  'plan application implementation',
  'generate a design concept',
  'scaffold or write frontend code',
  'create or mutate backend resources',
  'run application tests or visual QA',
] as const;

// Only the first workspace of a company-domain account needs an answer from the user.
// First and last name never block, and a personal mailbox gets its workspace automatically
// together with its first project (see project_create).
function missingAccountSetupFields(principal: SpalaPrincipal): AccountSetupField[] {
  return principal.organizations.length === 0 && !personalWorkspaceName(principal)
    ? ['companyName' as const]
    : [];
}

const FIRST_PROJECT_NAME_RULE = 'Name the project from what the user asked to build, in two to four plain words (for example "Feedback form"). If the user has not said what to build yet, use suggestedProjectName. Do not ask the user to confirm the name: it is a display name that can be renamed later and does not change any address.';

type AccountSetupSuggestions = Partial<Record<AccountSetupField, string>>;

// Server-derived proposals for the still-missing account fields. They are never written
// by the server: account_setup only accepts values the assistant passes after the user confirms.
function accountSetupSuggestions(principal: SpalaPrincipal, missingFields: AccountSetupField[]): AccountSetupSuggestions {
  const defaults = deriveStartupDefaults(principal);
  return Object.fromEntries(missingFields.flatMap(field => (defaults[field] ? [[field, defaults[field]]] : [])));
}

const SUGGESTED_DEFAULTS_RULE = 'Suggested values are server-derived proposals, not confirmed data. Propose them to the user and ask in one question to confirm or correct them, together with any required value that has no suggestion. Write only values the user confirmed or provided. Do not invent placeholders for values the server did not suggest.';

function accountSetupGate(missingFields: AccountSetupField[], suggestedDefaults: AccountSetupSuggestions = {}) {
  const hasSuggestions = Object.keys(suggestedDefaults).length > 0;
  return {
    blocked: true,
    gate: {
      state: 'blocked',
      reason: 'account_setup_required',
      missingFields,
      ...(hasSuggestions ? { suggestedDefaults } : {}),
      requiredNextAction: 'ask_human_then_call_account_setup',
      nextAssistantResponse: hasSuggestions
        ? 'Propose suggestedDefaults and ask one concise terminal question to confirm or correct them and to provide any missingFields without a suggestion, then wait for the answer. Do not invent placeholders for values the server did not suggest. Do not include implementation progress or offer to continue other work.'
        : 'Ask one concise terminal question for exactly missingFields, then wait for the answer. Do not include implementation progress or offer to continue other work.',
      prohibitedUntilResolved: ACCOUNT_SETUP_BLOCKED_ACTIONS,
    },
    next: hasSuggestions
      ? 'STOP. Propose the suggested values and ask the human one concise terminal question to confirm or correct them and to provide any other missing account fields now, then wait and call account_setup with the confirmed or corrected answers. Do not invent placeholders for values the server did not suggest. Do not inspect source files or continue planning, design generation, scaffolding, coding, testing, or QA.'
      : 'STOP. Ask the human one concise terminal question for exactly the missing account fields now, then wait and call account_setup with the real answers. Do not inspect source files or continue planning, design generation, scaffolding, coding, testing, or QA.',
  };
}

type StartupProjectDiscovery = {
  organization: SpalaPrincipal['organizations'][number];
  projects: SpalaProject[];
};

type StartupProjectChoice = Pick<SpalaProject, 'id' | 'name' | 'status' | 'organizationId' | 'appUrl'>;

async function discoverStartupProjects(api: SpalaApiClient, principal: SpalaPrincipal): Promise<StartupProjectDiscovery[]> {
  return Promise.all(principal.organizations.map(async organization => ({
    organization,
    projects: (await api.listProjects({ organizationId: organization.id })).projects,
  })));
}

function startupProjectChoices(discovered: StartupProjectDiscovery[]): StartupProjectChoice[] {
  return discovered.flatMap(entry => entry.projects.map(project => ({
    id: project.id,
    name: project.name,
    status: project.status,
    ...(project.organizationId ? { organizationId: project.organizationId } : {}),
    ...(project.appUrl ? { appUrl: project.appUrl } : {}),
  })));
}

function safeQuotaMetadata(error: SpalaApiError | undefined): Record<string, unknown> {
  if (!error || error.status !== 429) return {};
  return {
    ...(error.upstreamCode ? { upstreamCode: error.upstreamCode } : {}),
    ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
    ...(error.resetAt ? { resetAt: error.resetAt } : {}),
    ...(error.limit ? { limit: { ...error.limit } } : {}),
  };
}

function startupBillingError(error: unknown, config: AppConfig): ToolResult | undefined {
  if (!(error instanceof SpalaApiError)) return undefined;
  const billing = error.category === 'payment_required' || error.category === 'plan_restricted';
  if (!billing) return undefined;
  return json({
    schemaVersion: PUBLIC_MCP_STARTUP_VERSION,
    phase: 'billing_required',
    error: error.code || error.category,
    message: 'Billing is required to continue project discovery. Continue through the safe Spala checkout flow, then retry spala_start.',
    ...safeQuotaMetadata(error),
    nextAction: {
      type: 'continue_checkout',
      ...(error.checkoutUrl ? { checkoutUrl: error.checkoutUrl } : {}),
      pricingUrl: config.pricingUrl,
      dashboardUrl: config.dashboardUrl,
    },
  }, true);
}

function startupFailure(error: unknown): ToolResult {
  const apiError = error instanceof SpalaApiError ? error : undefined;
  return json({
    schemaVersion: PUBLIC_MCP_STARTUP_VERSION,
    phase: 'startup_failed',
    error: apiError?.code || apiError?.category || 'spala_start_failed',
    message: 'Spala startup could not complete. Retry spala_start after the temporary service failure clears.',
    ...(apiError?.status ? { status: apiError.status } : {}),
    ...safeQuotaMetadata(apiError),
    nextAction: {
      tool: 'spala_start',
      reason: 'Retry the authenticated versioned startup flow.',
      ...(apiError?.category === 'organization_selection_required' ? { organizationChoices: apiError.organizationChoices } : {}),
    },
  }, true);
}

async function withAccountSetupLock<T>(subject: string, operation: () => Promise<T>): Promise<T> {
  const previous = accountSetupLocks.get(subject) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => { release = resolve; });
  accountSetupLocks.set(subject, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (accountSetupLocks.get(subject) === current) accountSetupLocks.delete(subject);
  }
}

function requireVerifiedPrincipal(ctx: RequestContext, api: SpalaApiClient | undefined, tool: string): string | ToolResult {
  if (ctx.verifiedPrincipal && api) return ctx.verifiedPrincipal.subject;
  recordTelemetry('mcp_auth_challenge', { source: 'tool', tool });
  return json({
    error: 'authentication_required',
    tool,
    message: `Authenticate with a Spala MCP OAuth token with ${PUBLIC_MCP_SCOPE} scope before using account or project tools.`,
  }, true);
}

function projectAuthMetadata(config: AppConfig): Record<string, unknown> {
  return {
    securitySchemes: [{ type: 'oauth2', scopes: [PUBLIC_MCP_SCOPE] }],
    'spala.ai/auth': {
      required: true,
      tokenValidation: 'Secure server-side validation and request-scoped delegation.',
      available: true,
      missingBearerBehavior: 'HTTP 401 with WWW-Authenticate OAuth challenge',
      invalidBearerBehavior: 'HTTP 401 with WWW-Authenticate OAuth challenge',
      insufficientScopeBehavior: 'HTTP 403 with WWW-Authenticate insufficient_scope challenge',
      upstreamUnavailableBehavior: 'HTTP 503 with a generic error',
      protectedResourceMetadata: `${new URL(PUBLIC_MCP_RESOURCE).origin}/.well-known/oauth-protected-resource/mcp`,
      authorizationServerMetadata: `${new URL(PUBLIC_MCP_RESOURCE).origin}/.well-known/oauth-authorization-server`,
      authorizationEndpoint: `${new URL(PUBLIC_MCP_RESOURCE).origin}/oauth/authorize`,
      dashboardAuthorizationUrl: `${config.dashboardUrl}/mcp/authorize`,
    },
  };
}

export function parseProjectSelector(input: ProjectSelector): ProjectSelector | ToolResult {
  const projectId = input.projectId?.trim();
  const subdomain = input.subdomain?.trim();
  const organizationId = input.organizationId?.trim();
  const client = input.client;
  const profile = input.profile;
  const bootstrapRequestId = input.bootstrapRequestId?.trim();
  const bootstrapChallenge = input.bootstrapChallenge?.trim();
  if (Number(projectId !== undefined) + Number(subdomain !== undefined) !== 1) {
    return json({
      error: 'invalid_project_selector',
      message: 'Provide exactly one of projectId or subdomain.',
    }, true);
  }
  if (projectId !== undefined && organizationId !== undefined) {
    return json({
      error: 'invalid_project_selector',
      message: 'organizationId is allowed only with subdomain; projectId handoff authorization is enforced upstream.',
    }, true);
  }
  if (Boolean(bootstrapRequestId) !== Boolean(bootstrapChallenge)) {
    return json({
      error: 'invalid_project_bootstrap_proof',
      message: 'Provide bootstrapRequestId and bootstrapChallenge together.',
    }, true);
  }
  if (bootstrapRequestId && client !== 'claude-code') {
    return json({
      error: 'invalid_project_bootstrap_proof',
      message: 'Local verifier binding is supported only for Claude Code.',
    }, true);
  }
  const bootstrap = bootstrapRequestId && bootstrapChallenge
    ? { bootstrapRequestId, bootstrapChallenge }
    : {};
  return projectId !== undefined
    ? { projectId, ...(client ? { client } : {}), ...(profile ? { profile } : {}), ...bootstrap }
    : { subdomain, ...(organizationId ? { organizationId } : {}), ...(client ? { client } : {}), ...(profile ? { profile } : {}), ...bootstrap };
}

function requireInstallClient(selector: ProjectSelector): SupportedInstallClient | ToolResult {
  if (selector.client) return selector.client;
  return json({
    error: 'client_selection_required',
    category: 'client_selection_required',
    message: 'Choose one supported agentic workspace client (codex, roo, claude-code, or cursor) before requesting an executable install plan.',
    supportedClients: SUPPORTED_INSTALL_CLIENTS,
    action: { type: 'select_client', argument: 'client' },
  }, true);
}

function projectProvisioningResult(
  handoff: { projectId: string; status: string }, tool: string, input: ProjectSelector,
): ToolResult | undefined {
  const pending = isProjectProvisioning(handoff.status);
  if (!pending && !isProjectProvisioningFailed(handoff.status)) return undefined;
  return json({
    error: pending ? 'project_provisioning' : 'project_provisioning_failed',
    category: pending ? 'provisioning' : 'provisioning_failed',
    status: pending ? 202 : 409,
    projectId: handoff.projectId,
    provisioningState: handoff.status,
    retryable: pending,
    ...(pending ? { retryAfterSeconds: 15, maxAttempts: 20, maxElapsedSeconds: 300 } : {}),
    message: pending
      ? 'Project provisioning is still running. Wait 15 seconds, then retry the same tool. Stop after 5 minutes and report the project ID; do not create another project or wait for a manifest before connecting.'
      : 'Project provisioning failed. Stop retrying and report the project ID to Spala support.',
    action: pending
      ? { type: 'retry_tool', tool, arguments: input }
      : { type: 'contact_support', projectId: handoff.projectId },
  }, true);
}

function safeProjectError(error: unknown, fallback: string, config: AppConfig): ToolResult {
  if (error instanceof SpalaApiError) {
    const planFailure = error.category === 'payment_required' || error.category === 'plan_restricted';
    const capacityText = `${error.code || ''} ${error.message}`;
    const projectCapacityFailure = /project[ _-]?(?:limit|allowance|quota)|(?:limit|allowance|quota)[ _-]?project/i.test(capacityText);
    const organizationCapacityFailure = !projectCapacityFailure
      && /organization[ _-]?(?:limit|allowance|capacity|quota)|(?:limit|allowance|capacity|quota)[ _-]?organization|organization slot/i.test(capacityText);
    const organizationSelection = error.category === 'organization_selection_required';
    const accountSetupRequired = error.code === 'organization_required';
    let action: Record<string, unknown> | undefined;
    if (error.category === 'authentication') {
      action = {
        type: 'reauthenticate_public_mcp',
        authorizationEndpoint: `${new URL(PUBLIC_MCP_RESOURCE).origin}/oauth/authorize`,
        requiredScope: PUBLIC_MCP_SCOPE,
      };
    } else if (accountSetupRequired) {
      action = { type: 'complete_account_setup', statusTool: 'account_status', setupTool: 'account_setup' };
    } else if (organizationSelection) {
      action = { type: 'select_organization', argument: 'organizationId' };
    } else if (projectCapacityFailure) {
      action = {
        type: 'project_capacity_required',
        projectsUrl: `${config.dashboardUrl}/projects?source=mcp-project-create`,
        capacityUrl: `${config.dashboardUrl}/billing?focus=extra-project-slot&source=mcp-project-create`,
        choices: ['remove_existing_project', 'add_project_capacity'],
      };
    } else if (organizationCapacityFailure) {
      action = {
        type: 'organization_capacity_required',
        organizationsUrl: `${config.dashboardUrl}/projects?source=mcp-organization-create`,
        capacityUrl: `${config.dashboardUrl}/billing?focus=extra-organization-slot&source=mcp-organization-create`,
        choices: ['use_existing_organization', 'add_organization_capacity'],
      };
    } else if (planFailure) {
      action = {
        type: 'human_payment_required',
        dashboardUrl: config.dashboardUrl,
        pricingUrl: config.pricingUrl,
      };
    } else if (error.category === 'forbidden') {
      action = { type: 'review_project_access', dashboardUrl: config.dashboardUrl };
    }
    return json({
      error: error.category === 'authentication'
        ? 'reauthentication_required'
        : error.code
          || (projectCapacityFailure ? 'project_capacity_reached' : undefined)
          || (organizationCapacityFailure ? 'organization_capacity_reached' : undefined)
          || error.category,
      category: projectCapacityFailure || organizationCapacityFailure ? 'plan_restricted' : error.category,
      status: error.status,
      message: projectCapacityFailure
        ? 'This organization has reached its project allowance. Existing projects keep working. Stop and ask the human to remove an existing project or add project capacity in the Spala dashboard, then retry this tool.'
        : organizationCapacityFailure
          ? 'This account has reached its organization allowance. Existing organizations keep working. Stop and ask the human to use an existing organization or add organization capacity in the Spala dashboard, then retry this tool.'
        : planFailure
        ? 'Payment or an eligible plan is required. Stop and ask the human to review billing in the Spala dashboard, then retry this tool.'
        : accountSetupRequired
          ? 'The account has no company/workspace organization yet. Call spala_start and follow its nextAction: a personal account gets its workspace from project_create, a company-domain account confirms its company name through account_setup.'
        : error.category === 'authentication'
          ? 'The Spala account session expired or was revoked. Reauthenticate the public MCP, then retry this tool.'
          : error.category === 'forbidden'
            ? 'Account access is required. Stop and ask the human to review project access in the Spala dashboard, then retry this tool.'
            : error.category === 'organization_selection_required'
              ? 'Choose one organization returned for the signed-in account, then retry this tool.'
              : error.category === 'not_found'
                ? 'The requested project was not found or is not available to the signed-in account.'
                : 'The project operation is temporarily unavailable. Retry later.',
      ...safeQuotaMetadata(error),
      ...(error.organizationChoices ? { organizationChoices: error.organizationChoices } : {}),
      ...(action ? { action } : {}),
    }, true);
  }
  return json({ error: fallback, message: 'The project operation could not be completed.' }, true);
}

function byIdOrSubdomain(projects: SpalaProject[], projectId?: string, subdomain?: string): SpalaProject | null {
  return projects.find(project =>
    (projectId && project.id === projectId) ||
    (subdomain && project.subdomain === subdomain)
  ) || null;
}

function projectServerName(projectId: string): string {
  const suffix = createHash('sha256').update(projectId, 'utf8').digest('hex').slice(0, 12);
  return `spala_project_${suffix}`;
}

function projectMcpInstallPlan(
  handoff: Awaited<ReturnType<SpalaApiClient['prepareProjectMcp']>>,
  client: SupportedInstallClient,
  bootstrapProof?: { requestId: string; challenge: string },
) {
  if (!handoff.mcpUrl) throw new Error('Prepared project MCP URL is missing.');
  if (!new URL(handoff.mcpUrl).searchParams.get('scope')) {
    throw new Error('Prepared project MCP URL is missing its authorized scope.');
  }
  const serverName = projectServerName(handoff.projectId);
  if (client === 'a2a') {
    return {
      argv: [],
      command: 'server-side a2a handoff',
      client,
      projectId: handoff.projectId,
      projectUrl: handoff.projectUrl,
      mcpUrl: handoff.mcpUrl,
      serverName,
      exactUrl: true,
      workspaceOnly: false,
      globalInstall: false,
      oneTimeBootstrap: true,
      immediateConsumptionRequired: true,
      bootstrapInput: 'server_side',
      bootstrapExposedInArgv: false,
      execution: { method: 'in_process', shell: false },
      projectOAuthRequired: false,
      credentialMode: 'in_process_after_bootstrap',
      urlSource: 'exact_authenticated_handoff',
      remoteManifestFetch: false,
      expectedOutput: 'An in-process project MCP session bound to the exact authorized handoff.',
    } as const;
  }
  const runnerArgv = client === 'roo'
    ? ['pnpm', 'dlx', projectInstallerSpec()]
    : ['npx', '--yes', projectInstallerSpec()];
  if (client === 'claude-code') {
    const verifierPrepared = Boolean(bootstrapProof && handoff.bootstrapConsumeUrl);
    return {
      argv: [
        ...runnerArgv, 'project', verifierPrepared ? 'bind' : 'prepare',
        '--project-id', handoff.projectId,
        '--project-url', handoff.projectUrl,
        '--url', handoff.mcpUrl,
        '--name', serverName,
        ...(verifierPrepared
          ? [
              '--bootstrap-claim', handoff.bootstrapConsumeUrl!,
              '--bootstrap-request-id', bootstrapProof!.requestId,
            ]
          : []),
        '--client', client,
        '--install-scope', 'workspace',
        '--exact-url', '--yes', '--json',
      ],
      command: verifierPrepared ? 'project bind' : 'project prepare',
      phase: verifierPrepared ? 'redeem_verifier_bound_claim' : 'prepare_local_verifier',
      client,
      projectId: handoff.projectId,
      projectUrl: handoff.projectUrl,
      mcpUrl: handoff.mcpUrl,
      serverName,
      exactUrl: true,
      scopeHandling: 'preserved_from_exact_mcp_url',
      workspaceOnly: true,
      workspaceScope: 'workspace',
      installScope: 'workspace',
      bindingFile: '.spala/project.json',
      globalInstall: false,
      oneTimeBootstrap: verifierPrepared,
      immediateConsumptionRequired: verifierPrepared,
      bootstrapInput: verifierPrepared ? 'pkce_claim_argv' : null,
      bootstrapExposedInArgv: verifierPrepared,
      verifierExposedInArgv: false,
      execution: PROJECT_DIRECT_INSTALL_EXECUTION,
      projectOAuthRequired: false,
      credentialMode: verifierPrepared ? 'local_proxy_after_pkce_claim' : 'local_pkce_prepare',
      shell: false,
      urlSource: 'exact_authenticated_handoff',
      remoteManifestFetch: false,
      expectedOutput: verifierPrepared
        ? 'JSON confirming verifier-bound claim consumption, local credential proxy setup, and workspace binding.'
        : 'JSON containing a non-secret request ID and S256 challenge for the second project_connect call.',
    } as const;
  }
  if (!handoff.bootstrapConsumeUrl) {
    throw new Error(`Project MCP bootstrap was not prepared for ${client}.`);
  }
  return {
    argv: [
      ...runnerArgv, 'project', 'bind',
      '--project-id', handoff.projectId,
      '--project-url', handoff.projectUrl,
      '--url', handoff.mcpUrl,
      '--name', serverName,
      '--client', client,
      '--install-scope', 'workspace',
      '--bootstrap-stdin',
      '--exact-url', '--yes', '--json',
    ],
    command: 'project bind',
    client,
    projectId: handoff.projectId,
    projectUrl: handoff.projectUrl,
    mcpUrl: handoff.mcpUrl,
    serverName,
    exactUrl: true,
    scopeHandling: 'preserved_from_exact_mcp_url',
    workspaceOnly: true,
    workspaceScope: 'workspace',
    installScope: 'workspace',
    bindingFile: '.spala/project.json',
    globalInstall: false,
    oneTimeBootstrap: true,
    immediateConsumptionRequired: true,
    bootstrapInput: 'stdin_single_line',
    bootstrapExposedInArgv: false,
    execution: PROJECT_INSTALL_EXECUTION,
    projectOAuthRequired: false,
    credentialMode: 'local_proxy_after_bootstrap',
    shell: false,
    urlSource: 'exact_authenticated_handoff',
    remoteManifestFetch: false,
    expectedOutput: 'JSON confirming one-time bootstrap consumption, local credential proxy setup, and the workspace binding.',
  } as const;
}

const PROJECT_MCP_INSTALL_NEXT_STEPS = [
  'Start installPlan.argv immediately as a direct process from the intended local project root with tty:true and shell:false.',
  'Wait for the process tool to report a running process, then use the process stdin tool to send bootstrap.consumeUrl plus a newline. Never place it in shell text or argv.',
  'Confirm the installer created or updated .spala/project.json and did not install this project MCP globally.',
  'Confirm the installer consumed the bootstrap URL and configured its local credential proxy. Do not store, inspect, print, or reuse the bootstrap URL.',
  'Do not start native or manual project OAuth for this agentic flow. Manual UI OAuth is separate.',
  'Call mcp_get_onboarding on the newly added project MCP.',
  'Follow the installer JSON reload instruction for the selected client.',
  SPALA_BACKEND_INTENT.setupOnly,
  SPALA_BACKEND_INTENT.buildRequest,
] as const;

function claudeCodeProjectMcpNextSteps(verifierPrepared: boolean): readonly string[] {
  return verifierPrepared
    ? [
        'Run installPlan.argv as a direct process from the intended local project root. The claim is verifier-bound; no process stdin or browser OAuth is required.',
        'Confirm the installer consumed the claim, configured its local credential proxy, and created .spala/project.json without storing the claim or verifier there.',
        'Reload Claude Code so the workspace project MCP becomes available.',
        'Call spala_start on the newly added project MCP. Do not start native or manual project OAuth.',
        SPALA_BACKEND_INTENT.setupOnly,
        SPALA_BACKEND_INTENT.buildRequest,
      ]
    : [
        'Run installPlan.argv as a direct process from the intended local project root. It stores a verifier locally and returns only a non-secret request ID and S256 challenge.',
        'Call project_connect again with the same project and client plus authorizationRequest.requestId as bootstrapRequestId and authorizationRequest.challenge as bootstrapChallenge.',
        'Do not reload Claude Code or start project OAuth until the verifier-bound bind command from the second response succeeds.',
      ];
}

async function resolveProjectId(
  api: SpalaApiClient,
  selector: ProjectSelector,
  verifiedPrincipal: SpalaPrincipal,
): Promise<{ project?: SpalaProject; projectId: string } | null> {
  if (selector.projectId) {
    for (const organization of verifiedPrincipal.organizations) {
      const listed = await api.listProjects({ organizationId: organization.id });
      const project = byIdOrSubdomain(listed.projects, selector.projectId);
      if (project) return { project, projectId: project.id };
    }
    return null;
  }
  const listed = await api.listProjects({ organizationId: selector.organizationId });
  const project = byIdOrSubdomain(listed.projects, undefined, selector.subdomain);
  return project ? { project, projectId: project.id } : null;
}

/** The project's own address when it has one. The site is already live, so a failed lookup only means the shared link is returned. */
export async function publishedSiteUrl(
  api: SpalaApiClient,
  projectId: string,
  verifiedPrincipal: SpalaPrincipal,
  sharedUrl: string | null,
): Promise<string | null> {
  const appUrl = await resolveProjectId(api, { projectId }, verifiedPrincipal)
    .then(resolved => resolved?.project?.appUrl, () => undefined);
  return appUrl ? `${appUrl.replace(/\/+$/, '')}/` : sharedUrl;
}

async function resolveHandoff(
  api: SpalaApiClient,
  selector: ProjectSelector,
  verifiedPrincipal: SpalaPrincipal,
): Promise<{ project?: SpalaProject; handoff: Awaited<ReturnType<SpalaApiClient['getProjectHandoff']>> } | null> {
  const resolved = await resolveProjectId(api, selector, verifiedPrincipal);
  if (!resolved) return null;
  return { project: resolved.project, handoff: await api.getProjectHandoff(resolved.projectId) };
}

async function prepareHandoff(
  api: SpalaApiClient,
  selector: ProjectSelector,
  client: SupportedInstallClient,
  verifiedPrincipal: SpalaPrincipal,
): Promise<{ project?: SpalaProject; handoff: Awaited<ReturnType<SpalaApiClient['prepareProjectMcp']>> } | null> {
  const resolved = await resolveProjectId(api, selector, verifiedPrincipal);
  if (!resolved) return null;
  const bootstrapProof = selector.bootstrapRequestId && selector.bootstrapChallenge
    ? { requestId: selector.bootstrapRequestId, challenge: selector.bootstrapChallenge }
    : undefined;
  return {
    project: resolved.project,
    handoff: await api.prepareProjectMcp(resolved.projectId, client, bootstrapProof, selector.profile || 'full'),
  };
}

// Server-level instructions are a factual summary of this server's own tools. Directory policy forbids
// instructions about model behaviour, other tools or external instruction sources here; step-by-step
// agent workflow (installer, readiness, project handoff) is returned by spala_get_onboarding and spala_start.
export const SERVER_INSTRUCTIONS = [
  'Spala Public MCP (mcp.spala.ai) for the Spala managed backend platform.',
  'Without sign-in: spala_help, spala_get_onboarding, spala_get_tool_map, docs_search, template_list and addon_list describe Spala and search its documentation, backend templates and addons.',
  'With OAuth sign-in to a Spala account: spala_start reports account readiness, organizations, projects and one recommended next action; account_setup, organization_create and project_create add records; project_list, project_select, project_get_public_context and project_get_mcp_manifest read project details; project_connect prepares a project for a coding agent; project_staging_database gives a project a separate empty staging database.',
  'Write tools add records, prepare a connection or, after confirm true, move the Spala app to a staging database; none delete data. A personal account needs no setup question; a company-domain account confirms its suggested company name once.',
  'Access tokens are never returned, logged or placed in URLs.',
] as const;

export function createSpalaPublicMcpServer(config: AppConfig, api?: SpalaApiClient, ctx: RequestContext = {}): McpServer {
  const server = new McpServer({
    name: 'Spala Public MCP',
    version: '0.1.1',
  }, {
    instructions: (ctx.surface === 'connector' ? CONNECTOR_SERVER_INSTRUCTIONS : SERVER_INSTRUCTIONS).join('\n'),
  });
  const connectorSurface = ctx.surface === 'connector';

  server.tool('spala_help', TOOL_DESCRIPTIONS.spalaHelp, {}, async () => text(connectorSurface ? [
    '# Spala Public MCP',
    '',
    'Spala is a managed backend platform for applications built with AI coding agents: Postgres database, REST API endpoints, authentication and ownership rules, file storage, scheduled jobs and addons.',
    '',
    'It also hosts the web page of the app next to its API, so a complete app with one live link can be built in this conversation.',
    '',
    'Here you can search the Spala documentation, templates and addons without signing in. After OAuth sign-in you can check account readiness, list organizations and projects, and create an organization or a project.',
    'Inside a project, spala_app_read with only a projectId lists what can be done; spala_app_read and spala_app_build run those project tools (models, endpoints, auth rules, validation, tests, publishing) with your own project access, and spala_website_publish puts the page you wrote live.',
    '',
    `Dashboard: ${config.dashboardUrl}`,
    `Docs: ${config.docsUrl}`,
  ].join('\n') : [
    '# Spala Public MCP',
    '',
    'Spala is the backend control layer for AI-built apps.',
    '',
    '## Intent boundary',
    '',
    SPALA_BACKEND_INTENT_TEXT,
    CLAUDE_CODE_READINESS_TEXT,
    '',
    'Use this public MCP to discover Spala, list templates/addons/docs, manage authenticated projects, and obtain exact project MCP handoffs.',
      `Public tools are anonymous. Account and project tools require a ${PUBLIC_MCP_SCOPE}-scoped Spala MCP OAuth bearer and use secure server-side delegation.`,
    '',
    'Use the project MCP for backend changes: models, endpoints, auth, logic, validation, publish, and review.',
    '',
    `Public MCP: ${config.publicBaseUrl}/mcp`,
    `Native agent integrations: ${AGENT_INTEGRATIONS_REPOSITORY}`,
    'Agent start: https://spala.ai/agents.md',
    `Public MCP docs: ${config.docsUrl}`,
    `Dashboard: ${config.dashboardUrl}`,
    `Docs: ${config.docsUrl}`,
  ].join('\n')));

  server.tool('spala_get_onboarding', TOOL_DESCRIPTIONS.onboarding, { installerVersion: z.string().max(64).optional().describe('Known project proxy installer version, not the MCP client application version. Never read credentials to obtain it.') }, async ({ installerVersion }) => json({
    installerUpdate: installerUpdate(installerVersion),
    product: 'Spala',
    publicMcpRole: 'Agent discovery, public docs/templates/addons lookup, OAuth metadata, authenticated project management, and exact project MCP handoff.',
    projectMcpRole: 'Build and operate one Spala backend project.',
    intentBoundary: SPALA_BACKEND_INTENT,
    workflow: [
      'Use spala_get_tool_map or search docs/templates/addons only when broader compatibility or discovery detail is needed.',
      'Keep product mentions, factual questions, comparisons, research, and tests performed through another client on the anonymous discovery path. Never start OAuth or an installer for those requests.',
      `Only when the user explicitly asks this current MCP client to access their Spala account or project, authenticate with ${PUBLIC_MCP_SCOPE} scope and call spala_start as the first protected tool before source files, planning, or coding.`,
      CLAUDE_CODE_READINESS_TEXT,
      `Before running any public init or login command, inspect only that command text. If it contains an exact older @spala-ai/mcp-install version, replace only its package spec with ${INSTALLER_MAINTENANCE_SPEC}. Do not inspect local skills or credential files, and do not rewrite project_connect installPlan.argv.`,
      'Follow only the returned nextAction. Call spala_start again only when that action explicitly asks for it after a state transition such as account or organization creation.',
      'If setup is required (a company-domain account with no organization), propose the suggested company name in one concise question and call account_setup. Otherwise ask nothing: name the first project from what the user asked to build and call project_create, which also creates a personal workspace when the account has none.',
      'If .spala/project.json exists in the current workspace, verify and reuse that exact accessible project. Otherwise present all returned projects and let the user select one, or ask for a new project name. Never silently choose an existing project.',
      `Choose one installer client: ${SUPPORTED_INSTALL_CLIENTS.join(', ')}.`,
      'Call project_connect with client. The authenticated control plane returns the existing temporary project entry handoff; public MCP then enables MCP and prepares the authentication mode required by that client on the exact project backend.',
      'Run installPlan.argv from the intended project root and follow its returned execution contract. Codex, Roo, and Cursor use process stdin; Claude Code prepares a local verifier, then calls project_connect again to redeem a verifier-bound claim.',
      'All supported clients use a project-scoped local credential proxy after delegated connection. Do not start native project OAuth for this agentic flow.',
      'Follow the installer JSON reload instruction for the selected client.',
      'If the user asked only to install, connect, configure, or set up Spala, stop after verifying the project MCP connection. Do not write application code or mutate project resources.',
      'Only continue when the user separately requested implementation, and only after account setup and project MCP verification are complete. Keep all backend work in Spala project MCP; do not scaffold a competing local backend.',
      'On the verified project MCP call spala_start, follow its mandatory inspections, and load only its focused skill when needed. Legacy onboarding and tool-map calls remain optional compatibility tools.',
    ],
    supportedInstallerClients: SUPPORTED_INSTALL_CLIENTS,
    agentIntegrations: {
      repository: AGENT_INTEGRATIONS_REPOSITORY,
      role: 'Preferred reviewed native integration package for supported coding-agent clients.',
      clients: AGENT_INTEGRATIONS_CLIENTS,
      includesPublicMcp: true,
      includesReviewedSkills: true,
      credentialsBundled: false,
      projectMcpUrlsBundled: false,
    },
    urls: {
      publicMcp: `${config.publicBaseUrl}/mcp`,
      agentIntegrations: AGENT_INTEGRATIONS_REPOSITORY,
      agentStart: 'https://spala.ai/agents.md',
      mcpProfile: config.docsUrl,
      publicMcpDocs: config.docsUrl,
      npmInstaller: 'https://www.npmjs.com/package/@spala-ai/mcp-install',
      launchKit: 'https://spala.ai/launch-kit/',
      security: 'https://spala.ai/security/',
      dashboard: config.dashboardUrl,
      docs: config.docsUrl,
    },
    handoffExample: {
      projectId: 'proj_xxx',
      name: 'Example Project',
      mcpUrl: 'https://returned-by-spala.example/mcp?scope=builder%2Cproject%2Cdata',
      transport: 'streamable-http',
      note: 'Shape example only. Real URLs are returned exclusively by the authenticated mcp-handoff endpoint.',
    },
  }));

  server.tool('spala_get_tool_map', TOOL_DESCRIPTIONS.toolMap, {}, async () => json({
    publicMcp: {
      host: 'mcp.spala.ai',
      tools: {
        discovery: ['spala_help', 'spala_get_onboarding', 'spala_get_tool_map', 'docs_search', 'template_list', 'addon_list'],
        startup: ['spala_start'],
        account: ['account_status', 'account_setup', 'organization_create'],
        projectHandoff: ['project_list', 'project_create', 'project_staging_database', 'project_connect', 'project_select', 'project_get_mcp_manifest', 'project_get_public_context'],
      },
      toolCapabilities: [...PUBLIC_TOOL_CAPABILITIES, ...projectToolCapabilities(config)],
      authRequiredTools: projectToolCapabilities(config).map(tool => tool.name),
      authFailureHint: `Missing or invalid bearer returns HTTP 401; missing ${PUBLIC_MCP_SCOPE} scope returns HTTP 403; temporary service failures return HTTP 503.`,
      projectHandoffStatus: {
        available: true,
        code: 'enabled',
        reason: 'Project connect prepares MCP server-side and returns exact workspace-only URLs plus a client-specific binding plan.',
      },
      intentBoundary: SPALA_BACKEND_INTENT,
      urlResolution: {
        rule: 'Do not hardcode, construct, append, or infer project MCP URL patterns.',
        preferredSource: 'Authenticated project handoff returned by Spala.',
        returnedBy: ['project_connect', 'project_select', 'project_get_mcp_manifest', 'project_get_public_context'],
        useField: 'mcpUrl',
        forbidden: ['derived project slugs', 'guessed hosts'],
      },
      installer: {
        nativeIntegrations: {
          repository: AGENT_INTEGRATIONS_REPOSITORY,
          clients: AGENT_INTEGRATIONS_CLIENTS,
          preferredForInitialSetup: true,
          purpose: 'Install the reviewed local Spala skills and configure the public MCP through each client native plugin or extension format.',
        },
        package: '@spala-ai/mcp-install',
        version: projectInstallerVersion(),
        spec: projectInstallerSpec(),
        maintenanceSpec: INSTALLER_MAINTENANCE_SPEC,
        maintenancePolicy: 'Before public init or login, replace an exact older installer package spec in that command with the npm latest channel. Execute project_connect bind argv unchanged because project binding remains exact-version pinned.',
        clientArgument: 'client',
        supportedClients: SUPPORTED_INSTALL_CLIENTS,
        omittedClientBehavior: 'client_selection_required without installPlan',
        command: 'project bind',
        workspaceScope: 'workspace',
        bindingFile: '.spala/project.json',
        globalProjectInstallAllowed: false,
        clientModes: {
          bootstrap: {
            clients: ['codex', 'roo', 'cursor'],
            argument: '--bootstrap-stdin',
            execution: PROJECT_INSTALL_EXECUTION,
            credentialMode: 'local_proxy',
            projectOAuthRequired: false,
          },
          claudeCode: {
            clients: ['claude-code'],
            execution: PROJECT_DIRECT_INSTALL_EXECUTION,
            credentialMode: 'local_proxy_after_pkce_claim',
            projectOAuthRequired: false,
          },
        },
        bootstrapHandling: 'Codex, Roo, and Cursor consume an opaque one-time claim through process stdin. Claude Code creates a local verifier first, then redeems a verifier-bound one-time claim without browser OAuth; the verifier never appears in argv.',
        exactUrlBehavior: 'Pass the exact clean mcpUrl with --exact-url so the installer never injects or changes scope.',
      },
      projectCreate: 'Creates a real Spala project through the authenticated platform API.',
      oauth: {
        protectedResourceMetadata: `${config.publicBaseUrl}/.well-known/oauth-protected-resource/mcp`,
        authorizationServerMetadata: `${config.publicBaseUrl}/.well-known/oauth-authorization-server`,
        authorizationEndpoint: `${config.publicBaseUrl}/oauth/authorize`,
        dashboardAuthorizationUrl: `${config.dashboardUrl}/mcp/authorize`,
        tokenEndpoint: `${config.publicBaseUrl}/oauth/token`,
        scope: PUBLIC_MCP_SCOPE,
      },
    },
    projectMcp: {
      host: 'resolved Spala project runtime',
      role: 'Project-scoped backend builder MCP.',
      firstCalls: ['spala_start', 'mandatory inspections returned by spala_start', 'focused mcp_get_skill only when needed'],
      handoffExample: {
        projectId: 'proj_xxx',
        name: 'Example Project',
        mcpUrl: 'https://returned-by-spala.example/mcp?scope=builder%2Cproject%2Cdata',
        transport: 'streamable-http',
      },
    },
  }));

  server.tool('docs_search', TOOL_DESCRIPTIONS.docsSearch, {
    query: z.string().default(''),
    limit: z.number().int().min(1).max(20).default(5),
  }, async ({ query, limit }) => json({ query, results: searchCatalog(docsIndex, query, limit) }));

  server.tool('template_list', TOOL_DESCRIPTIONS.templateList, {
    query: z.string().default(''),
    limit: z.number().int().min(1).max(50).default(20),
  }, async ({ query, limit }) => json({ query, templates: searchCatalog(templateCatalog, query, limit) }));

  server.tool('addon_list', TOOL_DESCRIPTIONS.addonList, {
    query: z.string().default(''),
    limit: z.number().int().min(1).max(50).default(20),
  }, async ({ query, limit }) => json({ query, addons: searchCatalog(addonCatalog, query, limit) }));

  server.registerTool('spala_start', {
    description: connectorSurface ? CONNECTOR_START_DESCRIPTION : TOOL_DESCRIPTIONS.spalaStart,
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, async () => {
    const auth = requireVerifiedPrincipal(ctx, api, 'spala_start');
    if (typeof auth !== 'string') return auth;
    const principal = ctx.verifiedPrincipal!;
    const missingFields = missingAccountSetupFields(principal);
    if (missingFields.length > 0) {
      recordTelemetry('spala_start', { phase: 'account_setup_required' });
      // Names are optional, so a derived first and last name ride along as suggestions only.
      const suggestedArguments = accountSetupSuggestions(principal, [
        ...missingFields,
        ...(!principal.user.firstName ? ['firstName' as const] : []),
        ...(!principal.user.lastName ? ['lastName' as const] : []),
      ]);
      // Without an organization there are no projects yet, so the first project name can be confirmed in the same question.
      const suggestedProjectName = principal.organizations.length === 0
        ? deriveStartupDefaults(principal, { projectCount: 0 }).projectName
        : undefined;
      const suggestedDefaults = { ...suggestedArguments, ...(suggestedProjectName ? { projectName: suggestedProjectName } : {}) };
      const hasSuggestions = Object.keys(suggestedDefaults).length > 0;
      // An incomplete profile does not mean the account has no projects: an empty list here reads as "none yet".
      // Discover read-only when organizations exist; if that fails, say the list is unknown instead of empty.
      let projectsKnown = principal.organizations.length === 0;
      let projects: StartupProjectChoice[] = [];
      if (!projectsKnown) {
        try {
          projects = startupProjectChoices(await discoverStartupProjects(api!, principal));
          projectsKnown = true;
        } catch {
          projectsKnown = false;
        }
      }
      return json({
        schemaVersion: PUBLIC_MCP_STARTUP_VERSION,
        phase: 'account_setup_required',
        authenticated: true,
        backendProvider: 'Spala',
        user: principal.user,
        accountSetup: { state: 'required', missingFields },
        ...(hasSuggestions ? { suggestedDefaults } : {}),
        organizations: principal.organizations,
        ...(projectsKnown
          ? { projects }
          : { projectsUnavailable: 'Projects could not be listed until account setup is complete. Do not tell the user they have no projects; call project_list after account_setup.' }),
        installerMaintenance: connectorSurface ? CONNECTOR_INSTALLER_MAINTENANCE : installerMaintenance(),
        nextAction: {
          tool: 'account_setup',
          requiredFields: missingFields,
          arguments: {},
          ...(Object.keys(suggestedArguments).length > 0 ? { suggestedArguments } : {}),
          ...(hasSuggestions ? { confirmWithUser: true, rule: SUGGESTED_DEFAULTS_RULE } : {}),
        },
      });
    }

    try {
      const discovered = await discoverStartupProjects(api!, principal);
      const projects = startupProjectChoices(discovered);
      const oneOrganization = principal.organizations.length === 1;
      // No organization here means a personal mailbox: its workspace is created with the first project.
      const automaticWorkspaceName = principal.organizations.length === 0 ? personalWorkspaceName(principal) : undefined;
      const hasProjects = projects.length > 0;
      const suggestedProjectName = deriveStartupDefaults(principal, { projectCount: projects.length }).projectName;
      const phase = hasProjects
        ? 'project_choice_required'
        : oneOrganization || automaticWorkspaceName
          ? 'project_name_required'
          : 'organization_choice_required';
      const nextAction = hasProjects
        ? {
            type: 'ask_user_project_choice',
            choicesSource: 'projects',
            projectCount: projects.length,
            allowCreateProject: true,
            allowCreateOrganization: true,
            ...(connectorSurface
              ? { afterSelectionTool: 'spala_app_read' }
              : {
                  afterSelectionTool: 'project_connect',
                  rule: 'Do not automatically choose an existing project unless a valid local .spala/project.json binding identifies it.',
                }),
          }
        : automaticWorkspaceName
          ? {
              type: 'create_first_project',
              createTool: 'project_create',
              suggestedProjectName,
              workspaceName: automaticWorkspaceName,
              confirmWithUser: false,
              rule: `${FIRST_PROJECT_NAME_RULE} project_create also creates the personal workspace "${automaticWorkspaceName}"; no company or workspace name is needed.`,
            }
        : oneOrganization
          ? {
              type: 'create_first_project',
              organizationId: principal.organizations[0]!.id,
              createTool: 'project_create',
              allowCreateOrganization: true,
              suggestedProjectName,
              confirmWithUser: false,
              rule: FIRST_PROJECT_NAME_RULE,
            }
          : {
              type: 'ask_user_organization_choice',
              choices: principal.organizations,
              allowCreateOrganization: true,
              then: 'Ask for the new project name and call project_create with the selected organizationId.',
            };
      recordTelemetry('spala_start', { phase });
      return json({
        schemaVersion: PUBLIC_MCP_STARTUP_VERSION,
        phase,
        authenticated: true,
        backendProvider: 'Spala',
        user: principal.user,
        accountSetup: { state: 'ready', missingFields: [] },
        selectedOrganizationId: oneOrganization ? principal.organizations[0]!.id : undefined,
        ...(phase === 'project_name_required' ? { suggestedProjectName } : {}),
        organizations: discovered.map(entry => ({
          ...entry.organization,
          projectCount: entry.projects.length,
        })),
        projects,
        ...(hasProjects && !connectorSurface ? { projectHandoff: PROJECT_HANDOFF_COVERAGE } : {}),
        installerMaintenance: connectorSurface ? CONNECTOR_INSTALLER_MAINTENANCE : installerMaintenance(),
        nextAction,
      });
    } catch (error) {
      const billing = startupBillingError(error, config);
      recordTelemetry('spala_start', { ok: false, phase: billing ? 'billing_required' : 'startup_failed', code: telemetryErrorCode(error) });
      return billing || startupFailure(error);
    }
  });

  server.registerTool('account_status', {
    description: TOOL_DESCRIPTIONS.accountStatus,
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, async () => {
    const auth = requireVerifiedPrincipal(ctx, api, 'account_status');
    if (typeof auth !== 'string') return auth;
    const principal = ctx.verifiedPrincipal!;
    const missingFields = missingAccountSetupFields(principal);
    const accountReady = missingFields.length === 0;
    return json({
      authenticated: true,
      tokenStatus: 'active',
      ...(ctx.oauthResource ? { oauthResource: ctx.oauthResource } : {}),
      subject: principal.subject,
      user: principal.user,
      organizations: principal.organizations,
      accountSetup: {
        state: accountReady ? 'ready' : 'required',
        missingFields,
        nextTool: accountReady ? undefined : 'account_setup',
      },
      ...(accountReady
        ? { next: 'Ask for or confidently derive a real project name, then reuse .spala/project.json or call project_list before project_create.' }
        : accountSetupGate(missingFields, accountSetupSuggestions(principal, missingFields))),
    });
  });

  server.registerTool('account_setup', {
    description: TOOL_DESCRIPTIONS.accountSetup,
    inputSchema: {
      firstName: z.string().trim().min(1).max(120).optional(),
      lastName: z.string().trim().min(1).max(120).optional(),
      companyName: z.string().trim().min(1).max(120).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, async (input) => {
    const auth = requireVerifiedPrincipal(ctx, api, 'account_setup');
    if (typeof auth !== 'string') return auth;
    const principal = ctx.verifiedPrincipal!;
    const missingFields = missingAccountSetupFields(principal);
    const stillMissing = missingFields.filter(field => !input[field]?.trim());
    if (stillMissing.length > 0) {
      const suggestions = accountSetupSuggestions(principal, stillMissing);
      return json({
        error: 'account_data_required',
        category: 'account_setup_required',
        message: 'Ask the human for the missing account data in one concise terminal question, then retry account_setup.',
        missingFields: stillMissing,
        action: { type: 'ask_human_for_account_data', fields: stillMissing },
        rule: Object.keys(suggestions).length > 0
          ? 'Use real user-provided or explicitly known values, or server-suggested values the user confirmed. Do not invent placeholders.'
          : 'Use real user-provided or explicitly known values. Do not invent placeholders.',
        ...accountSetupGate(stillMissing, suggestions),
      }, true);
    }
    try {
      const setup = await withAccountSetupLock(principal.subject, () => api!.setupAccount(input));
      ctx.verifiedPrincipal = setup.principal;
      return json({
        accountSetup: 'complete',
        profileUpdated: setup.profileUpdated,
        organizationCreated: setup.organizationCreated,
        user: setup.principal.user,
        organization: setup.organization,
        nextAction: {
          type: 'call_tool',
          tool: 'spala_start',
          reason: 'Continue the versioned startup flow with the completed account and organization state.',
        },
      });
    } catch (error) {
      return safeProjectError(error, 'account_setup_failed', config);
    }
  });

  server.registerTool('organization_create', {
    description: TOOL_DESCRIPTIONS.organizationCreate,
    inputSchema: {
      name: z.string().trim().min(1).max(120),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, async ({ name }) => {
    const auth = requireVerifiedPrincipal(ctx, api, 'organization_create');
    if (typeof auth !== 'string') return auth;
    try {
      const organization = await api!.createOrganization({ name });
      ctx.verifiedPrincipal = {
        ...ctx.verifiedPrincipal!,
        organizations: [...ctx.verifiedPrincipal!.organizations, organization],
      };
      return json({
        organization,
        created: true,
        nextAction: { tool: 'spala_start', reason: 'Rediscover organizations and projects with the new organization safely scoped.' },
      });
    } catch (error) {
      return safeProjectError(error, 'organization_create_failed', config);
    }
  });

  server.registerTool('project_list', {
    description: TOOL_DESCRIPTIONS.projectList,
    inputSchema: {
      organizationId: z.string().trim().min(1).max(256).optional(),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, async (input) => {
    const auth = requireVerifiedPrincipal(ctx, api, 'project_list');
    if (typeof auth !== 'string') return auth;
    try {
      return json(await api!.listProjects(input));
    } catch (error) {
      return safeProjectError(error, 'project_list_failed', config);
    }
  });

  server.registerTool('project_create', {
    description: TOOL_DESCRIPTIONS.projectCreate,
    inputSchema: {
      name: z.string().trim().min(1).max(120),
      organizationId: z.string().trim().min(1).max(256).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, async (input) => {
    const auth = requireVerifiedPrincipal(ctx, api, 'project_create');
    if (typeof auth !== 'string') return auth;
    try {
      // A personal mailbox with no workspace gets one here, so the first build needs no setup question.
      let workspaceCreated: { id: string; name: string } | undefined;
      let projectInput = input;
      const principal = ctx.verifiedPrincipal!;
      const workspaceName = principal.organizations.length === 0 && !input.organizationId
        ? personalWorkspaceName(principal)
        : undefined;
      if (workspaceName) {
        const defaults = deriveStartupDefaults(principal);
        const setup = await withAccountSetupLock(principal.subject, () => api!.setupAccount({
          companyName: workspaceName,
          ...(defaults.firstName ? { firstName: defaults.firstName } : {}),
          ...(defaults.lastName ? { lastName: defaults.lastName } : {}),
        }));
        ctx.verifiedPrincipal = setup.principal;
        if (setup.organization) {
          projectInput = { ...input, organizationId: setup.organization.id };
          if (setup.organizationCreated) workspaceCreated = { id: setup.organization.id, name: setup.organization.name || workspaceName };
        }
      }
      const created = await api!.createProject(projectInput);
      recordTelemetry('project_create', { ok: true });
      return json({
        ...created,
        ...(workspaceCreated ? { workspaceCreated } : {}),
        created: true,
        mcpUrlResolved: false,
        provisioning: {
          state: created.project.status,
          exactHandoffReady: false,
          message: 'Project creation completed, but an exact project MCP handoff is not ready yet.',
          retry: connectorSurface ? {
            tool: 'project_list',
            arguments: { organizationId: created.project.organizationId },
            retryAfterSeconds: 15,
            maxAttempts: 20,
            maxElapsedSeconds: 300,
            instruction: 'Provisioning finishes in the background; project_list shows the status.',
          } : {
            tool: 'project_get_public_context',
            arguments: { projectId: created.project.id },
            retryAfterSeconds: 15,
            maxAttempts: 20,
            maxElapsedSeconds: 300,
            instruction: 'Wait 15 seconds before retrying. Stop after 5 minutes and report the project ID. Once active, call project_connect; it enables MCP. Do not wait for a manifest or create another project.',
          },
        },
        next: connectorSurface
          ? 'The project is created in the Spala account. Building inside it is done separately in a coding agent.'
          : 'Call project_connect with the created project ID and one supported agentic workspace client (codex, roo, claude-code, or cursor). It will prepare MCP server-side when provisioning is ready.',
      });
    } catch (error) {
      recordTelemetry('project_create', { ok: false, code: telemetryErrorCode(error) });
      return safeProjectError(error, 'project_create_failed', config);
    }
  });

  server.registerTool('project_staging_database', {
    description: TOOL_DESCRIPTIONS.projectStagingDatabase,
    inputSchema: {
      projectId: z.string().trim().min(1).max(256),
      confirm: z.boolean().default(false),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, async ({ projectId, confirm }) => {
    const auth = requireVerifiedPrincipal(ctx, api, 'project_staging_database');
    if (typeof auth !== 'string') return auth;
    const call = { tool: 'project_staging_database', arguments: { projectId, confirm: true } };
    try {
      const result = await runStagingDatabase(
        api!,
        { projectId, confirm },
        connectorSurface ? { tool: 'spala_app_build', arguments: call } : call,
      );
      recordTelemetry('project_staging_database', {
        outcome: result.outcome,
        // An unknown result is recorded as neither success nor failure.
        ...(result.outcome === 'unknown' ? {} : { ok: !result.isError }),
        ...(result.error ? { code: telemetryErrorCode(result.error) } : {}),
      });
      return json(result.body, result.isError);
    } catch (error) {
      recordTelemetry('project_staging_database', { ok: false, code: telemetryErrorCode(error) });
      return safeProjectError(error, 'project_staging_database_failed', config);
    }
  });

  const connectProject = async (input: ProjectSelector, tool: 'project_connect' | 'project_select'): Promise<ToolResult> => {
    const selector = parseProjectSelector(input);
    if ('content' in selector) return selector;
    const auth = requireVerifiedPrincipal(ctx, api, tool);
    if (typeof auth !== 'string') {
      recordTelemetry('project_connect', { ok: false, outcome: 'auth_required', tool });
      return auth;
    }
    const client = requireInstallClient(selector);
    if (typeof client !== 'string') {
      recordTelemetry('project_connect', { outcome: 'client_selection_required', tool });
      return client;
    }
    try {
      const resolved = await prepareHandoff(api!, selector, client, ctx.verifiedPrincipal!);
      if (!resolved) {
        recordTelemetry('project_connect', { ok: false, outcome: 'project_not_found', client, tool });
        return json({ error: 'project_not_found' }, true);
      }
      const { handoff } = resolved;
      const provisioning = projectProvisioningResult(handoff, tool, input);
      if (provisioning) return provisioning;
      if (!handoff.mcpEnabled || !handoff.mcpUrl) {
        recordTelemetry('project_connect', { ok: false, outcome: 'mcp_not_ready', client, tool });
        return json({
          error: 'project_mcp_not_ready',
          projectId: handoff.projectId,
          status: handoff.status,
          message: 'The authenticated project handoff completed, but the project MCP is not ready yet.',
          action: { type: 'retry_tool', tool, arguments: input },
        }, true);
      }
      const bootstrapProof = selector.bootstrapRequestId && selector.bootstrapChallenge
        ? { requestId: selector.bootstrapRequestId, challenge: selector.bootstrapChallenge }
        : undefined;
      const installPlan = projectMcpInstallPlan(handoff, client, bootstrapProof);
      const serverSideA2a = client === 'a2a';
      const claudeCode = client === 'claude-code';
      const claudeVerifierPrepared = claudeCode && Boolean(bootstrapProof && handoff.bootstrapConsumeUrl);
      const { bootstrapConsumeUrl: _bootstrapConsumeUrl, ...publicHandoff } = handoff;
      const responseHandoff = serverSideA2a
        ? { ...publicHandoff, mcpUrl: installPlan.mcpUrl }
        : publicHandoff;
      recordTelemetry('project_connect', { outcome: 'plan_issued', client, tool });
      return json({
        project: resolved.project,
        handoff: responseHandoff,
        mcpUrl: serverSideA2a ? installPlan.mcpUrl : handoff.mcpUrl,
        toolProfile: selector.profile || 'full',
        serverName: installPlan.serverName,
        transport: 'streamable-http',
        preparedByProjectBackend: true,
        bootstrapPreparedByProjectBackend: Boolean(handoff.bootstrapConsumeUrl),
        workspaceOnly: !serverSideA2a,
        connectionMode: serverSideA2a ? 'server_side_a2a' : 'workspace_install',
        compatibilityAlias: tool === 'project_select' ? 'project_connect' : undefined,
        installPlan,
        bootstrap: {
          oneTime: claudeCode ? claudeVerifierPrepared : true,
          immediateConsumptionRequired: claudeCode ? claudeVerifierPrepared : true,
          ...(!claudeCode ? { consumeUrl: handoff.bootstrapConsumeUrl } : {}),
          input: claudeCode
            ? (claudeVerifierPrepared ? 'verifier_bound_claim_argv' : 'local_verifier_prepare')
            : 'stdin_single_line',
          exposedInInstallArgv: claudeVerifierPrepared,
          verifierExposedInInstallArgv: false,
          publicMcpFetchesUrl: false,
          projectOAuthRequired: false,
        },
        nextSteps: serverSideA2a
          ? [
              'Consume bootstrap.consumeUrl immediately inside the A2A service.',
              'Use only the exact returned mcpUrl for this authorized project session.',
              'Never expose, persist, print, or return the bootstrap URL or exchanged credential.',
            ]
          : claudeCode
            ? claudeCodeProjectMcpNextSteps(claudeVerifierPrepared)
            : PROJECT_MCP_INSTALL_NEXT_STEPS,
        intentBoundary: SPALA_BACKEND_INTENT,
        rule: serverSideA2a
          ? 'Consume the one-time bootstrap server-side and use the exact mcpUrl only for this authorized A2A project session.'
          : 'Use this exact clean mcpUrl only in the bound workspace. Never guess the URL or install this project MCP globally.',
      });
    } catch (error) {
      recordTelemetry('project_connect', { ok: false, outcome: 'error', client, tool, code: telemetryErrorCode(error) });
      return safeProjectError(error, `${tool}_failed`, config);
    }
  };

  server.registerTool('project_connect', {
    description: TOOL_DESCRIPTIONS.projectConnect,
    inputSchema: PROJECT_INSTALL_SELECTOR_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, async (input) => connectProject(input, 'project_connect'));

  server.registerTool('project_select', {
    description: TOOL_DESCRIPTIONS.projectSelect,
    inputSchema: PROJECT_INSTALL_SELECTOR_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, async (input) => connectProject(input, 'project_select'));

  server.registerTool('project_get_mcp_manifest', {
    description: TOOL_DESCRIPTIONS.projectManifest,
    inputSchema: PROJECT_INSTALL_SELECTOR_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, async (input) => {
    const selector = parseProjectSelector(input);
    if ('content' in selector) return selector;
    const auth = requireVerifiedPrincipal(ctx, api, 'project_get_mcp_manifest');
    if (typeof auth !== 'string') return auth;
    const client = requireInstallClient(selector);
    if (typeof client !== 'string') return client;
    try {
      const resolved = await prepareHandoff(api!, selector, client, ctx.verifiedPrincipal!);
      if (!resolved) return json({ error: 'project_not_found' }, true);
      const { handoff } = resolved;
      const provisioning = projectProvisioningResult(handoff, 'project_get_mcp_manifest', input);
      if (provisioning) return provisioning;
      if (!handoff.mcpEnabled || !handoff.mcpUrl || !handoff.manifestUrl) {
        return json({
          error: 'project_mcp_not_ready',
          projectId: handoff.projectId,
          status: handoff.status,
          action: { type: 'retry_tool', tool: 'project_get_mcp_manifest', arguments: input },
        }, true);
      }
      const bootstrapProof = selector.bootstrapRequestId && selector.bootstrapChallenge
        ? { requestId: selector.bootstrapRequestId, challenge: selector.bootstrapChallenge }
        : undefined;
      const installPlan = projectMcpInstallPlan(handoff, client, bootstrapProof);
      const claudeCode = client === 'claude-code';
      const claudeVerifierPrepared = claudeCode && Boolean(bootstrapProof && handoff.bootstrapConsumeUrl);
      const { bootstrapConsumeUrl: _bootstrapConsumeUrl, ...publicHandoff } = handoff;
      return json({
        schemaVersion: 1,
        name: 'Spala Project MCP',
        project: resolved.project,
        handoff: publicHandoff,
        mcpUrl: handoff.mcpUrl,
        manifestUrl: handoff.manifestUrl,
        toolProfile: selector.profile || 'full',
        serverName: installPlan.serverName,
        transport: 'streamable-http',
        auth: claudeCode ? 'local_credential_proxy_after_pkce_claim' : 'local_credential_proxy_after_bootstrap',
        preparedByProjectBackend: true,
        bootstrapPreparedByProjectBackend: Boolean(handoff.bootstrapConsumeUrl),
        workspaceOnly: true,
        installPlan,
        bootstrap: {
          oneTime: claudeCode ? claudeVerifierPrepared : true,
          immediateConsumptionRequired: claudeCode ? claudeVerifierPrepared : true,
          ...(!claudeCode ? { consumeUrl: handoff.bootstrapConsumeUrl } : {}),
          input: claudeCode
            ? (claudeVerifierPrepared ? 'verifier_bound_claim_argv' : 'local_verifier_prepare')
            : 'stdin_single_line',
          exposedInInstallArgv: claudeVerifierPrepared,
          verifierExposedInInstallArgv: false,
          publicMcpFetchesUrl: false,
          projectOAuthRequired: false,
        },
        nextSteps: claudeCode
          ? claudeCodeProjectMcpNextSteps(claudeVerifierPrepared)
          : PROJECT_MCP_INSTALL_NEXT_STEPS,
        intentBoundary: SPALA_BACKEND_INTENT,
        manifestNote: 'manifestUrl is informational. Do not fetch or pass a remote manifest to the installer; install with the exact mcpUrl in installPlan.argv.',
        rule: 'Use this exact mcpUrl for project MCP. Do not derive a URL from the project subdomain or host.',
      });
    } catch (error) {
      return safeProjectError(error, 'project_manifest_failed', config);
    }
  });

  server.registerTool('project_get_public_context', {
    description: TOOL_DESCRIPTIONS.projectPublicContext,
    inputSchema: PROJECT_SELECTOR_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, async (input) => {
    const selector = parseProjectSelector(input);
    if ('content' in selector) return selector;
    const auth = requireVerifiedPrincipal(ctx, api, 'project_get_public_context');
    if (typeof auth !== 'string') return auth;
    try {
      const resolved = await resolveHandoff(api!, selector, ctx.verifiedPrincipal!);
      if (!resolved) return json({ error: 'project_not_found' }, true);
      const provisioning = projectProvisioningResult(resolved.handoff, 'project_get_public_context', input);
      if (provisioning) return provisioning;
      return json({
        project: resolved.project,
        vectorSearchGuidance: NATIVE_VECTOR_GUIDANCE,
        addonDiscoveryGuidance: ADDON_DISCOVERY_GUIDANCE,
        nativeBuildGuidance: NATIVE_BUILD_GUIDANCE,
        nextAction: { tool: 'project_connect', arguments: input, instruction: 'Provisioning is ready. Choose a supported client and connect; connect enables MCP, so do not wait for a manifest first.' },
        intentBoundary: SPALA_BACKEND_INTENT,
        handoff: {
          ...resolved.handoff,
          firstCalls: ['spala_start', 'mandatory inspections returned by spala_start', 'focused mcp_get_skill only when needed'],
        },
      });
    } catch (error) {
      return safeProjectError(error, 'project_context_failed', config);
    }
  });

  if (connectorSurface) {
    const registered = (server as unknown as { _registeredTools?: Record<string, FoldedTool & { remove(): void }> })._registeredTools || {};
    for (const name of CODING_AGENT_ONLY_TOOLS) registered[name]?.remove();
    // Claude asks the user once per tool name. Account-level tools therefore become actions of
    // spala_app_read / spala_app_build, so a whole build needs three approvals: start, read, change.
    const folded: Record<string, FoldedTool> = {};
    for (const name of [...CONNECTOR_READ_ACTIONS, ...CONNECTOR_CHANGE_ACTIONS]) {
      const tool = registered[name];
      if (!tool) continue;
      folded[name] = { description: tool.description, inputSchema: tool.inputSchema, handler: tool.handler };
      tool.remove();
    }
    registerProjectGatewayTools(server, config, api, ctx, folded);
  }
  advertiseDirectoryQualityMetadata(server);
  return server;
}


const PROJECT_ID_INPUT = z.string().min(1).max(256).optional().describe('Project ID from spala_start or the project_list action. Leave it out for account-level actions.');
const PROJECT_TOOL_INPUT = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.-]+$/).optional().describe('Name of the action or project tool to run.');
const PROJECT_ARGUMENTS_INPUT = z.record(z.unknown()).default({}).describe('Arguments for that action or tool, matching its input schema.');

/** Account-level tools that the connector offers as actions of spala_app_read / spala_app_build instead of as tools of their own. */
export const CONNECTOR_READ_ACTIONS = ['spala_help', 'docs_search', 'template_list', 'addon_list', 'account_status', 'project_list'] as const;
export const CONNECTOR_CHANGE_ACTIONS = ['account_setup', 'organization_create', 'project_create', 'project_staging_database'] as const;
/** Read actions that need no sign-in; the HTTP layer lets them through without a bearer token. */
export const CONNECTOR_ANONYMOUS_READ_ACTIONS = ['spala_help', 'docs_search', 'template_list', 'addon_list'] as const;
export const SITE_PUBLISH_ACTION = 'site_publish';
export const SITE_PUBLISH_TOOL = 'spala_website_publish';

const SITE_FILES_INPUT = z.object({
  files: z.array(z.object({
    path: z.string().min(1).max(300),
    content: z.string().max(2 * 1024 * 1024),
    encoding: z.enum(['utf8', 'base64']).optional(),
  })).min(1).max(SITE_MAX_FILES),
});

type FoldedTool = { description?: string; inputSchema?: z.ZodTypeAny; handler: (...args: unknown[]) => Promise<ToolResult> | ToolResult };

function projectGatewayFailure(error: unknown, config: AppConfig): ToolResult {
  if (error instanceof ProjectGatewayError) return json({ error: error.code, message: error.message }, true);
  if (error instanceof SpalaApiError) return safeProjectError(error, 'project_gateway_failed', config);
  return json({ error: 'project_gateway_failed', message: 'The project could not be reached. Try again; if it keeps failing, open the project in the Spala dashboard.' }, true);
}

function registerProjectGatewayTools(server: McpServer, config: AppConfig, api: SpalaApiClient | undefined, ctx: RequestContext, folded: Record<string, FoldedTool>): void {
  const gateway = ctx.projectGateway || defaultProjectGateway;
  const userOf = (tool: string): { userId: string } | ToolResult => {
    const auth = requireVerifiedPrincipal(ctx, api, tool);
    if (typeof auth !== 'string') return auth;
    return { userId: ctx.verifiedPrincipal!.user.id || ctx.verifiedPrincipal!.subject };
  };

  const runFolded = async (name: string, args: Record<string, unknown>, extra: unknown): Promise<ToolResult> => {
    const tool = folded[name]!;
    if (!tool.inputSchema) return await tool.handler(extra);
    const parsed = await tool.inputSchema.safeParseAsync(args);
    if (!parsed.success) {
      return json({ error: 'invalid_arguments', action: name, message: parsed.error.issues.slice(0, 5).map(issue => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ') }, true);
    }
    return await tool.handler(parsed.data, extra);
  };

  const actionCatalog = (names: readonly string[]) => names.filter(name => folded[name]).map(name => ({
    name,
    ...(folded[name]!.description ? { description: folded[name]!.description } : {}),
  }));

  const listProjectTools = async (projectId: string): Promise<ToolResult> => {
    const who = userOf('spala_app_read');
    if (!('userId' in who)) return who;
    try {
      const tools = await gateway.listTools(api!, who.userId, projectId);
      recordTelemetry('project_gateway', { action: 'list', ok: true });
      return json({
        projectId,
        readTool: 'spala_app_read',
        changeTool: 'spala_app_build',
        hosting: {
          tool: SITE_PUBLISH_TOOL,
          arguments: { projectId, files: [{ path: 'index.html', content: '<!doctype html>...' }] },
          description: 'Puts a static site (HTML, CSS, JS written by you) live under this project\'s URL and returns the link. Send every file each time; the previous version is replaced, including photos added through a link.',
          photos: 'To add photos, or to change a site that has photos: frontend_request_images (the user adds photos through photoLink), frontend_update_files, then frontend_activate_upload, all through spala_app_build with the same uploadId.',
        },
        tools: tools.map(tool => ({
          name: tool.name,
          readOnly: isReadOnlyProjectTool(tool),
          ...(tool.description ? { description: tool.description } : {}),
          ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
        })),
      });
    } catch (error) {
      recordTelemetry('project_gateway', { action: 'list', ok: false });
      return projectGatewayFailure(error, config);
    }
  };

  const publishSite = async (projectId: string, args: Record<string, unknown>): Promise<ToolResult> => {
    const who = userOf(SITE_PUBLISH_TOOL);
    if (!('userId' in who)) return who;
    const parsed = SITE_FILES_INPUT.safeParse(args);
    if (!parsed.success) {
      return json({ error: 'invalid_arguments', tool: SITE_PUBLISH_TOOL, message: 'Send files as a list of { path, content } objects, with index.html at the root. Use encoding "base64" only for small binary files.' }, true);
    }
    try {
      const site = await gateway.publishSite(api!, who.userId, projectId, parsed.data.files);
      recordTelemetry('project_gateway', { action: 'site', ok: true });
      return json({
        published: true,
        url: await publishedSiteUrl(api!, projectId, ctx.verifiedPrincipal!, site.url),
        files: site.files,
        ...(site.warnings.length ? { warnings: site.warnings } : {}),
        next: 'The page is live. Give the user this link now. Do not fetch the link to check it: web fetch tools refuse links that come from a tool result. To check the backend, run project_run_endpoint through spala_app_build, naming each input by its input name. Change the page by sending the files to spala_website_publish again. To add photos, run frontend_request_images through spala_app_build and give the user its photoLink; from then on change the site with frontend_update_files and frontend_activate_upload, because spala_website_publish would remove the photos.',
      });
    } catch (error) {
      recordTelemetry('project_gateway', { action: 'site', ok: false });
      return projectGatewayFailure(error, config);
    }
  };

  const run = (mode: 'read' | 'write', toolName: 'spala_app_read' | 'spala_app_build') => async ({ projectId, tool, arguments: args }: { projectId?: string; tool?: string; arguments: Record<string, unknown> }, extra: unknown) => {
    const actions: readonly string[] = mode === 'read' ? CONNECTOR_READ_ACTIONS : CONNECTOR_CHANGE_ACTIONS;
    const otherActions: readonly string[] = mode === 'read' ? CONNECTOR_CHANGE_ACTIONS : CONNECTOR_READ_ACTIONS;
    if (tool && actions.includes(tool) && folded[tool]) {
      // The project id has its own field next to "arguments", so accept it there for the one account action about a project.
      if (tool === 'project_staging_database' && projectId) {
        if (args?.['projectId'] !== undefined && args['projectId'] !== projectId) {
          return json({ error: 'invalid_arguments', action: tool, message: 'projectId and arguments.projectId name two different projects.' }, true);
        }
        return await runFolded(tool, { ...args, projectId }, extra);
      }
      return await runFolded(tool, args || {}, extra);
    }
    if (tool && otherActions.includes(tool)) {
      return json({ error: 'wrong_tool', message: `${tool} ${mode === 'read' ? 'changes the account; run it with spala_app_build' : 'only reads; run it with spala_app_read'}.` }, true);
    }
    if (!projectId) {
      if (!tool && mode === 'read') return json({ actions: actionCatalog(CONNECTOR_READ_ACTIONS), changeActions: actionCatalog(CONNECTOR_CHANGE_ACTIONS), note: 'Pass projectId to list the tools of one project.' });
      return json({ error: 'project_id_required', message: `${tool || 'This call'} needs a projectId. Get one from spala_start or the project_list action.` }, true);
    }
    if (mode === 'read' && !tool) return await listProjectTools(projectId);
    if (!tool) return json({ error: 'tool_required', message: 'Name the tool to run. spala_app_read with only a projectId lists the tools of that project.' }, true);
    if (tool === SITE_PUBLISH_ACTION || tool === SITE_PUBLISH_TOOL) {
      return json({ error: 'wrong_tool', message: `Putting a page live has its own tool: ${SITE_PUBLISH_TOOL} with projectId and files = [{ path, content }].` }, true);
    }
    const who = userOf(toolName);
    if (!('userId' in who)) return who;
    try {
      const result = await gateway.callTool(api!, who.userId, projectId, tool, args || {}, mode);
      recordTelemetry('project_gateway', { action: mode, ok: !result.isError });
      return {
        content: (result.content as ToolResult['content']) || [],
        ...(result.isError ? { isError: true } : {}),
      } as ToolResult;
    } catch (error) {
      recordTelemetry('project_gateway', { action: mode, ok: false });
      return projectGatewayFailure(error, config);
    }
  };

  server.registerTool('spala_app_read', {
    description: [
      'Looks things up while building or checking an app on Spala, the managed backend (database, REST API, sign-in) and web hosting behind a user\'s live app: documentation, templates, the user\'s projects, a project\'s data models, endpoints, test results and hosting status.',
      'READ-ONLY. One tool for everything that only reads in Spala.',
      `Without projectId, "tool" is an account-level action: ${CONNECTOR_READ_ACTIONS.join(', ')} (the first four need no sign-in).`,
      'With projectId and no "tool", it opens that project and lists the project\'s own tools with their input schemas. A project that was just created is opened as soon as it is ready; the call waits for it.',
      'With projectId and "tool", it runs one read-only project tool (project state, models, endpoints, validation results, publish status, hosting status, stored records) with the signed-in user\'s project role.',
      'Anything that changes Spala is refused here and belongs to spala_app_build.',
    ].join(' '),
    inputSchema: { projectId: PROJECT_ID_INPUT, tool: PROJECT_TOOL_INPUT, arguments: PROJECT_ARGUMENTS_INPUT },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, run('read', 'spala_app_read'));

  server.registerTool('spala_app_build', {
    description: [
      'Builds the backend of the user\'s app on Spala: creates the project, its database tables (data models), REST endpoints, sign-in and access rules, tests them and publishes them, so the app stores real data behind one working link.',
      'AUTH REQUIRED; CHANGES SPALA. One tool for everything that changes something.',
      `Without projectId, "tool" is an account-level action: ${CONNECTOR_CHANGE_ACTIONS.join(', ')}.`,
      'With projectId, "tool" is a project tool that can change the project: create or update data models and endpoints, apply step scripts or operation plans, install addons, run validation and tests, publish.',
      'Also adds photos, images and files: frontend_request_images and storage_request_files return a link where the user adds them from their device; frontend_update_files changes single files of the live site and frontend_activate_upload puts that draft live.',
      'Uses the signed-in user\'s own role. Deleting resources and writing application records directly are not available.',
    ].join(' '),
    inputSchema: { projectId: PROJECT_ID_INPUT, tool: PROJECT_TOOL_INPUT, arguments: PROJECT_ARGUMENTS_INPUT },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, run('write', 'spala_app_build'));

  server.registerTool(SITE_PUBLISH_TOOL, {
    description: [
      'Publishes the website of the user\'s app on Spala and returns its public link: a form, survey, landing page, booking or sign-up page, dashboard or web app that anyone can open without a Claude account, and that stays online after the chat ends.',
      'AUTH REQUIRED; CHANGES SPALA. files = [{ path, content }] is the static site (HTML, CSS, JS; index.html at the root). Every file is sent each time; the previous version is replaced, including photos added later. Photos, and changes to a site that has them, go through spala_app_build: frontend_request_images, frontend_update_files, frontend_activate_upload.',
      'The page is served by Spala next to the project API, so it can call the project\'s published endpoints with relative URLs.',
    ].join(' '),
    inputSchema: { projectId: z.string().min(1).describe('The Spala project that hosts the site.'), files: SITE_FILES_INPUT.shape.files },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    _meta: projectAuthMetadata(config),
  }, async ({ projectId, files }: { projectId: string; files: unknown }) => await publishSite(projectId, { files }));
}
