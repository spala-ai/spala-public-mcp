import { isIP } from 'node:net';
import type { AppConfig } from './config.js';
import {
  PUBLIC_MCP_PLATFORM_ROUTES,
  PUBLIC_MCP_SERVICE_AUTH_HEADER,
} from './publicMcpContract.js';

export type SpalaUser = {
  id: string;
  email?: string;
  name?: string;
  firstName?: string;
  lastName?: string;
};

export type SpalaOrganization = {
  id: string;
  name?: string;
};

export type SpalaPrincipal = {
  subject: string;
  user: SpalaUser;
  organizations: SpalaOrganization[];
};

export type SpalaProject = {
  id: string;
  name: string;
  status: string;
  subdomain: string;
  organizationId?: string;
  /** Public address of the running app or site. Absent until its domain is ready. */
  appUrl?: string;
};

export type ProjectMcpHandoff = {
  projectId: string;
  projectName: string;
  status: string;
  projectUrl: string;
  mcpEnabled: boolean;
  mcpUrl?: string;
  manifestUrl?: string;
};

export function isProjectProvisioning(status: string): boolean {
  return ['pending', 'provisioning', 'creating', 'queued', 'initializing'].includes(status.toLowerCase());
}

export function isProjectProvisioningFailed(status: string): boolean {
  return ['failed', 'error', 'provisioning_failed'].includes(status.toLowerCase());
}

export type PreparedProjectMcpHandoff = ProjectMcpHandoff & {
  bootstrapConsumeUrl?: string;
  /** Id of the project MCP token behind the bootstrap; used only by the server-side gateway to revoke it later. */
  tokenId?: string;
};

/** Project MCP clients. 'gateway' = mcp.spala.ai itself redeems the PKCE-bound bootstrap for claude.ai. */
export type ProjectMcpClient = 'codex' | 'roo' | 'claude-code' | 'cursor' | 'a2a' | 'gateway';

export type ProjectMcpPrepareOptions = {
  /** Gateway only: earlier gateway token ids for this user and project, revoked with the fresh builder session. */
  revokeTokenIds?: string[];
};

export type ConsumedProjectMcpBootstrap = {
  accessToken: string;
  mcpUrl: string;
  expiresAt?: string;
};

export type ProjectBootstrapProof = {
  requestId: string;
  challenge: string;
};

export type ProjectMcpToolProfile = 'full' | 'guided';

export type ProjectOrganizationInput = {
  organizationId?: string;
};

export type CreateProjectInput = ProjectOrganizationInput & {
  name: string;
};

export type SetupAccountInput = {
  firstName?: string;
  lastName?: string;
  companyName?: string;
};

export type SetupAccountResult = {
  principal: SpalaPrincipal;
  organization: SpalaOrganization;
  profileUpdated: boolean;
  organizationCreated: boolean;
};

export type CreateOrganizationInput = {
  name: string;
};

/** Error code for a staging database request whose result is not known, for example after a timeout. */
export const STAGING_DATABASE_RESULT_UNKNOWN = 'staging_database_result_unknown';

export type CreatedStagingDatabase = {
  /** True when the project had a second database before this request. */
  existed: boolean;
  database?: string;
};

export type UsedStagingDatabase = {
  database?: string;
  previousDatabase?: string;
};

export type SpalaApiClient = {
  getPrincipal(): Promise<SpalaPrincipal>;
  setupAccount(input: SetupAccountInput): Promise<SetupAccountResult>;
  createOrganization(input: CreateOrganizationInput): Promise<SpalaOrganization>;
  listProjects(input?: ProjectOrganizationInput): Promise<{ organization: SpalaOrganization; projects: SpalaProject[] }>;
  createProject(input: CreateProjectInput): Promise<{ organization: SpalaOrganization; project: SpalaProject }>;
  getProjectHandoff(projectId: string): Promise<ProjectMcpHandoff>;
  getProjectEnvironments(projectId: string): Promise<{ hasStaging: boolean }>;
  createStagingDatabase(projectId: string): Promise<CreatedStagingDatabase>;
  useStagingDatabase(projectId: string): Promise<UsedStagingDatabase>;
  prepareProjectMcp(
    projectId: string,
    client: ProjectMcpClient,
    bootstrapProof?: ProjectBootstrapProof,
    toolProfile?: ProjectMcpToolProfile,
    options?: ProjectMcpPrepareOptions,
  ): Promise<PreparedProjectMcpHandoff>;
  /** Gateway only: redeem a PKCE-bound project bootstrap on the server. The token never leaves this process. */
  consumeProjectMcpBootstrap(
    prepared: PreparedProjectMcpHandoff,
    codeVerifier: string,
  ): Promise<ConsumedProjectMcpBootstrap>;
};

export const DEFAULT_PROJECT_MCP_SCOPE = 'builder,project,data';

export type SpalaDelegatedAccess = {
  platformAccessToken: string;
  clientHash: string;
};

export type SpalaApiErrorCategory =
  | 'authentication'
  | 'insufficient_scope'
  | 'forbidden'
  | 'organization_selection_required'
  | 'payment_required'
  | 'plan_restricted'
  | 'not_found'
  | 'upstream_unavailable'
  | 'invalid_upstream_response'
  | 'request_failed';

export type SpalaQuotaLimit = {
  resource: string;
  value: number;
  consumed: number;
  reserved?: number;
  projected?: number;
};

const SPALA_QUOTA_RESOURCES = new Set([
  'api_requests',
  'background_starts',
  'builder_mutations',
  'mcp_rate',
  'realtime_messages',
  'transfer_bytes',
]);

export class SpalaApiError extends Error {
  readonly category: SpalaApiErrorCategory;
  readonly status?: number;
  readonly code?: string;
  readonly upstreamCode?: string;
  readonly retryAfterSeconds?: number;
  readonly resetAt?: string;
  readonly limit?: SpalaQuotaLimit;
  readonly checkoutUrl?: string;
  readonly organizationChoices?: SpalaOrganization[];

  constructor(options: {
    category: SpalaApiErrorCategory;
    message: string;
    status?: number;
    code?: string;
    upstreamCode?: string;
    retryAfterSeconds?: number;
    resetAt?: string;
    limit?: SpalaQuotaLimit;
    checkoutUrl?: string;
    organizationChoices?: SpalaOrganization[];
  }) {
    super(options.message);
    this.name = 'SpalaApiError';
    this.category = options.category;
    this.status = options.status;
    this.code = options.code;
    this.upstreamCode = options.upstreamCode;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.resetAt = options.resetAt;
    this.limit = options.limit ? { ...options.limit } : undefined;
    this.checkoutUrl = options.checkoutUrl;
    this.organizationChoices = options.organizationChoices?.map(organization => ({ ...organization }));
  }
}

type FetchLike = typeof fetch;


function stringField(record: Record<string, unknown>, key: string, maximum = 256): string | undefined {
  const value = record[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= maximum ? trimmed : undefined;
}

function decodedVariants(value: string): string[] {
  const variants = [value];
  for (let depth = 0; depth < 4; depth += 1) {
    const current = variants[variants.length - 1]!;
    const decoded = current.replace(/(?:%[0-9a-f]{2})+/gi, encoded => {
      try {
        return decodeURIComponent(encoded);
      } catch {
        return encoded.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16))
        );
      }
    });
    if (decoded === current) break;
    variants.push(decoded);
  }
  return variants;
}

function containsSensitiveToken(value: string, sensitiveTokens: readonly string[]): boolean {
  const valueVariants = decodedVariants(value);
  return sensitiveTokens.some(token => {
    if (!token) return false;
    const tokenVariants = decodedVariants(token);
    return valueVariants.some(candidate =>
      tokenVariants.some(tokenVariant => tokenVariant && candidate.includes(tokenVariant))
    );
  });
}

function containsTemplatePlaceholder(value: string): boolean {
  return decodedVariants(value).some(candidate =>
    /[{}]/.test(candidate) || /%(?:25)*7[bd]/i.test(candidate)
  );
}

function ipv4Octets(value: string): number[] | undefined {
  const parts = value.split('.');
  if (parts.length !== 4) return undefined;
  const octets = parts.map(part => Number(part));
  return octets.every(part => Number.isInteger(part) && part >= 0 && part <= 255) ? octets : undefined;
}

function isForbiddenIpv4(octets: number[]): boolean {
  return octets[0] === 0 ||
    octets[0] === 10 ||
    octets[0] === 127 ||
    octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127 ||
    octets[0] === 169 && octets[1] === 254 ||
    octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31 ||
    octets[0] === 192 && octets[1] === 168 ||
    octets[0] >= 224;
}

