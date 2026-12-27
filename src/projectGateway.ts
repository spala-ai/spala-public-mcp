import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHash, randomBytes } from 'node:crypto';
import { buildZip, readSiteFiles, SiteArchiveError, type SiteFile } from './siteArchive.js';
import { isProjectProvisioning, isProjectProvisioningFailed, type SpalaApiClient } from './spalaApi.js';

/**
 * Server-side project MCP handover for clients that cannot run the local installer (claude.ai).
 *
 * Invariants:
 * - A project session is minted only through the user's own delegated platform access
 *   (prepareProjectMcp → PKCE-bound bootstrap → server-side consume), so the project
 *   enforces that user's membership and role on every call.
 * - Sessions are cached in process memory only, keyed by (platform user id, project id).
 *   One user's session is never used for another user or another project.
 * - Project tokens and project MCP URLs are never returned to the client or logged.
 */

export type ProjectToolInfo = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
};

export type ProjectToolResult = {
  content?: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
};

export type ProjectConnection = {
  listTools(): Promise<ProjectToolInfo[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<ProjectToolResult>;
  close(): Promise<void>;
};

export type ProjectConnector = (mcpUrl: string, accessToken: string) => Promise<ProjectConnection>;

type Session = {
  key: string;
  tokenId?: string;
  connection: ProjectConnection;
  createdAt: number;
  lastUsedAt: number;
  tools?: ProjectToolInfo[];
};

/**
 * Allow-list of project tools offered through the gateway. Project tools carry no read-only
 * annotations, so classification is by name and fails closed: a tool that matches neither list
 * is not offered at all, and a new project tool stays unavailable here until it is added.
 *
 * Not offered: deletions, direct record writes, uninstall/remove/revoke/rollback, connection
 * credentials, runtime export and deployment (they return download capabilities or need a local
 * machine), raw frontend archive uploads and rollback, installer onboarding text and multi-project switching.
 */
const READ_TOOL_PATTERNS: RegExp[] = [
  /^spala_(start|help)$/,
  /^mcp_(list_skills|get_skill)$/,
  /^step_script_(validate|to_json)$/,
  /^builder_(list|get)_[a-z_]+$/,
  /^builder_preview_(operation_plan|step_script)$/,
  /^project_get_(task_history|app_mcp|builder_context|runtime_limits|state|env_requirements|graph|resource_semantics_requirements|publish_status|sdk)$/,
  /^project_graph_(review|impact|recent_failures)$/,
  /^project_validate$/,
  /^project_memory_(search|stats)$/,
  /^addons_(list|search|get|adaptation_schema|adaptation_preview)$/,
  /^frontend_(get_hosting_status|read_file)$/,
  /^storage_list_files$/,
  /^template_(suggest|preview)$/,
  /^data_list$/,
];

const WRITE_TOOL_PATTERNS: RegExp[] = [
  /^builder_(create|update)_(endpoint|model|flow|trigger|task|agent|channel)$/,
  /^builder_apply_(operation_plan|step_script)$/,
  /^builder_(patch_logic_steps|continue_write_operation)$/,
  /^addons_(adapt|install|configure|enable|disable|add_components|upgrade)$/,
  /^project_(add_allowed_origins|update_config|test_review|apply_repairs|publish|run_endpoint)$/,
  /^project_memory_(add|approve|archive)$/,
  /^template_apply$/,
  // Site drafts: a chat client cannot send a photo's bytes, so the person adds it through a link and the draft is then activated.
  /^frontend_(request_images|update_files|activate_upload|cleanup_uploads)$/,
  /^storage_(request_files|add_file)$/,
];

export function gatewayToolMode(name: string): 'read' | 'write' | undefined {
  if (READ_TOOL_PATTERNS.some(pattern => pattern.test(name))) return 'read';
  if (WRITE_TOOL_PATTERNS.some(pattern => pattern.test(name))) return 'write';
  return undefined;
}

export function isGatewayBlockedTool(name: string): boolean {
  return gatewayToolMode(name) === undefined;
}

export function isReadOnlyProjectTool(tool: ProjectToolInfo): boolean {
  return gatewayToolMode(tool.name) === 'read';
}

/** Upper bound for one forwarded tool result, so a project cannot exhaust this server or the chat. */
export const MAX_PROJECT_RESULT_BYTES = 512 * 1024;

export const sdkProjectConnector: ProjectConnector = async (mcpUrl, accessToken) => {
  const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
  });
  const client = new Client({ name: 'spala-public-mcp-gateway', version: '1.0.0' });
  await client.connect(transport);
  return {
    async listTools() {
      const tools: ProjectToolInfo[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : {});
        for (const tool of page.tools) {
          tools.push({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: tool.annotations as Record<string, unknown> | undefined,
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      return tools;
    },
    async callTool(name, args) {
      return await client.callTool({ name, arguments: args }) as ProjectToolResult;
    },
    async close() {
      await client.close().catch(() => undefined);
    },
  };
};

export type ProjectGatewayOptions = {
  connector?: ProjectConnector;
  maxSessionAgeMs?: number;
  idleMs?: number;
  maxSessions?: number;
  now?: () => number;
  /** How long opening a project waits for a freshly created project to finish setting up. */
  provisioningWaitMs?: number;
  provisioningPollMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

export class ProjectGateway {
  private readonly sessions = new Map<string, Session>();
  /** Last token id minted per key, kept after eviction so the next mint can revoke it. */
  private readonly staleTokenIds = new Map<string, string>();
  private readonly pending = new Map<string, Promise<Session>>();
  private readonly connector: ProjectConnector;
  private readonly maxSessionAgeMs: number;
  private readonly idleMs: number;
  private readonly maxSessions: number;
  private readonly now: () => number;
  private readonly provisioningWaitMs: number;
  private readonly provisioningPollMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: ProjectGatewayOptions = {}) {
    this.connector = options.connector || sdkProjectConnector;
    // Short lifetimes bound how long a cached session outlives a removed project membership.
    this.maxSessionAgeMs = options.maxSessionAgeMs ?? 30 * 60 * 1000;
    this.idleMs = options.idleMs ?? 15 * 60 * 1000;
    this.maxSessions = options.maxSessions ?? 500;
    this.now = options.now || Date.now;
    this.provisioningWaitMs = options.provisioningWaitMs ?? 40_000;
    this.provisioningPollMs = options.provisioningPollMs ?? 4_000;
    this.sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  }

  private key(userId: string, projectId: string): string {
    return createHash('sha256').update(`${userId}\0${projectId}`).digest('base64url');
  }

  private async evict(key: string): Promise<void> {
    const session = this.sessions.get(key);
    if (!session) return;
    this.sessions.delete(key);
    if (session.tokenId) this.staleTokenIds.set(key, session.tokenId);
    await session.connection.close();
  }

  private async sweep(): Promise<void> {
    const now = this.now();
    for (const [key, session] of this.sessions) {
      if (now - session.createdAt > this.maxSessionAgeMs || now - session.lastUsedAt > this.idleMs) await this.evict(key);
    }
    while (this.sessions.size >= this.maxSessions) {
      const oldest = [...this.sessions.values()].sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0];
      if (!oldest) break;
      await this.evict(oldest.key);
    }
    if (this.staleTokenIds.size > this.maxSessions * 4) this.staleTokenIds.clear();
  }

  private async open(api: SpalaApiClient, key: string, projectId: string): Promise<Session> {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const stale = this.staleTokenIds.get(key);
    const prepare = () => api.prepareProjectMcp(
      projectId,
      'gateway',
      { requestId: randomBytes(16).toString('base64url'), challenge },
      'full',
      stale ? { revokeTokenIds: [stale] } : {},
    );
    let prepared = await prepare();
    // A project that was just created is set up in the background. Wait for it here, so the caller
    // does not have to guess that "not ready" is different from "switched off".
    const deadline = this.now() + this.provisioningWaitMs;
    while (isProjectProvisioning(prepared.status) && this.now() < deadline) {
      await this.sleep(this.provisioningPollMs);
      prepared = await prepare();
    }
    if (isProjectProvisioning(prepared.status)) {
      throw new ProjectGatewayError('project_not_ready', 'This project is still being set up, which is normal right after it is created. Nothing needs to be switched on. Wait about 30 seconds and make the same call again; do not ask the user to change settings.');
    }
    if (isProjectProvisioningFailed(prepared.status)) {
      throw new ProjectGatewayError('project_setup_failed', 'Spala could not finish setting up this project. Create a new project, or ask the user to contact Spala support about this one.');
    }
    if (!prepared.mcpEnabled) {
      throw new ProjectGatewayError('project_mcp_disabled', 'MCP is turned off for this project. Turn it on in the project settings (Settings > Security), then try again.');
    }
    const consumed = await api.consumeProjectMcpBootstrap(prepared, verifier);
    const connection = await this.connector(consumed.mcpUrl, consumed.accessToken);
    this.staleTokenIds.delete(key);
    const now = this.now();
    return { key, tokenId: prepared.tokenId, connection, createdAt: now, lastUsedAt: now };
  }

  private async session(api: SpalaApiClient, userId: string, projectId: string): Promise<Session> {
    await this.sweep();
    const key = this.key(userId, projectId);
    const existing = this.sessions.get(key);
    if (existing) {
      existing.lastUsedAt = this.now();
      return existing;
    }
    const inFlight = this.pending.get(key);
    if (inFlight) return inFlight;
    const opening = this.open(api, key, projectId).then(session => {
      this.sessions.set(key, session);
      return session;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, opening);
    return opening;
  }

  /** Runs `use` with a project session; on an authorization failure the session is re-minted once. */
  private async withSession<T>(api: SpalaApiClient, userId: string, projectId: string, use: (session: Session) => Promise<T>): Promise<T> {
    const first = await this.session(api, userId, projectId);
    try {
      return await use(first);
    } catch (error) {
      if (!isAuthorizationFailure(error)) throw error;
      await this.evict(first.key);
      const second = await this.session(api, userId, projectId);
      return await use(second);
    }
  }

  async listTools(api: SpalaApiClient, userId: string, projectId: string): Promise<ProjectToolInfo[]> {
    return await this.withSession(api, userId, projectId, async session => {
      if (!session.tools) session.tools = (await session.connection.listTools()).filter(tool => !isGatewayBlockedTool(tool.name));
      return session.tools;
    });
  }

  async callTool(
    api: SpalaApiClient,
    userId: string,
    projectId: string,
    name: string,
    args: Record<string, unknown>,
    mode: 'read' | 'write',
  ): Promise<ProjectToolResult> {
    if (/^frontend_(upload_start|upload_zip|validate_upload|preview_upload)$/.test(name)) {
      throw new ProjectGatewayError('use_site_publish', 'To put a page live, run spala_website_publish with projectId and files = [{ path, content }]. It uploads, checks and activates the site in one step. To add photos or change a few files of a site that is already live, run frontend_request_images or frontend_update_files through spala_app_build, then frontend_activate_upload with the returned uploadId.');
    }
    if (isGatewayBlockedTool(name)) {
      throw new ProjectGatewayError('project_tool_not_available', `${name} is not available through this connector. Deleting resources and writing records directly are done in the Spala dashboard or a coding agent.`);
    }
    return await this.withSession(api, userId, projectId, async session => {
      if (!session.tools) session.tools = (await session.connection.listTools()).filter(tool => !isGatewayBlockedTool(tool.name));
      const tool = session.tools.find(candidate => candidate.name === name);
      if (!tool) {
        throw new ProjectGatewayError('project_tool_not_found', `This project has no tool named ${name}. Call spala_app_read with only the projectId to see the available tools.`);
      }
      if (mode === 'read' && !isReadOnlyProjectTool(tool)) {
        throw new ProjectGatewayError('project_tool_not_read_only', `${name} can change the project. Use spala_app_build for it.`);
      }
      const result = await session.connection.callTool(name, args);
      if (Buffer.byteLength(JSON.stringify(result.content ?? [])) > MAX_PROJECT_RESULT_BYTES) {
        throw new ProjectGatewayError('project_result_too_large', `${name} returned more than this connector can pass on. Narrow the request (for example a smaller limit or one resource) and try again.`);
      }
      return result;
    });
  }

  /**
   * Puts a static site live under the project URL. The files arrive as text (or base64) because a chat
   * client has no file system; the archive is built here and handed to the project's own upload and
   * activation tools, which validate it before anything is served.
   */
  async publishSite(api: SpalaApiClient, userId: string, projectId: string, files: SiteFile[]): Promise<{ url: string | null; files: string[]; warnings: unknown[] }> {
    let entries: Array<{ path: string; data: Buffer }>;
    try {
      entries = readSiteFiles(files);
    } catch (error) {
      if (error instanceof SiteArchiveError) throw new ProjectGatewayError('site_files_invalid', error.message);
      throw error;
    }
    const zip = buildZip(entries);
    return await this.withSession(api, userId, projectId, async session => {
      const uploaded = projectToolData(await session.connection.callTool('frontend_upload_zip', {
        fileBase64: zip.toString('base64'),
        fileSizeBytes: zip.length,
        sha256: createHash('sha256').update(zip).digest('hex'),
        filename: 'site.zip',
      }), 'The site was not accepted');
      const uploadId = typeof uploaded.uploadId === 'string' ? uploaded.uploadId : '';
      if (!uploadId) throw new ProjectGatewayError('site_publish_failed', 'The site was not accepted: the project returned no upload to activate.');
      const activated = projectToolData(await session.connection.callTool('frontend_activate_upload', { uploadId }), 'The site was uploaded but could not be made live');
      const status = (activated.status && typeof activated.status === 'object' ? activated.status : {}) as Record<string, unknown>;
      return {
        url: typeof status.hostedUrl === 'string' ? status.hostedUrl : null,
        files: entries.map(entry => entry.path),
        warnings: Array.isArray(uploaded.warnings) ? uploaded.warnings.slice(0, 20) : [],
      };
    });
  }

  /** Test helper: number of cached sessions. */
  get size(): number {
    return this.sessions.size;
  }
}

/** Reads the `data` object of a frontend hosting tool result; a failed call becomes a gateway error with the project's reason. */
function projectToolData(result: ProjectToolResult, failure: string): Record<string, unknown> {
  const textPart = (Array.isArray(result.content) ? result.content : []).find(part => (part as { type?: unknown }).type === 'text') as { text?: unknown } | undefined;
  const raw = typeof textPart?.text === 'string' ? textPart.text : '';
  if (result.isError) throw new ProjectGatewayError('site_publish_failed', `${failure}: ${raw.slice(0, 600) || 'no reason given'}`);
  try {
    const parsed = JSON.parse(raw) as { data?: unknown };
    if (parsed && typeof parsed.data === 'object' && parsed.data) return parsed.data as Record<string, unknown>;
  } catch { /* handled below */ }
  throw new ProjectGatewayError('site_publish_failed', `${failure}: the project returned an unexpected answer.`);
}

export class ProjectGatewayError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** Only an HTTP 401 from the project transport counts; error text is never inspected, so a tool is not re-run by accident. */
function isAuthorizationFailure(error: unknown): boolean {
  const record = error as { code?: unknown } | null;
  return !!record && record.code === 401;
}

export const projectGateway = new ProjectGateway();
