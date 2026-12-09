import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHash, randomBytes } from 'node:crypto';
import type { SpalaApiClient } from './spalaApi.js';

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

/** Tools never offered through the gateway in v1: deletions and direct data writes. */
export function isGatewayBlockedTool(name: string): boolean {
  return /(^|_)delete($|_)/.test(name)
    || /_uninstall$/.test(name)
    || /_remove(_|$)/.test(name)
    || /_revoke$/.test(name)
    || /^data_(create|update|delete)$/.test(name)
    || /_rollback_/.test(name)
    || /^mcp_(connect|disconnect|switch_project|list_projects)$/.test(name);
}

export function isReadOnlyProjectTool(tool: ProjectToolInfo): boolean {
  return tool.annotations?.['readOnlyHint'] === true && tool.annotations?.['destructiveHint'] !== true;
}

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

  constructor(options: ProjectGatewayOptions = {}) {
    this.connector = options.connector || sdkProjectConnector;
    this.maxSessionAgeMs = options.maxSessionAgeMs ?? 8 * 60 * 60 * 1000;
    this.idleMs = options.idleMs ?? 60 * 60 * 1000;
    this.maxSessions = options.maxSessions ?? 500;
    this.now = options.now || Date.now;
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
    const prepared = await api.prepareProjectMcp(
      projectId,
      'gateway',
      { requestId: randomBytes(16).toString('base64url'), challenge },
      'full',
      stale ? { revokeTokenIds: [stale] } : {},
    );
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
    if (isGatewayBlockedTool(name)) {
      throw new ProjectGatewayError('project_tool_not_available', `${name} is not available through this connector. Deleting resources and writing records directly are done in the Spala dashboard or a coding agent.`);
    }
    return await this.withSession(api, userId, projectId, async session => {
      if (!session.tools) session.tools = (await session.connection.listTools()).filter(tool => !isGatewayBlockedTool(tool.name));
      const tool = session.tools.find(candidate => candidate.name === name);
      if (!tool) {
        throw new ProjectGatewayError('project_tool_not_found', `This project has no tool named ${name}. Call project_tools to see the available tools.`);
      }
      if (mode === 'read' && !isReadOnlyProjectTool(tool)) {
        throw new ProjectGatewayError('project_tool_not_read_only', `${name} can change the project. Use project_call for it.`);
      }
      return await session.connection.callTool(name, args);
    });
  }

  /** Test helper: number of cached sessions. */
  get size(): number {
    return this.sessions.size;
  }
}

export class ProjectGatewayError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

function isAuthorizationFailure(error: unknown): boolean {
  const record = error as { code?: unknown; status?: unknown; message?: unknown } | null;
  if (!record) return false;
  if (record.code === 401 || record.status === 401) return true;
  return typeof record.message === 'string' && /\b401\b|unauthori[sz]ed|invalid_token/i.test(record.message);
}

export const projectGateway = new ProjectGateway();