function ipv4MappedOctets(normalizedIpv6: string): number[] | undefined {
  if (!normalizedIpv6.startsWith('::ffff:')) return undefined;
  const mapped = normalizedIpv6.slice('::ffff:'.length);
  const dotted = ipv4Octets(mapped);
  if (dotted) return dotted;

  const groups = mapped.split(':');
  if (groups.length !== 2) return undefined;
  const values = groups.map(group => Number.parseInt(group, 16));
  if (!values.every(value => Number.isInteger(value) && value >= 0 && value <= 0xffff)) return undefined;
  return [values[0] >> 8, values[0] & 0xff, values[1] >> 8, values[1] & 0xff];
}

function isForbiddenHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (normalized === 'localhost' || normalized === '::1' || normalized.endsWith('.localhost')) return true;

  const ipVersion = isIP(normalized);
  if (ipVersion === 4) {
    const octets = ipv4Octets(normalized);
    return !octets || isForbiddenIpv4(octets);
  }
  if (ipVersion === 6) {
    if (normalized === '::') return true;
    const mapped = ipv4MappedOctets(normalized);
    if (mapped) return isForbiddenIpv4(mapped);
    return normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb');
  }

  return false;
}

function hasValidProjectScopeQuery(url: URL): boolean {
  const entries = [...url.searchParams.entries()];
  if (entries.length < 1 || entries.length > 2) return false;
  if (url.searchParams.getAll('scope').length > 1 || url.searchParams.getAll('profile').length > 1) return false;
  if (entries.some(([key]) => key !== 'scope' && key !== 'profile')) return false;

  const profile = url.searchParams.get('profile');
  if (profile !== null && profile !== 'full' && profile !== 'guided') return false;

  const value = url.searchParams.get('scope');
  if (value === null) return profile !== null;

  const scopes = value.split(',');
  const allowedScopes = new Set(['builder', 'project', 'data']);
  return scopes.length > 0
    && scopes.every(scope => scope.length > 0 && allowedScopes.has(scope))
    && new Set(scopes).size === scopes.length;
}

function projectScopeFromUrl(value: string | undefined): string {
  if (!value) return DEFAULT_PROJECT_MCP_SCOPE;
  return new URL(value).searchParams.get('scope') || DEFAULT_PROJECT_MCP_SCOPE;
}

function sameProjectScope(left: string, right: string): boolean {
  const leftScopes = left.split(',').sort();
  const rightScopes = right.split(',').sort();
  return leftScopes.length === rightScopes.length
    && leftScopes.every((scope, index) => scope === rightScopes[index]);
}

function applyAuthorizedProjectScope(value: string, authorizedScope: string): string {
  const parsed = new URL(value);
  const existingScope = parsed.searchParams.get('scope');
  if (existingScope && !sameProjectScope(existingScope, authorizedScope)) {
    throw new SpalaApiError({
      category: 'invalid_upstream_response',
      code: 'project_mcp_scope_mismatch',
      message: 'The project backend returned an MCP URL with a different scope than the authorized bootstrap.',
    });
  }
  if (!existingScope) parsed.searchParams.set('scope', authorizedScope);
  return parsed.toString();
}

function applyProjectToolProfile(value: string, toolProfile: ProjectMcpToolProfile): string {
  const parsed = new URL(value);
  const existingProfile = parsed.searchParams.get('profile');
  if (existingProfile && existingProfile !== 'full' && existingProfile !== 'guided') {
    throw new SpalaApiError({
      category: 'invalid_upstream_response',
      code: 'project_mcp_profile_invalid',
      message: 'The project backend returned an invalid MCP tool profile.',
    });
  }
  if (existingProfile && existingProfile !== toolProfile) {
    throw new SpalaApiError({
      category: 'invalid_upstream_response',
      code: 'project_mcp_profile_mismatch',
      message: 'The project backend returned an MCP URL with a different tool profile than requested.',
    });
  }
  if (toolProfile === 'guided' && !existingProfile) parsed.searchParams.set('profile', 'guided');
  return parsed.toString();
}

function parsePublicHttpsUrl(value: unknown, options: { allowProjectScope?: boolean; requireCanonical?: boolean } = {}): string | undefined {
  if (typeof value !== 'string' || !value || value !== value.trim() || value.length > 2_048) return undefined;
  const raw = value;
  if (/\/(?:\.{1,2}|%2e(?:%2e)?)(?:\/|$)/i.test(raw)) return undefined;
  if (containsTemplatePlaceholder(raw)) return undefined;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }

  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return undefined;
  if (url.search) {
    if (!options.allowProjectScope || !hasValidProjectScopeQuery(url)) return undefined;
  }
  if (!url.hostname || isForbiddenHostname(url.hostname)) return undefined;
  if (url.pathname.includes('//') || /%2f|%5c/i.test(url.pathname)) return undefined;

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    return undefined;
  }
  if (decodedPath.split('/').some(segment => segment === '.' || segment === '..')) return undefined;

  if (options.requireCanonical && url.toString() !== raw) return undefined;
  return raw;
}

/** Accept only a complete public HTTPS MCP endpoint explicitly returned by the platform. */
export function parseProjectMcpUrl(value: unknown): string | undefined {
  const parsed = parsePublicHttpsUrl(value, { allowProjectScope: true, requireCanonical: true });
  if (!parsed) return undefined;
  const url = new URL(parsed);
  if (!/\/mcp\/?$/.test(url.pathname)) return undefined;
  return parsed;
}

/** Parse only the documented project list/create fields. */
export function parseProjectRecord(raw: unknown): SpalaProject | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const id = stringField(record, 'id');
  const name = stringField(record, 'project_name');
  const status = stringField(record, 'status', 128);
  const subdomain = stringField(record, 'subdomain');
  if (!id || !name || !status || !subdomain) return undefined;
  const appUrl = parsePublicHttpsUrl(record['appUrl']);
  return { id, name, status, subdomain, ...(appUrl ? { appUrl } : {}) };
}

export function parseProjectHandoff(raw: unknown): ProjectMcpHandoff | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const projectId = stringField(record, 'projectId');
  const projectName = stringField(record, 'projectName');
  const status = stringField(record, 'status', 128);
  const projectUrl = parsePublicHttpsUrl(record['projectUrl']);
  const mcpEnabled = record['mcpEnabled'];
  if (!projectId || !projectName || !status || !projectUrl || typeof mcpEnabled !== 'boolean') return undefined;

  const mcpUrl = record['mcpUrl'] == null ? undefined : parseProjectMcpUrl(record['mcpUrl']);
  const manifestUrl = record['manifestUrl'] == null
    ? undefined
    : parsePublicHttpsUrl(record['manifestUrl'], { allowProjectScope: true, requireCanonical: true });
  if (record['mcpUrl'] != null && !mcpUrl) return undefined;
  if (record['manifestUrl'] != null && !manifestUrl) return undefined;
  if (mcpEnabled && (!mcpUrl || !manifestUrl)) return undefined;
  return { projectId, projectName, status, projectUrl, mcpEnabled, mcpUrl, manifestUrl };
}

function parseOrganization(raw: unknown): SpalaOrganization | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const id = stringField(record, 'id') ?? stringField(record, 'organization_id');
  if (!id) return undefined;
  return { id, name: stringField(record, 'name') ?? stringField(record, 'organization_name') };
}

function parsePrincipal(raw: unknown): SpalaPrincipal | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const userRaw = record['user'];
  const organizationsRaw = record['organizations'];
  if (!userRaw || typeof userRaw !== 'object' || Array.isArray(userRaw) || !Array.isArray(organizationsRaw)) return undefined;
  const userRecord = userRaw as Record<string, unknown>;
  const id = stringField(userRecord, 'id');
  if (!id) return undefined;
  const organizations = organizationsRaw.map(parseOrganization);
  if (organizations.some(organization => !organization)) return undefined;
  const user: SpalaUser = {
    id,
    email: stringField(userRecord, 'email', 320),
    name: stringField(userRecord, 'name'),
    firstName: stringField(userRecord, 'first_name') ?? stringField(userRecord, 'firstName'),
    lastName: stringField(userRecord, 'last_name') ?? stringField(userRecord, 'lastName'),
  };
  return { subject: id, user, organizations: organizations as SpalaOrganization[] };
}

function parseProjectCollection(raw: unknown): SpalaProject[] | undefined {
  const values = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray((raw as Record<string, unknown>)['projects'])
      ? (raw as Record<string, unknown>)['projects'] as unknown[]
      : undefined;
  if (!values) return undefined;
  const projects = values.map(parseProjectRecord);
  return projects.some(project => !project) ? undefined : projects as SpalaProject[];
}

function parseCreatedProject(raw: unknown): SpalaProject | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  return parseProjectRecord(record['project'] ?? record);
}

function parseCreatedOrganization(raw: unknown): SpalaOrganization | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  return parseOrganization(record['organization'] ?? record['data'] ?? record);
}

function normalizedCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').slice(0, 128).replace(/^[_-]+|[_-]+$/g, '');
  return normalized || undefined;
}

