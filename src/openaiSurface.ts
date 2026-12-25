import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { templateCatalog } from './catalog.js';
import type { AppConfig } from './config.js';
import { createSpalaPublicMcpServer, publishedSiteUrl, type RequestContext } from './mcp.js';
import {
  projectGateway as defaultProjectGateway,
  ProjectGatewayError,
  type ProjectToolResult,
} from './projectGateway.js';
import { PUBLIC_MCP_RESOURCE, PUBLIC_MCP_SCOPE } from './publicOAuth.js';
import { SITE_MAX_FILES } from './siteArchive.js';
import { STEP_SCRIPT_GUIDE } from './stepScriptGuide.js';
import { SpalaApiError, type SpalaApiClient } from './spalaApi.js';
import { recordTelemetry } from './telemetry.js';

/**
 * Tool surface for the ChatGPT and Codex plugin, served at /mcp/openai.
 *
 * Invariants:
 * - Every operation is a tool of its own with a fixed schema. No tool takes the name of another
 *   operation, so what OpenAI reviews is everything the plugin can do.
 * - Account results are allow-listed field by field: no profile details, billing links, installer
 *   steps or connection URLs reach the chat.
 * - The surface is chosen by path, never by User-Agent.
 */

export const OPENAI_MCP_PATH = '/mcp/openai';

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
};
type AccountHandler = (...args: unknown[]) => Promise<ToolResult> | ToolResult;
type Fields = Record<string, unknown>;

const PUBLIC_TOOL = 'spala_help';
const ACCOUNT_TOOL_NAMES = ['spala_start', 'account_setup', 'project_list', 'project_create'] as const;
const PROJECT_TOOL_NAMES = [
  'app_overview',
  'app_get_source',
  'app_preview_changes',
  'app_apply_changes',
  'app_check_write',
  'app_continue_changes',
  'app_validate',
  'app_test_endpoint',
  'app_list_records',
  'app_publish_website',
] as const;
/** Tools of this surface that need a signed-in Spala account; the HTTP layer checks the bearer for them. */
export const OPENAI_ACCOUNT_TOOLS: ReadonlySet<string> = new Set([...ACCOUNT_TOOL_NAMES, ...PROJECT_TOOL_NAMES]);

export const OPENAI_SERVER_INSTRUCTIONS = [
  'Spala is a managed backend: a hosted PostgreSQL database, REST API, sign-in, background jobs and website hosting for one app per project.',
  'spala_help needs no account. Every other tool works on the signed-in user\'s own Spala account and projects.',
  'Typical order: spala_start, project_create or an existing projectId, app_overview, app_preview_changes, app_apply_changes, app_test_endpoint, app_publish_website.',
  'Backends are written in Step Script. spala_help returns the format with complete examples; it is needed before writing the first script.',
  'app_apply_changes puts API endpoints live and app_publish_website puts a public page live.',
  'Project results can mention builder operations that are not part of this plugin; those are done in the Spala dashboard.',
].join('\n');

const OAUTH_SCHEMES = [{ type: 'oauth2', scopes: [PUBLIC_MCP_SCOPE] }];
const NO_AUTH_SCHEMES = [{ type: 'noauth' }];

/** Tool names as the project knows them, rewritten in its messages so that a hint names a tool the chat has. */
const PROJECT_TOOL_ALIASES: Record<string, string> = {
  project_get_state: 'app_overview',
  builder_get_step_script_history: 'app_get_source',
  builder_preview_step_script: 'app_preview_changes',
  builder_apply_step_script: 'app_apply_changes',
  builder_get_write_operation: 'app_check_write',
  builder_continue_write_operation: 'app_continue_changes',
  project_validate: 'app_validate',
  project_run_endpoint: 'app_test_endpoint',
  data_list: 'app_list_records',
};
const PROJECT_TOOL_PATTERN = new RegExp(`\\b(${Object.keys(PROJECT_TOOL_ALIASES).join('|')})\\b`, 'g');

const OUTPUT_SCHEMA = {
  data: z.unknown().describe('Result of the call.'),
  next: z.string().optional().describe('What usually comes next.'),
};

function success(data: unknown, next?: string): ToolResult {
  const body = JSON.parse(JSON.stringify({ data: data ?? null, ...(next ? { next } : {}) })) as Fields;
  return { content: [{ type: 'text', text: JSON.stringify(body, null, 2) }], structuredContent: body };
}