function nonNegativeSafeInteger(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
}

function safeRetryAfterSeconds(value: unknown): number | undefined {
  const parsed = nonNegativeSafeInteger(value);
  return parsed !== undefined && parsed <= 31_536_000 ? parsed : undefined;
}

function canonicalResetAt(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 32) return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value ? value : undefined;
}

function safeQuotaLimit(raw: unknown): SpalaQuotaLimit | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const resource = record['resource'];
  const value = nonNegativeSafeInteger(record['value']);
  const consumed = nonNegativeSafeInteger(record['consumed']);
  const reserved = record['reserved'] === undefined ? undefined : nonNegativeSafeInteger(record['reserved']);
  const projected = record['projected'] === undefined ? undefined : nonNegativeSafeInteger(record['projected']);
  if (
    typeof resource !== 'string'
    || !SPALA_QUOTA_RESOURCES.has(resource)
    || value === undefined
    || consumed === undefined
    || (record['reserved'] !== undefined && reserved === undefined)
    || (record['projected'] !== undefined && projected === undefined)
  ) return undefined;
  return {
    resource,
    value,
    consumed,
    ...(reserved !== undefined ? { reserved } : {}),
    ...(projected !== undefined ? { projected } : {}),
  };
}

function safeErrorPayload(raw: unknown, sensitiveTokens: readonly string[]): {
  code?: string;
  message?: string;
  checkoutUrl?: string;
  retryAfterSeconds?: number;
  resetAt?: string;
  limit?: SpalaQuotaLimit;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const record = raw as Record<string, unknown>;
  const nested = record['error'];
  const nestedRecord = nested && typeof nested === 'object' && !Array.isArray(nested)
    ? nested as Record<string, unknown>
    : undefined;
  const rawCode = nestedRecord?.['code'] ?? record['code'] ?? (typeof nested === 'string' ? nested : undefined);
  const code = typeof rawCode === 'string' && !containsSensitiveToken(rawCode, sensitiveTokens)
    ? normalizedCode(rawCode)
    : undefined;
  const rawMessage = (nestedRecord ? stringField(nestedRecord, 'message', 1_000) : undefined)
    ?? stringField(record, 'message', 1_000);
  const message = rawMessage
    ? sensitiveTokens.reduce((value, token) => token ? value.split(token).join('[redacted]') : value, rawMessage)
    : undefined;
  const rawCheckoutUrl = nestedRecord?.['checkoutUrl'] ?? nestedRecord?.['checkout_url'] ?? record['checkoutUrl'] ?? record['checkout_url'];
  const checkoutUrl = typeof rawCheckoutUrl === 'string' && !containsSensitiveToken(rawCheckoutUrl, sensitiveTokens)
    ? parsePublicHttpsUrl(rawCheckoutUrl)
    : undefined;
  const retryAfterSeconds = safeRetryAfterSeconds(nestedRecord?.['retryAfterSeconds'] ?? record['retryAfterSeconds']);
  const resetAt = canonicalResetAt(nestedRecord?.['resetAt'] ?? record['resetAt']);
  const limit = safeQuotaLimit(nestedRecord?.['limit'] ?? record['limit']);
  return { code, message, checkoutUrl, retryAfterSeconds, resetAt, limit };
}

function errorCategory(status: number, code?: string, message?: string): SpalaApiErrorCategory {
  if (status === 401 && code === 'invalid_service_auth') return 'upstream_unavailable';
  if (code === 'invalid_token' || code === 'access_denied') return 'authentication';
  if (status === 401) return 'authentication';
  if (status === 403 && code === 'insufficient_scope') return 'insufficient_scope';
  if (status === 402) return 'payment_required';
  if (status === 404) return 'not_found';
  if (status >= 500) return 'upstream_unavailable';
  if (/(?:free[ _-]?plan|plan[ _-]?restricted|payment|billing|subscription|upgrade|quota)/i.test(`${code || ''} ${message || ''}`)) {
    return 'plan_restricted';
  }
  if (status === 403) return 'forbidden';
  return 'request_failed';
}

function defaultErrorMessage(category: SpalaApiErrorCategory): string {
  if (category === 'authentication') return 'The Spala MCP access token is invalid or expired.';
  if (category === 'insufficient_scope') return 'The Spala MCP access token does not include the required public MCP scope.';
  if (category === 'organization_selection_required') return 'Select an organization before continuing.';
  if (category === 'payment_required' || category === 'plan_restricted') return 'This operation requires an eligible Spala plan or completed payment.';
  if (category === 'forbidden') return 'The authenticated user is not allowed to perform this project operation.';
  if (category === 'not_found') return 'The requested Spala resource was not found.';
  if (category === 'upstream_unavailable') return 'The Spala control plane is temporarily unavailable.';
  return 'The Spala control-plane request failed.';
}

function objectField(raw: unknown, key: string): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = (raw as Record<string, unknown>)[key];
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** A bare database name only. Anything shaped like a host, URL or connection string is dropped. */
function databaseName(raw: unknown, key: string): string | undefined {
  const name = objectField(raw, key)?.['database_name'];
  return typeof name === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(name) ? name : undefined;
}

const STAGING_EXISTS_MESSAGES = new Set([
  'This project already has staging.',
  'This project already has a second database environment.',
]);