function failure(error: string, message: string, extra: Fields = {}): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ error, message, ...extra }, null, 2) }], isError: true };
}

/**
 * Sign-in answer for a tool call without a usable token. ChatGPT opens its account-linking screen
 * from the challenge in `_meta`, so this is a tool result and not a bare HTTP 401.
 */
export function openAiSignInResult(invalidToken: boolean): ToolResult {
  const error = invalidToken ? 'invalid_token' : 'insufficient_scope';
  const description = invalidToken
    ? 'The Spala sign-in expired or was revoked. Sign in again to continue.'
    : 'Sign in to Spala to continue.';
  return {
    ...failure('sign_in_required', description),
    _meta: {
      'mcp/www_authenticate': [
        `Bearer resource_metadata="${new URL(PUBLIC_MCP_RESOURCE).origin}/.well-known/oauth-protected-resource/mcp", scope="${PUBLIC_MCP_SCOPE}", error="${error}", error_description="${description}"`,
      ],
    },
  };
}

function record(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function records(value: unknown): Fields[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function resultBody(result: ToolResult): Fields {
  try {
    return record(JSON.parse(result.content[0]?.text || '{}'));
  } catch {
    return {};
  }
}

function pick(value: unknown, fields: readonly string[]): Fields {
  const source = record(value);
  return Object.fromEntries(fields.filter(field => source[field] !== undefined).map(field => [field, source[field]]));
}

const organizationView = (value: unknown) => pick(value, ['id', 'name']);
const projectView = (value: unknown) => pick(value, ['id', 'name', 'status', 'organizationId', 'organizationName', 'appUrl']);

/** Rewrites a refused account call: same reason and choices, no billing or pricing links. */
function accountFailure(result: ToolResult): ToolResult {
  const body = resultBody(result);
  const code = typeof body['error'] === 'string' ? body['error'] : 'request_failed';
  const category = body['category'];
  if (category === 'authentication') return openAiSignInResult(true);
  if (category === 'payment_required' || category === 'plan_restricted') {
    return failure('plan_limit_reached', 'This Spala account has reached a limit of its current plan. Existing projects keep working. The account owner can review the account in the Spala dashboard, or an existing project can be used instead.');
  }
  if (category === 'account_setup_required' || code === 'organization_required') {
    return failure('account_setup_required', 'The Spala account needs a company or workspace name first. Ask the user for the missing details, then run account_setup.', pick(body, ['missingFields', 'suggestedArguments']));
  }
  if (category === 'forbidden') {
    return failure('access_denied', 'The signed-in user does not have access to this in Spala. A project owner can change roles in the Spala dashboard.');
  }
  if (category === 'organization_selection_required') {
    return failure(code, 'The account has more than one organization. Ask the user which one to use, then retry with its organizationId.', {
      organizations: records(body['organizationChoices']).map(organizationView),
    });
  }
  if (category === 'not_found') return failure('not_found', 'The project was not found or is not available to the signed-in user.');
  return failure(code, 'Spala could not complete this request. Try again later.');
}

function projectFailure(error: unknown): ToolResult {
  if (error instanceof SpalaApiError) {
    return accountFailure(failure(error.code || error.category, '', { category: error.category }));
  }
  if (error instanceof ProjectGatewayError) {
    switch (error.code) {
      case 'project_not_ready':
        return failure(error.code, 'This project is still being set up, which is normal right after it is created. Try the same call again in about 30 seconds.');
      case 'project_setup_failed':
        return failure(error.code, 'Spala could not finish setting up this project. Create a new project, or contact Spala support about this one.');
      case 'project_mcp_disabled':
        return failure(error.code, 'Access for assistants is turned off for this project. A project owner can turn it on in the Spala dashboard under Settings > Security.');
      case 'project_result_too_large':
        return failure(error.code, 'The result is too large to return. Ask for less, for example a smaller limit or one resource.');
      case 'project_tool_not_found':
      case 'project_tool_not_available':
      case 'project_tool_not_read_only':
        return failure('not_available_in_project', 'This operation is not available in this project for the signed-in user.');
      case 'site_files_invalid':
      case 'site_publish_failed':
        return failure(error.code, error.message.replace(/this connector/g, 'this plugin'));
    }
  }
  return failure('project_unavailable', 'The project could not be reached. Try again; if it keeps failing, open the project in the Spala dashboard.');
}

/** A save that stopped before going live names the one call that finishes it. */
function pendingStep(data: unknown): string | undefined {
  const { tool, args } = record(record(data)['nextCall']);
  if (tool !== 'app_continue_changes') return undefined;
  const { action, operationId, acceptedRepairFingerprint } = record(args);
  if (action === 'accept_repairs') {
    return `Not live yet. Show the listed corrections to the user. If they agree, run app_continue_changes with ${JSON.stringify({ operationId, action, acceptedRepairFingerprint })}.`;
  }
  if (action === 'publish') {
    return `Saved as a draft, not live yet. If the user wants it live, run app_continue_changes with ${JSON.stringify({ operationId, action })}.`;
  }
  return undefined;
}

/** Passes a project result on as data. `rename` is off where the text belongs to the user (records, source, responses). */
function projectResult(result: ProjectToolResult, rename: boolean): ToolResult {
  const raw = (Array.isArray(result.content) ? result.content : [])
    .map(part => record(part))
    .filter(part => part['type'] === 'text' && typeof part['text'] === 'string')
    .map(part => part['text'] as string)
    .join('\n');
  const text = rename ? raw.replace(PROJECT_TOOL_PATTERN, name => PROJECT_TOOL_ALIASES[name]!) : raw;
  if (result.isError) return failure('request_refused', text || 'The project refused this request.');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return success(text);
  }
  return success(data, rename ? pendingStep(data) : undefined);
}

function helpData(): Fields {
  return {
    about: 'Spala is a managed backend for apps. Each project has its own PostgreSQL database, REST API, user sign-in, background jobs and website hosting, and stays online after the chat ends.',
    canDo: [
      'Create a project and design its data models',
      'Add REST endpoints, sign-up and sign-in, access rules, scheduled tasks and database triggers',
      'Check changes before they are saved, then save and publish them',
      'Run an endpoint and read stored records',
      'Publish a static website that uses the project API',
    ],
    notInThisPlugin: ['Deleting projects or resources', 'Editing stored records directly', 'Entering secrets or connection credentials', 'Billing'],
    source: 'Backends are described in Step Script: blocks such as MODEL, ENDPOINT, FLOW, TASK and TRIGGER separated by a line with ---.',
    stepScriptGuide: STEP_SCRIPT_GUIDE,
    startingPoints: templateCatalog.map(template => pick(template, ['name', 'description'])),
    dashboard: 'https://dashboard.spala.ai',
    documentation: 'https://docs.spala.ai',
  };
}

const PROJECT_ID = z.string().trim().min(1).max(256).describe('ID of the Spala project, from spala_start, project_list or project_create.');
const SCRIPT = z.string().min(1).max(400_000).describe('Step Script document. Blocks MODEL, ENDPOINT, FLOW, TASK, TRIGGER, AGENT and CHANNEL are separated by a line with ---, models first. The full format is stepScriptGuide in the spala_help result. A data model looks like this:\nMODEL books\nFIELD title text required\nFIELD author text required');
const OPERATION_ID = z.string().uuid().describe('operationId from an earlier app_apply_changes result.');

type Hints = { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
const PRIVATE_READ: Hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Starts work inside the user's own project without changing or deleting anything there.
const PRIVATE_START: Hints = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const PUBLIC_WRITE: Hints = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

export function createOpenAiMcpServer(config: AppConfig, api?: SpalaApiClient, ctx: RequestContext = {}): McpServer {
  const server = new McpServer({ name: 'Spala', version: '1.0.0' }, { instructions: OPENAI_SERVER_INSTRUCTIONS });
  const gateway = ctx.projectGateway || defaultProjectGateway;
  // The account operations keep one implementation: the public server's handlers run here and only their results are reshaped.
  const accountServer = createSpalaPublicMcpServer(config, api, { ...ctx, surface: 'full' }) as unknown as {
    _registeredTools: Record<string, { handler: AccountHandler }>;
  };

  const register = <Shape extends z.ZodRawShape>(
    name: string,
    tool: { title: string; description: string; inputSchema: Shape; annotations: Hints },
    handler: (input: z.objectOutputType<Shape, z.ZodTypeAny>) => Promise<ToolResult> | ToolResult,
  ) => {
    const run = async (input: unknown): Promise<ToolResult> => {
      if (OPENAI_ACCOUNT_TOOLS.has(name) && (!api || !ctx.verifiedPrincipal)) return openAiSignInResult(false);
      return await handler(input as z.objectOutputType<Shape, z.ZodTypeAny>);
    };
    server.registerTool(name, {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema as z.ZodRawShape,
      outputSchema: OUTPUT_SCHEMA,
      annotations: { title: tool.title, ...tool.annotations },
      _meta: { securitySchemes: OPENAI_ACCOUNT_TOOLS.has(name) ? OAUTH_SCHEMES : NO_AUTH_SCHEMES },
    }, run as never);
  };

  const account = async (name: typeof ACCOUNT_TOOL_NAMES[number], input: Fields, view: (body: Fields) => ToolResult): Promise<ToolResult> => {
    const result = await accountServer._registeredTools[name]!.handler(input, {});
    return result.isError ? accountFailure(result) : view(resultBody(result));
  };

  const project = async (
    projectId: string,
    tool: string,
    args: Fields,
    mode: 'read' | 'write',
    rename = true,
  ): Promise<ToolResult> => {
    const principal = ctx.verifiedPrincipal!;
    try {
      const result = await gateway.callTool(api!, principal.user.id || principal.subject, projectId, tool, args, mode);
      recordTelemetry('project_gateway', { action: mode, ok: !result.isError });
      return projectResult(result, rename);
    } catch (error) {
      recordTelemetry('project_gateway', { action: mode, ok: false });
      return projectFailure(error);
    }
  };

  register(PUBLIC_TOOL, {
    title: 'About Spala',
    description: 'Explains what Spala can build and host, what this plugin can and cannot do, the Step Script format with examples, and common starting points. Needs no account.',
    inputSchema: {},
    annotations: PRIVATE_READ,
  }, () => success(helpData()));

  register('spala_start', {
    title: 'Check Spala account',
    description: 'Shows whether the signed-in Spala account is ready, its organizations and its projects. Changes nothing.',
    inputSchema: {},
    annotations: PRIVATE_READ,
  }, () => account('spala_start', {}, body => {
    const setup = record(body['accountSetup']);
    const projects = Array.isArray(body['projects']) ? records(body['projects']).map(projectView) : undefined;
    const data = {
      accountReady: setup['state'] === 'ready',
      ...(Array.isArray(setup['missingFields']) && setup['missingFields'].length ? { missingFields: setup['missingFields'] } : {}),
      ...(body['suggestedDefaults'] ? { suggestedDefaults: body['suggestedDefaults'] } : {}),
      organizations: records(body['organizations']).map(organizationView),
      ...(projects ? { projects } : {}),
      ...(body['suggestedProjectName'] ? { suggestedProjectName: body['suggestedProjectName'] } : {}),
    };
    const next = !data.accountReady
      ? 'Confirm the missing details with the user, then run account_setup.'
      : projects?.length
        ? 'Ask whether to use one of these projects or create a new one with project_create.'
        : data.organizations.length > 1
          ? 'Ask which organization to use, then run project_create with its organizationId.'
          : 'Create the first project with project_create.';
    return success(data, next);
  }));

  register('account_setup', {
    title: 'Complete Spala account',
    description: 'Saves the user\'s first name, last name and company or workspace name on their Spala account, and creates the organization when there is none. Used only when spala_start reports missing details.',
    inputSchema: {
      firstName: z.string().trim().min(1).max(120).optional().describe('First name the user gave or confirmed.'),
      lastName: z.string().trim().min(1).max(120).optional().describe('Last name the user gave or confirmed.'),
      companyName: z.string().trim().min(1).max(120).optional().describe('Company or workspace name the user gave or confirmed.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, input => account('account_setup', input, body => success({
    accountReady: true,
    organizationCreated: body['organizationCreated'] === true,
    ...(body['organization'] ? { organization: organizationView(body['organization']) } : {}),
  }, 'Run spala_start to see the organizations and projects.')));

  register('project_list', {
    title: 'List Spala projects',
    description: 'Lists the Spala projects the signed-in user can open, with their setup status.',
    inputSchema: { organizationId: z.string().trim().min(1).max(256).optional().describe('Limit the list to one organization.') },
    annotations: PRIVATE_READ,
  }, input => account('project_list', input, body => success({ projects: records(body['projects']).map(projectView) })));

  register('project_create', {
    title: 'Create Spala project',
    description: 'Creates one new, empty Spala project with its own database and API. A personal account without a workspace gets one at the same time. Existing projects are not changed.',
    inputSchema: {
      name: z.string().trim().min(1).max(120).describe('Project name.'),
      organizationId: z.string().trim().min(1).max(256).optional().describe('Organization that owns the project. Needed when the account has more than one.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, input => account('project_create', input, body => success({
    project: projectView(body['project']),
    ...(body['workspaceCreated'] ? { workspaceCreated: organizationView(body['workspaceCreated']) } : {}),
  }, 'Setup finishes in the background. app_overview with this project ID waits for it.')));

  register('app_overview', {
    title: 'View app backend',
    description: 'Lists what one Spala project contains: its data models, endpoints and other resources, with their IDs and publish state. Reads this list only; it runs and changes nothing.',
    inputSchema: {
      projectId: PROJECT_ID,
      detailed: z.boolean().default(false).describe('Include fields, inputs and resource IDs in full.'),
    },
    annotations: PRIVATE_READ,
  }, ({ projectId, detailed }) => project(projectId, 'project_get_state', { verbose: detailed }, 'read'));

  register('app_get_source', {
    title: 'View resource source',
    description: 'Returns the current Step Script source of one resource in a project, as the starting point for editing it. Resource IDs come from app_overview.',
    inputSchema: {
      projectId: PROJECT_ID,
      resourceType: z.enum(['model', 'endpoint', 'flow', 'task', 'trigger', 'channel', 'agent']).describe('Kind of resource.'),
      resourceId: z.string().trim().min(1).max(256).describe('Resource ID from app_overview.'),
    },
    annotations: PRIVATE_READ,
  }, ({ projectId, resourceType, resourceId }) => project(projectId, 'builder_get_step_script_history', { resourceType, id: resourceId, limit: 1 }, 'read', false));

  register('app_preview_changes', {
    title: 'Check backend changes',
    description: 'Checks a Step Script document against a project and reports what would be created or updated and what has to be fixed. Saves nothing.',
    inputSchema: { projectId: PROJECT_ID, script: SCRIPT },
    annotations: PRIVATE_READ,
  }, ({ projectId, script }) => project(projectId, 'builder_preview_step_script', {
    script, upsert: true, validate: true, responseMode: 'compact', captureProjectMemory: false,
  }, 'read'));

  register('app_apply_changes', {
    title: 'Save and publish backend',
    description: 'Creates or updates the data models, endpoints and jobs described in a Step Script document and, unless publish is false, puts them live. Existing resources with the same name or path are overwritten. Resources with errors are held back and listed; the rest is saved.',
    inputSchema: {
      projectId: PROJECT_ID,
      script: SCRIPT,
      publish: z.boolean().default(true).describe('Put the changes live after saving. False saves a draft only.'),
    },
    annotations: PUBLIC_WRITE,
  }, ({ projectId, script, publish }) => project(projectId, 'builder_apply_step_script', {
    script, apply: true, upsert: true, validate: true, publish, partial: true, responseMode: 'compact',
  }, 'write'));

  register('app_check_write', {
    title: 'Check save status',
    description: 'Shows the outcome of an earlier app_apply_changes call, for example after a timeout. Changes nothing.',
    inputSchema: { projectId: PROJECT_ID, operationId: OPERATION_ID },
    annotations: PRIVATE_READ,
  }, ({ projectId, operationId }) => project(projectId, 'builder_get_write_operation', { operationId }, 'read'));

  register('app_continue_changes', {
    title: 'Continue saved change',
    description: 'Finishes an earlier app_apply_changes call that stopped for review: resumes it, accepts the listed corrections, publishes the saved draft, or abandons it.',
    inputSchema: {
      projectId: PROJECT_ID,
      operationId: OPERATION_ID,
      action: z.enum(['resume', 'accept_repairs', 'publish', 'abandon']).describe('What to do with the pending change.'),
      acceptedRepairFingerprint: z.string().min(1).max(256).optional().describe('Exact fingerprint of the corrections the user accepted. Only for accept_repairs.'),
    },
    annotations: PUBLIC_WRITE,
  }, ({ projectId, operationId, action, acceptedRepairFingerprint }) => project(projectId, 'builder_continue_write_operation', {
    operationId, action, ...(acceptedRepairFingerprint ? { acceptedRepairFingerprint } : {}),
  }, 'write'));

  register('app_validate', {
    title: 'Validate app backend',
    description: 'Checks a whole project for errors and returns a report. Without a jobId it starts a new check in the background and returns its jobId; with that jobId it returns the result. App data and resources stay as they are.',
    inputSchema: { projectId: PROJECT_ID, jobId: z.string().trim().min(1).max(256).optional().describe('jobId from an earlier app_validate call.') },
    annotations: PRIVATE_START,
  }, ({ projectId, jobId }) => project(projectId, 'project_validate', { background: true, ...(jobId ? { jobId } : {}) }, 'read'));

  register('app_test_endpoint', {
    title: 'Test app endpoint',
    description: 'Sends one test request to one HTTP endpoint that the user built in their own project, and returns the response. It cannot run Spala operations or other tools. The endpoint really runs, so it can write records or call outside services the project is connected to.',
    inputSchema: {
      projectId: PROJECT_ID,
      endpointId: z.string().trim().min(1).max(256).describe('Endpoint ID from app_overview with detailed true.'),
      inputs: z.record(z.unknown()).default({}).describe('Endpoint inputs by input name.'),
    },
    annotations: PUBLIC_WRITE,
  }, ({ projectId, endpointId, inputs }) => project(projectId, 'project_run_endpoint', { endpointId, inputs }, 'write', false));

  register('app_list_records', {
    title: 'View stored records',
    description: 'Lists records stored in one data model of a project, one page at a time.',
    inputSchema: {
      projectId: PROJECT_ID,
      model: z.string().trim().min(1).max(200).describe('Data model name.'),
      page: z.number().int().min(1).default(1).describe('Page number.'),
      limit: z.number().int().min(1).max(100).default(25).describe('Records per page.'),
      sort: z.string().trim().min(1).max(120).optional().describe('Field to sort by.'),
      order: z.enum(['asc', 'desc']).optional().describe('Sort order.'),
      search: z.string().trim().min(1).max(500).optional().describe('Text to search for.'),
    },
    annotations: PRIVATE_READ,
  }, ({ projectId, ...args }) => project(projectId, 'data_list', args, 'read', false));

  register('app_publish_website', {
    title: 'Publish app website',
    description: 'Puts a static website (HTML, CSS, JavaScript) live on the project\'s public address and returns the link. Anyone with the link can open it. All files are sent each time and replace the previous version.',
    inputSchema: {
      projectId: PROJECT_ID,
      files: z.array(z.object({
        path: z.string().min(1).max(300).describe('File path inside the site.'),
        content: z.string().max(2 * 1024 * 1024).describe('File content.'),
        encoding: z.enum(['utf8', 'base64']).optional().describe('base64 only for small binary files.'),
      })).min(1).max(SITE_MAX_FILES).describe('Every file of the site, with index.html at the root.'),
    },
    annotations: { ...PUBLIC_WRITE, idempotentHint: true },
  }, async ({ projectId, files }) => {
    const principal = ctx.verifiedPrincipal!;
    try {
      const site = await gateway.publishSite(api!, principal.user.id || principal.subject, projectId, files);
      recordTelemetry('project_gateway', { action: 'site', ok: true });
      const url = await publishedSiteUrl(api!, projectId, principal, site.url);
      return success({ url, files: site.files, ...(site.warnings.length ? { warnings: site.warnings } : {}) }, 'The site is live. Give the user the link.');
    } catch (error) {
      recordTelemetry('project_gateway', { action: 'site', ok: false });
      return projectFailure(error);
    }
  });

  advertiseSecuritySchemes(server);
  return server;
}

/** The SDK drops unknown descriptor fields, but ChatGPT reads `securitySchemes` at the top level of each tool. */
function advertiseSecuritySchemes(server: McpServer): void {
  type ListTools = (request: unknown, extra: unknown) => Promise<{ tools: Array<{ name: string; _meta?: Fields }> }>;
  const handlers = (server.server as unknown as { _requestHandlers: Map<string, ListTools> })._requestHandlers;
  const list = handlers.get('tools/list')!;
  server.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const result = await list(request, extra);
    return { ...result, tools: result.tools.map(tool => ({ ...tool, securitySchemes: tool._meta?.['securitySchemes'] })) } as never;
  });
}