/** Many conflicts answer 409; only these exact messages mean the staging database is already there. */
function saysStagingExists(status: number, payload: unknown): boolean {
  if (status !== 409 || !payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const record = payload as Record<string, unknown>;
  const nested = objectField(payload, 'error');
  return [record['error'], record['message'], record['code'], nested?.['message'], nested?.['code']]
    .some(value => typeof value === 'string' && STAGING_EXISTS_MESSAGES.has(value.trim()));
}

const STAGING_ALREADY_EXISTS = 'staging_database_exists';

/** Fixed text only: these errors describe database work, so nothing the upstream wrote is carried over. */
function stagingDatabaseError(status: number, payload: unknown): SpalaApiError {
  if (saysStagingExists(status, payload)) {
    return new SpalaApiError({ category: 'request_failed', status, code: STAGING_ALREADY_EXISTS, message: 'The staging database already exists.' });
  }
  const parsed = safeErrorPayload(payload, []);
  const answered = Boolean(parsed.code || parsed.message);
  // The API itself answers 502 and 503 with an error body. Without one, a proxy gave up and the work may still be running.
  if (status === 408 || (status >= 500 && !((status === 502 || status === 503) && answered))) {
    return stagingDatabaseResultUnknown(status);
  }
  const category = status === 409 || status === 423
    ? 'request_failed'
    : errorCategory(status, parsed.code, parsed.message);
  return new SpalaApiError({ category, status, message: defaultErrorMessage(category) });
}

function stagingDatabaseResultUnknown(status?: number): SpalaApiError {
  return new SpalaApiError({
    category: 'upstream_unavailable',
    status,
    code: STAGING_DATABASE_RESULT_UNKNOWN,
    message: 'The result of the staging database request is not known.',
  });
}

function isAmbiguousProjectCreateFailure(error: unknown): error is SpalaApiError {
  if (!(error instanceof SpalaApiError)) return false;
  const ambiguousStatus = error.status === undefined
    || error.status >= 500
    || (error.status >= 200 && error.status < 300);
  return ambiguousStatus
    && (
      error.category === 'upstream_unavailable'
      || error.category === 'invalid_upstream_response'
      || error.category === 'request_failed'
    );
}

async function readBoundedResponseBody(response: Response, maximumBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > maximumBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new SpalaApiError({
      category: 'invalid_upstream_response',
      status: response.status,
      code: 'upstream_response_too_large',
      message: 'The Spala control plane returned a response that exceeds the allowed size.',
    });
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SpalaApiError({
          category: 'invalid_upstream_response',
          status: response.status,
          code: 'upstream_response_too_large',
          message: 'The Spala control plane returned a response that exceeds the allowed size.',
        });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

function validBearerToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 8_192 && !/\s/.test(value);
}

type ProjectAccess = {
  projectUrl: string;
  token: string;
  externalAuthHandoff?: string;
};

function parseProjectBaseUrl(value: unknown): string | undefined {
  const parsed = parsePublicHttpsUrl(value);
  if (!parsed) return undefined;
  const url = new URL(parsed);
  if (url.search || url.hash) return undefined;
  return url.toString().replace(/\/$/, '');
}

function decodeBase64Url(value: string): string | undefined {
  if (!value || value.length > 4_096 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return undefined;
  try {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    const canonicalInput = value.replace(/=+$/, '');
    const canonicalOutput = Buffer.from(decoded, 'utf8').toString('base64').replace(/=+$/, '');
    return canonicalInput === canonicalOutput ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function parseProjectAccess(raw: unknown, expectedProjectUrlValue: string): ProjectAccess | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const accessUrlValue = stringField(record, 'url', 16_384);
  if (!accessUrlValue) return undefined;

  let accessUrl: URL;
  try {
    accessUrl = new URL(accessUrlValue);
  } catch {
    return undefined;
  }
  if (
    accessUrl.origin !== 'https://app.spala.ai'
    || accessUrl.pathname !== '/'
    || accessUrl.username
    || accessUrl.password
  ) return undefined;
  // The platform emits fragment credentials to keep them out of HTTP requests.
  // Keep legacy query delivery, but never combine the two credential channels.
  if (accessUrl.hash && accessUrl.search) return undefined;
  const credentialParams = accessUrl.hash
    ? new URLSearchParams(accessUrl.hash.slice(1))
    : accessUrl.searchParams;
  const entries = [...credentialParams.entries()];
  if (entries.length !== 2 || new Set(entries.map(([key]) => key)).size !== 2) return undefined;
  const hasLegacyProjectUrl = credentialParams.has('url');
  const hasExternalAuthHandoff = credentialParams.has('handoff');
  if (
    !credentialParams.has('auth_token')
    || hasLegacyProjectUrl === hasExternalAuthHandoff
  ) return undefined;

  const token = credentialParams.get('auth_token');
  if (!validBearerToken(token)) return undefined;
  const expectedProjectUrl = parseProjectBaseUrl(expectedProjectUrlValue);
  if (!expectedProjectUrl) return undefined;

  if (hasExternalAuthHandoff) {
    const externalAuthHandoff = credentialParams.get('handoff');
    if (!validBearerToken(externalAuthHandoff) || externalAuthHandoff.length < 16) return undefined;
    return { projectUrl: expectedProjectUrl, token, externalAuthHandoff };
  }

  const encodedProjectUrl = credentialParams.get('url');
  if (!encodedProjectUrl) return undefined;
  const projectUrl = parseProjectBaseUrl(decodeBase64Url(encodedProjectUrl));
  if (!projectUrl || !expectedProjectUrl || projectUrl !== expectedProjectUrl) return undefined;
  return { projectUrl, token };
}

function parseResolvedExternalAuthBackend(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  return parseProjectBaseUrl((raw as Record<string, unknown>)['backend']);
}

type AgentInstructionBootstrapParseResult =
  | { consumeUrl: string }
  | {
      reason:
        | 'invalid_shape'
        | 'invalid_url'
        | 'untrusted_origin'
        | 'invalid_session_path'
        | 'invalid_scope'
        | 'scope_mismatch'
        | 'invalid_delivery_mode';
      diagnostic?: Record<string, string | number | boolean>;
    };

function bootstrapUrlDiagnostic(value: unknown): Record<string, string | number | boolean> {
  if (typeof value !== 'string') return { fieldType: typeof value, fieldPresent: value !== undefined };
  const diagnostic: Record<string, string | number | boolean> = {
    fieldType: 'string',
    length: value.length,
    trimmed: value === value.trim(),
  };
  try {
    const url = new URL(value);
    diagnostic.protocol = url.protocol;
    diagnostic.hasCredentials = Boolean(url.username || url.password);
    diagnostic.hasQuery = Boolean(url.search);
    diagnostic.hasFragment = Boolean(url.hash);
    diagnostic.canonical = url.toString() === value;
    diagnostic.forbiddenHostname = isForbiddenHostname(url.hostname);
    diagnostic.doubleSlashPath = url.pathname.includes('//');
    diagnostic.encodedSlash = /%2f|%5c/i.test(url.pathname);
  } catch {
    diagnostic.parseable = false;
  }
  return diagnostic;
}

function projectRuntimeBaseUrl(mcpUrl: string): URL | undefined {
  const parsedMcpUrl = parseProjectMcpUrl(mcpUrl);
  if (!parsedMcpUrl) return undefined;
  const url = new URL(parsedMcpUrl);
  const mcpPath = url.pathname.replace(/\/+$/, '');
  if (!mcpPath.endsWith('/mcp')) return undefined;
  url.pathname = mcpPath.slice(0, -'/mcp'.length) || '/';
  url.search = '';
  return url;
}

function projectRuntimeEndpoint(runtimeBaseUrl: URL, pathname: string): URL {
  const url = new URL(runtimeBaseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${pathname}`;
  return url;
}

const RESERVED_SHARED_RUNTIME_SLUGS = new Set([
  'root',
  'api',
  'mcp',
  'auth',
  'health',
  'internal',
]);

function trustedProjectRuntime(
  runtimeBaseUrl: URL,
  accessProjectUrl: string,
  trustedSharedRuntimeOrigins: readonly string[],
): boolean {
  const accessBaseUrl = new URL(accessProjectUrl);
  const runtimePath = runtimeBaseUrl.pathname.replace(/\/+$/, '') || '/';
  const accessPath = accessBaseUrl.pathname.replace(/\/+$/, '') || '/';
  if (runtimeBaseUrl.origin === accessBaseUrl.origin && runtimePath === accessPath) {
    return true;
  }

  const sharedSlug = /^\/([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/.exec(runtimePath)?.[1];
  return trustedSharedRuntimeOrigins.includes(runtimeBaseUrl.origin)
    && Boolean(sharedSlug)
    && !RESERVED_SHARED_RUNTIME_SLUGS.has(sharedSlug!.toLowerCase());
}

function exchangedBuilderToken(
  raw: unknown,
  disallowedTokens: readonly string[],
): string | undefined {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown>
    : undefined;
  const token = record ? stringField(record, 'token', 8_192) : undefined;
  if (!validBearerToken(token) || containsSensitiveToken(token, disallowedTokens)) return undefined;
  return token;
}

function parseAgentInstructionBootstrap(
  raw: unknown,
  mcpUrl: string,
  authorizedScope: string,
  expectedDeliveryMode: 'one-time' | 'one-time-pkce' = 'one-time',
): AgentInstructionBootstrapParseResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { reason: 'invalid_shape' };
  const record = raw as Record<string, unknown>;
  const scopes = record['scopes'];
  if (!Array.isArray(scopes) || scopes.some(scope => typeof scope !== 'string')) {
    return { reason: 'invalid_scope' };
  }
  const sessionScope = scopes.join(',');
  if (!sessionScope || !sameProjectScope(sessionScope, authorizedScope)) {
    return { reason: 'scope_mismatch' };
  }
  if (record['deliveryMode'] !== expectedDeliveryMode) return { reason: 'invalid_delivery_mode' };

  const consumeUrlValue = stringField(record, 'consumeUrl', 4_096);
  const consumeUrl = parsePublicHttpsUrl(consumeUrlValue, {
    allowProjectScope: true,
    requireCanonical: true,
  });
  if (!consumeUrl) return { reason: 'invalid_url', diagnostic: bootstrapUrlDiagnostic(consumeUrlValue) };
  const parsed = new URL(consumeUrl);
  const expectedMcp = new URL(mcpUrl);
  const queryEntries = [...parsed.searchParams.entries()];
  const expectedProfile = expectedMcp.searchParams.get('profile');
  if (
    queryEntries.some(([key]) => key !== 'profile')
    || parsed.searchParams.getAll('profile').length > 1
    || parsed.searchParams.get('profile') !== expectedProfile
  ) {
    return { reason: 'invalid_url', diagnostic: bootstrapUrlDiagnostic(consumeUrlValue) };
  }
  if (parsed.origin !== expectedMcp.origin) return { reason: 'untrusted_origin' };

  const prefix = `${expectedMcp.pathname.replace(/\/+$/, '')}/agent-instructions/`;
  const suffix = '/consume';
  if (!parsed.pathname.startsWith(prefix) || !parsed.pathname.endsWith(suffix)) {
    return { reason: 'invalid_session_path' };
  }
  const sessionId = parsed.pathname.slice(prefix.length, -suffix.length);
  if (!/^mcp_agent_[A-Za-z0-9_-]{1,256}$/.test(sessionId)) {
    return { reason: 'invalid_session_path' };
  }
  return { consumeUrl };
}

function rethrowProjectStage(error: unknown, code: string): never {
  if (error instanceof SpalaApiError) {
    throw new SpalaApiError({
      category: error.category,
      status: error.status,
      code,
      upstreamCode: error.upstreamCode ?? error.code,
      retryAfterSeconds: error.retryAfterSeconds,
      resetAt: error.resetAt,
      limit: error.limit,
      message: error.message,
      checkoutUrl: error.checkoutUrl,
      organizationChoices: error.organizationChoices,
    });
  }
  throw error;
}

const PROJECT_BUILDER_AUTH_RETRY_DELAYS_MS = [250, 500, 1_000] as const;

function shouldRetryProjectBuilderAuth(error: unknown): boolean {
  if (!(error instanceof SpalaApiError)) return false;
  return error.category === 'upstream_unavailable'
    || (error.status === 409 && error.code === 'builder_auth_not_ready')
    || (error.status === 503 && error.code === 'DB_UNAVAILABLE');
}

function waitForProjectBuilderAuthRetry(delayMs: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, delayMs));
}

function rethrowProjectPreparation(error: unknown): never {
  const unavailable = error instanceof SpalaApiError && error.category === 'upstream_unavailable';
  throw new SpalaApiError({
    category: unavailable ? 'upstream_unavailable' : 'invalid_upstream_response',
    status: unavailable && error instanceof SpalaApiError ? error.status : undefined,
    code: 'project_mcp_preparation_failed',
    message: unavailable
      ? 'The authoritative project runtime is temporarily unavailable.'
      : 'The authoritative project MCP handoff could not be prepared.',
  });
}

function rejectInvalidProjectBootstrapMaterial(
  projectId: string,
  diagnostic: Record<string, unknown>,
): never {
  console.warn('[project_connect] Invalid project bootstrap material', {
    projectId,
    ...diagnostic,
  });
  throw new SpalaApiError({
    category: 'invalid_upstream_response',
    code: 'invalid_project_bootstrap_material',
    message: 'The project backend returned invalid MCP bootstrap material.',
  });
}

export function createSpalaApiClient(
  config: AppConfig,
  delegatedAccess: SpalaDelegatedAccess,
  fetchImpl: FetchLike = fetch,
): SpalaApiClient {
  const publicMcpAccessToken = delegatedAccess.platformAccessToken;
  if (!validBearerToken(publicMcpAccessToken)) {
    throw new SpalaApiError({ category: 'authentication', message: 'The Spala MCP access token is invalid.' });
  }
  if (!/^[a-f0-9]{64}$/.test(delegatedAccess.clientHash)) {
    throw new SpalaApiError({ category: 'authentication', message: 'The Spala MCP client binding is invalid.' });
  }

  let principalPromise: Promise<SpalaPrincipal> | undefined;

  const requestJson = async (method: 'GET' | 'POST' | 'PATCH', pathname: string, options?: {
    query?: Record<string, string>;
    body?: Record<string, unknown>;
    sensitiveTokens?: string[];
    timeoutMs?: number;
    toError?: (status: number, payload: unknown) => SpalaApiError;
  }): Promise<unknown> => {
    const url = new URL(pathname, config.spalaApiBaseUrl);
    for (const [key, value] of Object.entries(options?.query || {})) url.searchParams.set(key, value);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options?.timeoutMs ?? config.publicMcpPlatformTimeoutMs);
    try {
      const response = await fetchImpl(url, {
        method,
        headers: {
          authorization: `Bearer ${publicMcpAccessToken}`,
          [PUBLIC_MCP_SERVICE_AUTH_HEADER]: config.publicMcpPlatformServiceSecret,
          ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}),
        },
        body: options?.body ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
        redirect: 'error',
        cache: 'no-store',
      });
      const bodyText = await readBoundedResponseBody(response, config.publicMcpPlatformResponseLimitBytes);
      let payload: unknown;
      try {
        payload = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        if (response.ok) {
          throw new SpalaApiError({
            category: 'invalid_upstream_response',
            status: response.status,
            message: 'The Spala control plane returned an invalid response.',
          });
        }
      }

      if (!response.ok) {
        if (options?.toError) throw options.toError(response.status, payload);
        const parsed = safeErrorPayload(payload, [
          publicMcpAccessToken,
          config.publicMcpPlatformServiceSecret,
          ...(options?.sensitiveTokens || []),
        ]);
        const category = errorCategory(response.status, parsed.code, parsed.message);
        throw new SpalaApiError({
          category,
          status: response.status,
          code: parsed.code,
          upstreamCode: parsed.code,
          retryAfterSeconds: parsed.retryAfterSeconds,
          resetAt: parsed.resetAt,
          limit: parsed.limit,
          message: parsed.message || defaultErrorMessage(category),
          checkoutUrl: parsed.checkoutUrl,
        });
      }
      return payload;
    } catch (error) {
      if (error instanceof SpalaApiError) throw error;
      throw new SpalaApiError({
        category: 'upstream_unavailable',
        message: 'The Spala control plane is temporarily unavailable.',
      });
    } finally {
      clearTimeout(timeout);
    }
  };

  const requestProjectJson = async (
    url: URL,
    projectAccessToken: string,
    method: 'POST' | 'DELETE',
    body?: Record<string, unknown>,
    options: { authorization?: boolean; sensitiveTokens?: string[] } = {},
  ): Promise<unknown> => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), config.publicMcpPlatformTimeoutMs);
    try {
      const response = await fetchImpl(url, {
        method,
        headers: {
          ...(options.authorization === false ? {} : { authorization: `Bearer ${projectAccessToken}` }),
          ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
        redirect: 'error',
        cache: 'no-store',
      });
      const bodyText = await readBoundedResponseBody(response, config.publicMcpPlatformResponseLimitBytes);
      let payload: unknown;
      try {
        payload = bodyText ? JSON.parse(bodyText) : null;
      } catch {
        if (response.ok) {
          throw new SpalaApiError({
            category: 'invalid_upstream_response',
            status: response.status,
            message: 'The project backend returned an invalid response.',
          });
        }
      }
      if (!response.ok) {
        const parsed = safeErrorPayload(payload, [projectAccessToken, ...(options.sensitiveTokens || [])]);
        const category = errorCategory(response.status, parsed.code, parsed.message);
        throw new SpalaApiError({
          category,
          status: response.status,
          code: parsed.code,
          upstreamCode: parsed.code,
          retryAfterSeconds: parsed.retryAfterSeconds,
          resetAt: parsed.resetAt,
          limit: parsed.limit,
          message: parsed.message || defaultErrorMessage(category),
          checkoutUrl: parsed.checkoutUrl,
        });
      }
      return payload;
    } catch (error) {
      if (error instanceof SpalaApiError) throw error;
      throw new SpalaApiError({
        category: 'upstream_unavailable',
        message: 'The project backend is temporarily unavailable.',
      });
    } finally {
      clearTimeout(timeout);
    }
  };

  const getPrincipal = (): Promise<SpalaPrincipal> => {
    principalPromise ??= requestJson('GET', PUBLIC_MCP_PLATFORM_ROUTES.principal).then(payload => {
      const principal = parsePrincipal(payload);
      if (!principal) {
        throw new SpalaApiError({
          category: 'invalid_upstream_response',
          message: 'The Spala control plane returned an invalid identity response.',
        });
      }
      return principal;
    });
    return principalPromise;
  };

  const resolveOrganization = async (organizationId?: string): Promise<SpalaOrganization> => {
    const principal = await getPrincipal();
    const requestedId = organizationId?.trim();
    if (requestedId) {
      const organization = principal.organizations.find(candidate => candidate.id === requestedId);
      if (organization) return organization;
      throw new SpalaApiError({
        category: 'forbidden',
        status: 403,
        code: 'organization_access_denied',
        message: 'The requested organization is not available to the authenticated user.',
      });
    }
    if (principal.organizations.length === 0) {
      throw new SpalaApiError({
        category: 'forbidden',
        status: 403,
        code: 'organization_required',
        message: 'The authenticated user does not have an available Spala organization.',
      });
    }
    if (principal.organizations.length > 1) {
      throw new SpalaApiError({
        category: 'organization_selection_required',
        code: 'organization_selection_required',
        message: 'Multiple organizations are available. Provide organizationId to select one.',
        organizationChoices: principal.organizations,
      });
    }
    return principal.organizations[0]!;
  };

  const normalizeProjectId = (value: string): string => {
    const id = value.trim();
    if (!id || id.length > 256) {
      throw new SpalaApiError({ category: 'request_failed', message: 'Project ID must be between 1 and 256 characters.' });
    }
    return id;
  };

  const requestStagingDatabase = async (pathname: string): Promise<unknown> => {
    try {
      return await requestJson('POST', pathname, {
        timeoutMs: config.publicMcpStagingDatabaseTimeoutMs,
        toError: stagingDatabaseError,
      });
    } catch (error) {
      // No status is a timeout or a dropped connection; a success status here is an unreadable answer.
      if (error instanceof SpalaApiError && (error.status === undefined || error.status < 300)) {
        throw stagingDatabaseResultUnknown(error.status);
      }
      throw error;
    }
  };

  const verifiedProjectHandoff = (
    payload: unknown,
    expectedProjectId: string,
    sensitiveTokens: readonly string[] = [publicMcpAccessToken],
  ): ProjectMcpHandoff => {
    const handoff = parseProjectHandoff(payload);
    const containsAccessToken = handoff && Object.values(handoff).some(value =>
      typeof value === 'string' && containsSensitiveToken(value, sensitiveTokens)
    );
    if (!handoff || handoff.projectId !== expectedProjectId || containsAccessToken) {
      throw new SpalaApiError({
        category: 'invalid_upstream_response',
        message: 'Spala returned an invalid project MCP handoff.',
      });
    }
    return handoff;
  };

  return {
    getPrincipal,

    async setupAccount(input) {
      principalPromise = undefined;
      const principal = await getPrincipal();
      const firstName = principal.user.firstName || input.firstName?.trim();
      const lastName = principal.user.lastName || input.lastName?.trim();
      const companyName = input.companyName?.trim();
      // First and last name are optional: only the first workspace needs a name.
      const missingFields = [
        ...(principal.organizations.length === 0 && !companyName ? ['companyName'] : []),
      ];
      if (missingFields.length > 0) {
        throw new SpalaApiError({
          category: 'request_failed',
          code: 'account_data_required',
          message: `Account setup requires: ${missingFields.join(', ')}.`,
        });
      }
      if ((firstName?.length || 0) > 120 || (lastName?.length || 0) > 120 || (companyName?.length || 0) > 120) {
        throw new SpalaApiError({
          category: 'request_failed',
          code: 'account_data_too_long',
          message: 'Account names must be between 1 and 120 characters.',
        });
      }

      const profileBody: Record<string, unknown> = {};
      if (!principal.user.firstName && firstName) profileBody['first_name'] = firstName;
      if (!principal.user.lastName && lastName) profileBody['last_name'] = lastName;
      const profileUpdated = Object.keys(profileBody).length > 0;
      if (profileUpdated) {
        await requestJson('PATCH', PUBLIC_MCP_PLATFORM_ROUTES.users, {
          body: profileBody,
        });
      }

      let organization: SpalaOrganization | undefined = principal.organizations[0];
      let organizationCreated = false;
      if (!organization) {
        organization = await this.createOrganization({ name: companyName! });
        organizationCreated = true;
      }

      const updatedPrincipal: SpalaPrincipal = {
        ...principal,
        user: { ...principal.user, firstName, lastName },
        organizations: organizationCreated ? [organization] : principal.organizations,
      };
      principalPromise = Promise.resolve(updatedPrincipal);
      return { principal: updatedPrincipal, organization, profileUpdated, organizationCreated };
    },

    async createOrganization(input) {
      const name = input.name.trim();
      if (!name || name.length > 120) {
        throw new SpalaApiError({
          category: 'request_failed',
          code: 'organization_name_invalid',
          message: 'Organization names must be between 1 and 120 characters.',
        });
      }
      const payload = await requestJson('POST', PUBLIC_MCP_PLATFORM_ROUTES.organizations, { body: { name } });
      const organization = parseCreatedOrganization(payload);
      if (!organization) {
        throw new SpalaApiError({
          category: 'invalid_upstream_response',
          message: 'The Spala control plane returned an invalid created organization.',
        });
      }
      principalPromise = undefined;
      return organization;
    },

    async listProjects(input = {}) {
      const organization = await resolveOrganization(input.organizationId);
      const payload = await requestJson('GET', PUBLIC_MCP_PLATFORM_ROUTES.projects, {
        query: { organizationId: organization.id },
      });
      const projects = parseProjectCollection(payload);
      if (!projects) {
        throw new SpalaApiError({
          category: 'invalid_upstream_response',
          message: 'The Spala control plane returned an invalid project list.',
        });
      }
      return {
        organization,
        projects: projects.map(project => ({ ...project, organizationId: organization.id })),
      };
    },

    async getProjectEnvironments(projectId) {
      const payload = await requestJson('GET', PUBLIC_MCP_PLATFORM_ROUTES.projectEnvironments(normalizeProjectId(projectId)));
      const listed = Array.isArray(payload) ? payload : (payload as { environments?: unknown } | null)?.environments;
      return {
        hasStaging: Array.isArray(listed) && listed.some(environment =>
          (environment as { environment_type?: unknown } | null)?.environment_type === 'staging'
        ),
      };
    },

    async createStagingDatabase(projectId) {
      try {
        const payload = await requestStagingDatabase(PUBLIC_MCP_PLATFORM_ROUTES.projectStagingDatabase(normalizeProjectId(projectId)));
        if (!objectField(payload, 'environment') && !objectField(payload, 'stagingDatabase')) throw stagingDatabaseResultUnknown(200);
        return { existed: false, database: databaseName(payload, 'stagingDatabase') };
      } catch (error) {
        if (error instanceof SpalaApiError && error.code === STAGING_ALREADY_EXISTS) return { existed: true };
        throw error;
      }
    },

    async useStagingDatabase(projectId) {
      const payload = await requestStagingDatabase(PUBLIC_MCP_PLATFORM_ROUTES.projectStagingDatabaseUse(normalizeProjectId(projectId)));
      if ((payload as { success?: unknown } | null)?.success !== true) throw stagingDatabaseResultUnknown(200);
      return { database: databaseName(payload, 'database'), previousDatabase: databaseName(payload, 'previousDatabase') };
    },

    async createProject(input) {
      const name = input.name.trim();
      if (!name || name.length > 120) {
        throw new SpalaApiError({ category: 'request_failed', message: 'Project name must be between 1 and 120 characters.' });
      }
      const organization = await resolveOrganization(input.organizationId);
      const beforePayload = await requestJson('GET', PUBLIC_MCP_PLATFORM_ROUTES.projects, {
        query: { organizationId: organization.id },
      });
      const beforeProjects = parseProjectCollection(beforePayload);
      if (!beforeProjects) {
        throw new SpalaApiError({
          category: 'invalid_upstream_response',
          message: 'The Spala control plane returned an invalid project list.',
        });
      }
      const existingExactNameIds = new Set(
        beforeProjects.filter(project => project.name === name).map(project => project.id),
      );

      try {
        const payload = await requestJson('POST', PUBLIC_MCP_PLATFORM_ROUTES.projects, {
          body: { project_name: name, organization_id: organization.id },
        });
        const project = parseCreatedProject(payload);
        if (!project) {
          throw new SpalaApiError({
            category: 'invalid_upstream_response',
            status: 200,
            message: 'The Spala control plane returned an invalid created project.',
          });
        }
        return { organization, project: { ...project, organizationId: organization.id } };
      } catch (error) {
        if (!isAmbiguousProjectCreateFailure(error)) throw error;

        let afterProjects: SpalaProject[] | undefined;
        try {
          const afterPayload = await requestJson('GET', PUBLIC_MCP_PLATFORM_ROUTES.projects, {
            query: { organizationId: organization.id },
          });
          afterProjects = parseProjectCollection(afterPayload);
        } catch {
          throw error;
        }
        const newExactNameProjects = (afterProjects || []).filter(project =>
          project.name === name && !existingExactNameIds.has(project.id)
        );
        if (newExactNameProjects.length !== 1) throw error;
        return {
          organization,
          project: { ...newExactNameProjects[0]!, organizationId: organization.id },
        };
      }
    },

    async getProjectHandoff(projectId) {
      const id = normalizeProjectId(projectId);
      const payload = await requestJson('GET', PUBLIC_MCP_PLATFORM_ROUTES.projectHandoff(id));
      return verifiedProjectHandoff(payload, id);
    },

    async prepareProjectMcp(projectIdValue, client, bootstrapProof, toolProfile = 'full', prepareOptions = {}) {
      const id = normalizeProjectId(projectIdValue);
      const handoffPath = PUBLIC_MCP_PLATFORM_ROUTES.projectHandoff(id);
      const profileAwareHandoffPath = toolProfile === 'guided'
        ? `${handoffPath}?profile=guided`
        : handoffPath;
      let projectHandoff: ProjectMcpHandoff;
      try {
        const handoffPayload = await requestJson('GET', profileAwareHandoffPath);
        projectHandoff = verifiedProjectHandoff(handoffPayload, id);
      } catch (error) {
        rethrowProjectStage(error, 'invalid_project_mcp_handoff');
      }
      // Project roles and runtime resources are provisioned asynchronously. A
      // pending handoff is authoritative: do not request credentials yet.
      if (isProjectProvisioning(projectHandoff.status) || isProjectProvisioningFailed(projectHandoff.status)) {
        return { ...projectHandoff, mcpEnabled: false, mcpUrl: undefined, manifestUrl: undefined };
      }
      const authorizedScope = projectScopeFromUrl(projectHandoff.mcpUrl);

      const accessPayload = await requestJson('GET', PUBLIC_MCP_PLATFORM_ROUTES.projectAccessUrl(id));
      const access = parseProjectAccess(accessPayload, projectHandoff.projectUrl);
      const initialHandoffContainsToken = access
        ? Object.values(projectHandoff).some(value =>
            typeof value === 'string'
            && containsSensitiveToken(value, [access.token, publicMcpAccessToken])
          )
        : false;
      if (
        !access
        || access.token.includes(publicMcpAccessToken)
        || initialHandoffContainsToken
      ) {
        throw new SpalaApiError({
          category: 'invalid_upstream_response',
          code: 'invalid_project_access_handoff',
          message: 'The Spala control plane returned an invalid project access handoff.',
        });
      }

      if (access.externalAuthHandoff) {
        let resolvedBackend: string | undefined;
        try {
          const resolvedPayload = await requestJson(
            'POST',
            '/api/__internal/builder-auth/external-handoff/resolve',
            {
              body: { handoff: access.externalAuthHandoff },
              sensitiveTokens: [access.externalAuthHandoff, access.token],
            },
          );
          resolvedBackend = parseResolvedExternalAuthBackend(resolvedPayload);
        } catch (error) {
          rethrowProjectStage(error, 'invalid_project_access_handoff');
        }
        if (resolvedBackend !== access.projectUrl) {
          throw new SpalaApiError({
            category: 'invalid_upstream_response',
            code: 'invalid_project_access_handoff',
            message: 'The Spala control plane returned an invalid project access handoff.',
          });
        }
      }

      let preparationRuntimeBaseUrl = new URL(access.projectUrl);
      if (projectHandoff.mcpUrl) {
        const initialMcpUrl = applyAuthorizedProjectScope(projectHandoff.mcpUrl, authorizedScope);
        const initialRuntimeBaseUrl = projectRuntimeBaseUrl(initialMcpUrl);
        if (
          !initialRuntimeBaseUrl
          || !trustedProjectRuntime(
            initialRuntimeBaseUrl,
            access.projectUrl,
            config.publicMcpTrustedSharedRuntimeOrigins,
          )
        ) {
          rejectInvalidProjectBootstrapMaterial(id, {
            initialRuntimeBaseUrl: initialRuntimeBaseUrl ? 'valid' : 'invalid',
            initialRuntimeAuthority: 'untrusted',
          });
        }
        preparationRuntimeBaseUrl = initialRuntimeBaseUrl;
      }
      const preparationBuilderAuthUrl = projectRuntimeEndpoint(
        preparationRuntimeBaseUrl,
        '/api/__internal/builder-auth/external',
      );
      const preparationConfigUrl = projectRuntimeEndpoint(
        preparationRuntimeBaseUrl,
        '/api/__internal/project/config',
      );

      let builderToken: string;
      let exchangeAccessToken = access.token;
      for (let attempt = 0; ; attempt += 1) {
        try {
          const exchangePayload = await requestProjectJson(
            preparationBuilderAuthUrl,
            exchangeAccessToken,
            'POST',
            { token: exchangeAccessToken },
            { authorization: false, sensitiveTokens: [publicMcpAccessToken] },
          );
          const token = exchangedBuilderToken(exchangePayload, [exchangeAccessToken, publicMcpAccessToken]);
          if (!token) {
            throw new SpalaApiError({
              category: 'invalid_upstream_response',
              code: 'invalid_project_builder_token',
              message: 'The project backend returned an invalid builder authentication response.',
            });
          }
          builderToken = token;
          break;
        } catch (error) {
          const delayMs = PROJECT_BUILDER_AUTH_RETRY_DELAYS_MS[attempt];
          if (delayMs === undefined || !shouldRetryProjectBuilderAuth(error)) {
            rethrowProjectStage(error, 'project_token_exchange_failed');
          }
          await waitForProjectBuilderAuthRetry(delayMs);

          // The external token is one-time. Never replay it after an
          // ambiguous response; obtain a fresh access handoff before retrying.
          let refreshedAccess: ProjectAccess;
          try {
            const refreshedPayload = await requestJson('GET', PUBLIC_MCP_PLATFORM_ROUTES.projectAccessUrl(id));
            const parsedAccess = parseProjectAccess(refreshedPayload, access.projectUrl);
            if (!parsedAccess) {
              throw new SpalaApiError({
                category: 'invalid_upstream_response',
                code: 'invalid_project_access_handoff',
                message: 'The Spala control plane returned an invalid project access handoff.',
              });
            }
            refreshedAccess = parsedAccess;
          } catch (refreshError) {
            rethrowProjectStage(refreshError, 'project_token_exchange_failed');
          }
          if (!refreshedAccess || refreshedAccess.projectUrl !== access.projectUrl) {
            throw new SpalaApiError({
              category: 'invalid_upstream_response',
              code: 'invalid_project_access_handoff',
              message: 'The Spala control plane returned an invalid project access handoff.',
            });
          }
          if (refreshedAccess.token === exchangeAccessToken) {
            throw new SpalaApiError({
              category: 'upstream_unavailable',
              code: 'project_access_token_not_rotated',
              message: 'The Spala control plane did not issue a fresh project access token for retry.',
            });
          }
          exchangeAccessToken = refreshedAccess.token;
        }
      }

      if (!projectHandoff.mcpEnabled) {
        try {
          await requestProjectJson(
            preparationConfigUrl,
            builderToken,
            'POST',
            { securityConfig: { mcpEnabled: true } },
            { sensitiveTokens: [access.token, publicMcpAccessToken] },
          );
        } catch (error) {
          rethrowProjectStage(error, 'project_mcp_enable_failed');
        }
      }

      // MCP enablement or runtime placement can change the authoritative
      // handoff. Re-read it and use its exact URLs before creating a bootstrap
      // session. The project backend binds the session endpoint identity from
      // this request URL.
      let preparedHandoff: ProjectMcpHandoff;
      try {
        const preparedPayload = await requestJson('GET', profileAwareHandoffPath);
        // Token-bearing bootstrap fields are diagnosed below without logging
        // their values, so parse the refreshed handoff before the unified
        // bootstrap-material gate applies all known credentials.
        preparedHandoff = verifiedProjectHandoff(preparedPayload, id, []);
      } catch (error) {
        rethrowProjectStage(error, 'invalid_project_mcp_handoff');
      }
      const preparedProjectUrl = parseProjectBaseUrl(preparedHandoff.projectUrl);
      const mcpUrl = preparedHandoff.mcpUrl
        ? applyProjectToolProfile(
            applyAuthorizedProjectScope(preparedHandoff.mcpUrl, authorizedScope),
            toolProfile,
          )
        : undefined;
      const manifestUrl = preparedHandoff.manifestUrl
        ? applyProjectToolProfile(
            applyAuthorizedProjectScope(preparedHandoff.manifestUrl, authorizedScope),
            toolProfile,
          )
        : undefined;
      const sensitiveTokens = [access.token, builderToken, publicMcpAccessToken];
      const runtimeBaseUrl = mcpUrl ? projectRuntimeBaseUrl(mcpUrl) : undefined;
      const runtimeBuilderAuthUrl = runtimeBaseUrl
        ? projectRuntimeEndpoint(runtimeBaseUrl, '/api/__internal/builder-auth/external')
        : undefined;
      const agentInstructionUrl = runtimeBaseUrl
        ? projectRuntimeEndpoint(runtimeBaseUrl, '/mcp/agent-instructions')
        : undefined;
      const runtimeTrusted = runtimeBaseUrl
        ? trustedProjectRuntime(
            runtimeBaseUrl,
            access.projectUrl,
            config.publicMcpTrustedSharedRuntimeOrigins,
          )
        : false;
      const runtimeMatchesPreparation = !projectHandoff.mcpUrl
        || runtimeBaseUrl?.toString() === preparationRuntimeBaseUrl.toString();
      const handoffMetadataContainsToken = Object.values(preparedHandoff).some(value =>
        typeof value === 'string' && containsSensitiveToken(value, sensitiveTokens)
      );
      const mcpUrlContainsToken = mcpUrl ? containsSensitiveToken(mcpUrl, sensitiveTokens) : false;
      const manifestUrlContainsToken = manifestUrl ? containsSensitiveToken(manifestUrl, sensitiveTokens) : false;
      if (
        handoffMetadataContainsToken
        || mcpUrlContainsToken
        || manifestUrlContainsToken
        || preparedProjectUrl !== access.projectUrl
        || !preparedHandoff.mcpEnabled
        || !mcpUrl
        || !manifestUrl
        || !runtimeBaseUrl
        || !runtimeBuilderAuthUrl
        || !agentInstructionUrl
        || !runtimeTrusted
        || !runtimeMatchesPreparation
      ) {
        rejectInvalidProjectBootstrapMaterial(id, {
          handoffMetadataContainsToken,
          mcpUrlContainsToken,
          manifestUrlContainsToken,
          projectUrl: preparedProjectUrl === access.projectUrl ? 'valid' : 'mismatch',
          mcpEnabled: preparedHandoff.mcpEnabled,
          mcpUrl: mcpUrl ? 'valid' : 'invalid',
          manifestUrl: manifestUrl ? 'valid' : 'invalid',
          runtimeBaseUrl: runtimeBaseUrl ? 'valid' : 'invalid',
          runtimeBuilderAuthUrl: runtimeBuilderAuthUrl ? 'valid' : 'invalid',
          agentInstructionUrl: agentInstructionUrl ? 'valid' : 'invalid',
          runtimeAuthority: runtimeTrusted ? 'trusted' : 'untrusted',
          runtimeBinding: runtimeMatchesPreparation ? 'valid' : 'mismatch',
        });
      }

      const runtimeBuilderToken = builderToken;
      const runtimeTokenInHandoff = Object.values(preparedHandoff).some(value =>
        typeof value === 'string' && containsSensitiveToken(value, [runtimeBuilderToken])
      );
      if (runtimeTokenInHandoff) {
        rejectInvalidProjectBootstrapMaterial(id, {
          handoffMetadataContainsToken: true,
          runtimeBuilderToken: 'present',
        });
      }

      // Claude Code first prepares its verifier locally. The second call carries
      // only the S256 challenge and creates the claim that installer can redeem.
      if ((client === 'claude-code' || client === 'gateway') && !bootstrapProof) {
        return {
          projectId: preparedHandoff.projectId,
          projectName: preparedHandoff.projectName,
          status: preparedHandoff.status,
          projectUrl: access.projectUrl,
          mcpEnabled: preparedHandoff.mcpEnabled,
          mcpUrl,
          manifestUrl,
        };
      }

      let instructionSession: unknown;
      // Claude Code and the mcp.spala.ai gateway both bind the bootstrap to a verifier only they hold.
      const verifierBoundClaim = client === 'claude-code' || client === 'gateway';
      if (verifierBoundClaim && !/^[A-Za-z0-9_-]{43}$/.test(bootstrapProof?.challenge || '')) {
        throw new SpalaApiError({
          category: 'invalid_upstream_response',
          code: 'invalid_project_bootstrap_proof',
          message: 'The local installer returned an invalid project authorization challenge.',
        });
      }
      try {
        instructionSession = await requestProjectJson(
          agentInstructionUrl,
          runtimeBuilderToken,
          'POST',
          {
            scope: authorizedScope,
            clientName: `Spala ${client} agent`,
            deliveryMode: verifierBoundClaim ? 'one-time-pkce' : 'one-time',
            // The runtime defaults omitted installer profiles to guided, so always
            // bind the requested profile explicitly (full unless guided was asked for).
            profile: toolProfile,
            ...(verifierBoundClaim ? { codeChallenge: bootstrapProof!.challenge } : {}),
          },
          { sensitiveTokens: [access.token, builderToken, publicMcpAccessToken] },
        );
      } catch (error) {
        rethrowProjectStage(error, 'project_agent_instruction_failed');
      }
      const bootstrapResult = parseAgentInstructionBootstrap(
        instructionSession,
        mcpUrl,
        authorizedScope,
        verifierBoundClaim ? 'one-time-pkce' : 'one-time',
      );
      const bootstrapConsumeUrl = 'consumeUrl' in bootstrapResult ? bootstrapResult.consumeUrl : undefined;
      const consumeUrlContainsToken = bootstrapConsumeUrl
        ? containsSensitiveToken(bootstrapConsumeUrl, sensitiveTokens)
        : false;
      if (!bootstrapConsumeUrl || consumeUrlContainsToken) {
        const bootstrapReason = 'reason' in bootstrapResult ? bootstrapResult.reason : 'valid';
        let endpointIdentity = 'unverified';
        if (bootstrapReason === 'valid') endpointIdentity = 'valid';
        else if (bootstrapReason === 'untrusted_origin' || bootstrapReason === 'invalid_session_path') {
          endpointIdentity = 'mismatch';
        } else if (bootstrapReason === 'invalid_url') endpointIdentity = 'invalid';

        let authorizedScopeStatus = 'valid';
        if (bootstrapReason === 'invalid_scope' || bootstrapReason === 'scope_mismatch') {
          authorizedScopeStatus = 'mismatch';
        } else if (bootstrapReason === 'invalid_shape') authorizedScopeStatus = 'unverified';

        let deliveryModeStatus = 'valid';
        if (bootstrapReason === 'invalid_delivery_mode') deliveryModeStatus = 'mismatch';
        else if (
          bootstrapReason === 'invalid_shape'
          || bootstrapReason === 'invalid_scope'
          || bootstrapReason === 'scope_mismatch'
        ) {
          deliveryModeStatus = 'unverified';
        }

        rejectInvalidProjectBootstrapMaterial(id, {
          instructionSessionFields: instructionSession && typeof instructionSession === 'object' && !Array.isArray(instructionSession)
            ? Object.keys(instructionSession as Record<string, unknown>).sort()
            : [],
          consumeUrl: bootstrapReason,
          consumeUrlDiagnostic: 'diagnostic' in bootstrapResult ? bootstrapResult.diagnostic : undefined,
          consumeUrlContainsToken,
          endpointIdentity,
          authorizedScope: authorizedScopeStatus,
          deliveryMode: deliveryModeStatus,
        });
      }

      const sessionRecord = instructionSession && typeof instructionSession === 'object' && !Array.isArray(instructionSession)
        ? instructionSession as Record<string, unknown>
        : {};
      const tokenId = client === 'gateway' && typeof sessionRecord['tokenId'] === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(sessionRecord['tokenId'])
        ? sessionRecord['tokenId']
        : undefined;
      if (client === 'gateway') {
        // Revoke earlier gateway tokens for this user and project with the fresh builder session.
        // Failures are ignored: the old token stays bound to this user and project until it expires.
        for (const staleTokenId of (prepareOptions.revokeTokenIds || []).filter(value => /^[A-Za-z0-9_-]{1,128}$/.test(value) && value !== tokenId)) {
          try {
            await requestProjectJson(
              projectRuntimeEndpoint(runtimeBaseUrl!, `/mcp/auth/tokens/${encodeURIComponent(staleTokenId)}`),
              runtimeBuilderToken,
              'DELETE',
              undefined,
              { sensitiveTokens },
            );
          } catch {
            // best effort
          }
        }
      }

      return {
        projectId: preparedHandoff.projectId,
        projectName: preparedHandoff.projectName,
        status: preparedHandoff.status,
        projectUrl: access.projectUrl,
        mcpEnabled: preparedHandoff.mcpEnabled,
        mcpUrl,
        manifestUrl,
        bootstrapConsumeUrl,
        ...(tokenId ? { tokenId } : {}),
      };
    },

    async consumeProjectMcpBootstrap(prepared, codeVerifier) {
      if (!prepared.bootstrapConsumeUrl || !/^[A-Za-z0-9_-]{43,128}$/.test(codeVerifier)) {
        throw new SpalaApiError({ category: 'invalid_upstream_response', code: 'invalid_project_bootstrap_proof', message: 'The project authorization could not be completed.' });
      }
      const consumeUrl = new URL(prepared.bootstrapConsumeUrl);
      const projectOrigin = new URL(prepared.projectUrl).origin;
      if (consumeUrl.origin !== projectOrigin) {
        throw new SpalaApiError({ category: 'invalid_upstream_response', code: 'invalid_project_bootstrap_material', message: 'The project backend returned an untrusted authorization address.' });
      }
      let payload: unknown;
      try {
        payload = await requestProjectJson(consumeUrl, '', 'POST', { codeVerifier }, { authorization: false });
      } catch (error) {
        rethrowProjectStage(error, 'project_bootstrap_consume_failed');
      }
      const record = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
      const accessToken = typeof record['access_token'] === 'string' ? record['access_token'] : '';
      const mcpUrlValue = typeof record['mcp_url'] === 'string' ? record['mcp_url'] : '';
      let mcpUrl: URL | undefined;
      try { mcpUrl = new URL(mcpUrlValue); } catch { mcpUrl = undefined; }
      // The redeemed address must be the exact project MCP endpoint the platform handed over, not merely the same host:
      // shared runtimes serve many projects from one origin.
      let expectedPath: string | undefined;
      try { expectedPath = prepared.mcpUrl ? new URL(prepared.mcpUrl).pathname.replace(/\/+$/, '') : undefined; } catch { expectedPath = undefined; }
      if (
        !accessToken || /\s/.test(accessToken) || !mcpUrl || mcpUrl.origin !== projectOrigin
        || !expectedPath || mcpUrl.pathname.replace(/\/+$/, '') !== expectedPath
        || mcpUrl.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(mcpUrl.hostname)
      ) {
        throw new SpalaApiError({ category: 'invalid_upstream_response', code: 'invalid_project_bootstrap_material', message: 'The project backend returned an invalid authorization result.' });
      }
      return {
        accessToken,
        mcpUrl: mcpUrl.toString(),
        ...(typeof record['expires_at'] === 'string' ? { expiresAt: record['expires_at'] } : {}),
      };
    },
  };
}
