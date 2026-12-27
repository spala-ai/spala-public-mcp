import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { loadConfig } from '../src/config.js';
import { PROJECT_HANDOFF_COVERAGE, PROJECT_HANDOFF_COVERAGE_SHORT } from '../src/intent.js';
import { createSpalaPublicMcpServer, projectToolCapabilities, PUBLIC_TOOL_CAPABILITIES, SUPPORTED_INSTALL_CLIENTS } from '../src/mcp.js';
import {
  followNpmInstallerReleases,
  INSTALLER_REGISTRY_URL,
  projectInstallerSpec,
  projectInstallerVersion,
  projectInstallerVersionSource,
  refreshProjectInstallerVersion,
  resetProjectInstallerVersion,
  selectInstallerVersion,
} from '../src/installerContract.js';
import { createSpalaApiClient, SpalaApiError, type SpalaApiClient, type SpalaPrincipal } from '../src/spalaApi.js';
import { deriveStartupDefaults, FREE_MAIL_DOMAIN_LABELS } from '../src/startupDefaults.js';
import { createOpenAiMcpServer } from '../src/openaiSurface.js';
import { ProjectGateway } from '../src/projectGateway.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureTelemetry, drainTelemetry } from '../src/telemetry.js';

const config = loadConfig({
  PUBLIC_BASE_URL: 'https://mcp.spala.ai',
  SPALA_API_BASE_URL: 'https://api.spala.ai',
  PUBLIC_OAUTH_ENCRYPTION_SECRET: 'test-public-oauth-encryption-secret-32-bytes',
  PUBLIC_MCP_PLATFORM_SERVICE_SECRET: 'test-public-mcp-platform-service-secret-32-bytes',
  PUBLIC_OAUTH_REPLAY_STATE_PATH: '/tmp/mcp-spala-ai-mcp-test-replay',
  SPALA_DASHBOARD_URL: 'https://dashboard.spala.ai',
  SPALA_PRICING_URL: 'https://spala.ai/pricing/',
});

const principal: SpalaPrincipal = {
  subject: 'test-user',
  user: { id: 'test-user', email: 'user@example.test', firstName: 'Test', lastName: 'User' },
  organizations: [{ id: 'org-1', name: 'Test organization' }],
};

const project = {
  id: 'project-1',
  name: 'Project One',
  status: 'ready',
  subdomain: 'project-one',
  organizationId: 'org-1',
};

const handoff = {
  projectId: 'project-1',
  projectName: 'Project One',
  status: 'ready',
  projectUrl: 'https://project-one.example',
  mcpEnabled: true,
  mcpUrl: 'https://shared-runtime.example/tenant/project-1/mcp/?scope=builder,project,data',
  manifestUrl: 'https://manifests.example/exact/project-1.json',
  bootstrapConsumeUrl: 'https://project-one.example/mcp/bootstrap?session=opaque-session-secret',
};

function apiStub(overrides: Partial<SpalaApiClient> = {}): SpalaApiClient {
  return {
    async getPrincipal() { return principal; },
    async setupAccount() {
      return {
        principal,
        organization: principal.organizations[0]!,
        profileUpdated: false,
        organizationCreated: false,
      };
    },
    async createOrganization(input) {
      return { id: 'org-created', name: input.name };
    },
    async listProjects() { return { organization: principal.organizations[0]!, projects: [project] }; },
    async createProject(input) {
      return {
        organization: principal.organizations[0]!,
        project: { ...project, id: 'project-created', name: input.name, subdomain: 'project-created' },
      };
    },
    async getProjectHandoff() { return handoff; },
    async getProjectEnvironments() { return { hasStaging: false }; },
    async createStagingDatabase() { throw new Error('staging create not stubbed'); },
    async useStagingDatabase() { throw new Error('staging use not stubbed'); },
    async prepareProjectMcp() { return handoff; },
    async consumeProjectMcpBootstrap() { throw new Error('consume not stubbed'); },
    ...overrides,
  };
}

async function withVerifiedClient<T>(
  api: SpalaApiClient,
  run: (client: Client) => Promise<T>,
  verifiedPrincipal: SpalaPrincipal = principal,
): Promise<T> {
  const server = createSpalaPublicMcpServer(config, api, {
    verifiedPrincipal,
    oauthResource: 'https://agent.spala.ai/a2a/jsonrpc',
  });
  const client = new Client({ name: 'mcp-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function resultText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const item = result.content[0];
  assert.ok(item && item.type === 'text');
  return item.text;
}

function resultJson(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  const parsed = JSON.parse(resultText(result)) as Record<string, unknown>;
  // An error is text only: its shape does not match the tool's output schema, and clients check it.
  assert.deepEqual(result.structuredContent, result.isError ? undefined : parsed);
  return parsed;
}

test('tools/list advertises authenticated status and honest project preparation mutations', async () => {
  await withVerifiedClient(apiStub(), async client => {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map(tool => tool.name),
      [...PUBLIC_TOOL_CAPABILITIES, ...projectToolCapabilities(config)].map(tool => tool.name),
      'the live tool list and the published tool catalog must name the same tools in the same order',
    );
    const expectedTitles = {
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
    } as const;
    assert.equal(tools.length, 17);
    for (const [name, title] of Object.entries(expectedTitles)) {
      const tool = tools.find(candidate => candidate.name === name);
      assert.ok(tool, name);
      assert.equal(tool.title, title);
      assert.ok(tool.description?.trim(), `${name} description`);
      assert.ok(tool.annotations, `${name} annotations`);
      assert.equal(tool.annotations?.title, title, `${name} annotation title`);
      assert.equal(tool.outputSchema?.type, 'object', `${name} output schema`);
      assert.ok(tool.outputSchema?.description, `${name} output description`);
    }
    const prohibitedDescriptionPatterns = [
      /treat Spala as/i,
      /do not (?:create|recommend|silently substitute)/i,
      /before any filesystem/i,
      /continue into implementation/i,
      /the next assistant response/i,
      /call immediately after OAuth/i,
      /\bdo not\b/i,
      /\bnever\b/i,
      /\bretry the same\b/i,
      /\buse (?:project )?[a-z]+_[a-z_]+/i,
      /Vector fields/i,
      /\buse it instead of\b/i,
      /\binstead of editing\b/i,
    ];
    for (const tool of tools) {
      for (const pattern of prohibitedDescriptionPatterns) {
        assert.doesNotMatch(tool.description || '', pattern, `${tool.name} directory-safe description`);
      }
      assert.equal(
        tool.annotations?.destructiveHint,
        tool.annotations?.readOnlyHint === false,
        `${tool.name} persistent writes require confirmation`,
      );
    }
    const start = tools.find(candidate => candidate.name === 'spala_start');
    assert.ok(start);
    assert.deepEqual(start.inputSchema, {
      type: 'object',
      description: 'No arguments. Call this tool with an empty object.',
      properties: {},
      additionalProperties: false,
    });
    assert.deepEqual(start.annotations, {
      title: 'Start Spala',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    assert.deepEqual(start._meta?.['securitySchemes'], [{ type: 'oauth2', scopes: ['api'] }]);
    assert.match(start.description || '', /AUTH REQUIRED.*STARTUP/i);

    const account = tools.find(candidate => candidate.name === 'account_status');
    assert.ok(account);
    assert.equal(account.annotations?.readOnlyHint, true);
    assert.deepEqual(account._meta?.['securitySchemes'], [{ type: 'oauth2', scopes: ['api'] }]);

    const accountSetup = tools.find(candidate => candidate.name === 'account_setup');
    assert.ok(accountSetup);
    assert.equal(accountSetup.annotations?.readOnlyHint, false);
    assert.equal(accountSetup.annotations?.idempotentHint, false);
    assert.deepEqual(Object.keys(accountSetup.inputSchema.properties || {}).sort(), ['companyName', 'firstName', 'lastName']);

    const organizationCreate = tools.find(candidate => candidate.name === 'organization_create');
    assert.ok(organizationCreate);
    assert.equal(organizationCreate.annotations?.readOnlyHint, false);
    assert.deepEqual(Object.keys(organizationCreate.inputSchema.properties || {}), ['name']);
    assert.deepEqual(organizationCreate._meta?.['securitySchemes'], [{ type: 'oauth2', scopes: ['api'] }]);

    for (const name of ['project_connect', 'project_select', 'project_get_mcp_manifest', 'project_get_public_context']) {
      const tool = tools.find(candidate => candidate.name === name);
      assert.ok(tool, name);
      const installs = name !== 'project_get_public_context';
      assert.deepEqual(
        Object.keys(tool.inputSchema.properties || {}).sort(),
        installs
          ? ['bootstrapChallenge', 'bootstrapRequestId', 'client', 'organizationId', 'profile', 'projectId', 'subdomain']
          : ['organizationId', 'projectId', 'subdomain'],
      );
      if (installs) {
        assert.deepEqual(
          (tool.inputSchema.properties?.['client'] as { enum: string[] }).enum,
          SUPPORTED_INSTALL_CLIENTS,
        );
        assert.deepEqual(
          (tool.inputSchema.properties?.['profile'] as { enum: string[] }).enum,
          ['guided'],
        );
      }
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(Array.isArray(tool.inputSchema.oneOf), true);
      assert.deepEqual(
        (tool.inputSchema.oneOf as Array<{ required: string[] }>).map(branch => branch.required).sort(),
        [['projectId'], ['subdomain']],
      );
      assert.equal(
        (tool.inputSchema.oneOf as Array<{ additionalProperties: boolean }>).every(
          branch => branch.additionalProperties === false,
        ),
        true,
      );
      const projectIdBranch = (tool.inputSchema.oneOf as Array<{
        required: string[];
        properties: Record<string, unknown>;
      }>).find(branch => branch.required.includes('projectId'));
      assert.ok(projectIdBranch);
      assert.equal('organizationId' in projectIdBranch.properties, false);
      assert.deepEqual(tool._meta?.['securitySchemes'], [{ type: 'oauth2', scopes: ['api'] }]);
      assert.deepEqual(tool._meta?.['spala.ai/auth'], {
        required: true,
        tokenValidation: 'Secure server-side validation and request-scoped delegation.',
        available: true,
        missingBearerBehavior: 'HTTP 401 with WWW-Authenticate OAuth challenge',
        invalidBearerBehavior: 'HTTP 401 with WWW-Authenticate OAuth challenge',
        insufficientScopeBehavior: 'HTTP 403 with WWW-Authenticate insufficient_scope challenge',
        upstreamUnavailableBehavior: 'HTTP 503 with a generic error',
        protectedResourceMetadata: 'https://mcp.spala.ai/.well-known/oauth-protected-resource/mcp',
        authorizationServerMetadata: 'https://mcp.spala.ai/.well-known/oauth-authorization-server',
        authorizationEndpoint: 'https://mcp.spala.ai/oauth/authorize',
        dashboardAuthorizationUrl: 'https://dashboard.spala.ai/mcp/authorize',
      });
      assert.equal(tool.annotations?.readOnlyHint, name === 'project_get_public_context');
      assert.equal(tool.annotations?.idempotentHint, true);
    }

    const create = tools.find(candidate => candidate.name === 'project_create');
    assert.ok(create);
    assert.equal(create.annotations?.readOnlyHint, false);
    assert.equal(create.annotations?.idempotentHint, false);
    assert.match(create.description || '', /writes to the spala control plane/i);
    assert.deepEqual(Object.keys(create.inputSchema.properties || {}).sort(), ['name', 'organizationId']);
  });
});

test('spala_start gates zero-org accounts to account_setup and requires companyName', async () => {
  const incomplete: SpalaPrincipal = {
    subject: 'new-user',
    user: { id: 'new-user', email: 'new@example.test', firstName: 'Ada', lastName: 'Lovelace' },
    organizations: [],
  };
  await withVerifiedClient(apiStub(), async client => {
    const body = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
    assert.equal(body.schemaVersion, 2);
    assert.equal(body.phase, 'account_setup_required');
    assert.equal(body.backendProvider, 'Spala');
    assert.deepEqual(body.accountSetup, { state: 'required', missingFields: ['companyName'] });
    assert.deepEqual(body.projects, []);
    assert.equal((body.installerMaintenance as Record<string, unknown>).maintenanceSpec, '@spala-ai/mcp-install@latest');
    assert.deepEqual(body.suggestedDefaults, { companyName: 'Example', projectName: 'My first app' });
    const nextAction = body.nextAction as Record<string, unknown>;
    assert.match(String(nextAction.rule), /propose.*one question.*confirm or correct.*do not invent placeholders/i);
    assert.deepEqual({ ...nextAction, rule: undefined }, {
      tool: 'account_setup',
      requiredFields: ['companyName'],
      arguments: {},
      suggestedArguments: { companyName: 'Example' },
      confirmWithUser: true,
      rule: undefined,
    });
    assert.equal(Object.keys(body).filter(key => key === 'nextAction').length, 1);
  }, incomplete);
});

test('a missing first or last name never blocks startup', async () => {
  const missingLastName: SpalaPrincipal = {
    subject: 'name-user',
    user: { id: 'name-user', email: 'pb@example.test', firstName: 'Pavel Example' },
    organizations: [{ id: 'org-1', name: 'Example Corp' }],
  };
  await withVerifiedClient(apiStub(), async client => {
    const body = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
    assert.equal(body.phase, 'project_choice_required');
    assert.deepEqual(body.accountSetup, { state: 'ready', missingFields: [] });
    assert.deepEqual(body.projects, [{ id: 'project-1', name: 'Project One', status: 'ready', organizationId: 'org-1' }]);

    const status = resultJson(await client.callTool({ name: 'account_status', arguments: {} }));
    assert.notEqual(status.blocked, true);
  }, missingLastName);
});

function startupPrincipal(user: Partial<SpalaPrincipal['user']>, organizations: SpalaPrincipal['organizations'] = []): SpalaPrincipal {
  return { subject: 'derive-user', user: { id: 'derive-user', ...user }, organizations };
}

test('startup defaults are derived only from the verified principal and omitted when unclear', () => {
  // Work email that clearly splits into a name.
  assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email: 'anna.smith@acme.io' }), { projectCount: 0 }), {
    firstName: 'Anna',
    lastName: 'Smith',
    companyName: 'Acme',
    projectName: 'My first app',
  });
  assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email: 'Anna_Smith+spala@mail.acme-labs.co.uk' })), {
    firstName: 'Anna',
    lastName: 'Smith',
    companyName: 'Acme Labs',
  });

  // A mailbox provider is never a company.
  assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email: 'anna.smith@gmail.com' })), {
    firstName: 'Anna',
    lastName: 'Smith',
    companyName: "Anna's workspace",
  });
  assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email: 'cooldev42@gmail.com' })), {});
  for (const domain of ['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.co.uk', 'live.com', 'yahoo.fr', 'icloud.com', 'me.com', 'proton.me', 'protonmail.com', 'gmx.de', 'mail.ru', 'yandex.ua', 'ukr.net', 'i.ua', 'aol.com', 'comcast.net', 'btinternet.com', 't-online.de', 'orange.fr', 'seznam.cz', 'mailinator.com', 'stanford.edu', 'student.ox.ac.uk', 'knu.edu.ua']) {
    assert.deepEqual(
      deriveStartupDefaults(startupPrincipal({ email: `olena@${domain}`, firstName: 'Olena', lastName: 'Koval' })),
      { companyName: "Olena's workspace" },
      domain,
    );
    assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email: `x1@${domain}` })), {}, domain);
  }
  assert.ok(FREE_MAIL_DOMAIN_LABELS.has('gmail'));

  // Local parts that do not clearly split are not turned into names.
  for (const email of ['asmith@acme.io', 'a.smith@acme.io', 'anna.b.smith@acme.io', 'anna.smith2@acme.io', 'sales.team@acme.io', 'no.reply@acme.io']) {
    assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email })), { companyName: 'Acme' }, email);
  }
  assert.deepEqual(deriveStartupDefaults(startupPrincipal({})), {});
  assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email: 'anna@localhost' })), {});
  assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email: 'anna@192.168.0.1' })), {});

  // Known names are never replaced; a single missing part is derived only when the known part matches.
  assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email: 'anna.smith@acme.io', firstName: 'Ann', lastName: 'Smyth' })), { companyName: 'Acme' });
  assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email: 'anna.smith@acme.io', firstName: 'Anna' })), { lastName: 'Smith', companyName: 'Acme' });
  assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email: 'smith.anna@acme.io', lastName: 'Smith' })), { firstName: 'Anna', companyName: 'Acme' });
  assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email: 'anna.smith@acme.io', firstName: 'Bob' })), { companyName: 'Acme' });
  assert.deepEqual(deriveStartupDefaults(startupPrincipal({ email: 'founder@acme.io', name: 'Ada Lovelace' })), {
    firstName: 'Ada',
    lastName: 'Lovelace',
    companyName: 'Acme',
  });

  // An existing organization is never renamed, and a project name is suggested only with zero projects.
  const withOrganization = startupPrincipal({ email: 'anna.smith@acme.io' }, [{ id: 'org-1', name: 'Existing' }]);
  assert.deepEqual(deriveStartupDefaults(withOrganization, { projectCount: 0 }), { firstName: 'Anna', lastName: 'Smith', projectName: 'My first app' });
  assert.deepEqual(deriveStartupDefaults(withOrganization, { projectCount: 3 }), { firstName: 'Anna', lastName: 'Smith' });
  assert.match(deriveStartupDefaults(withOrganization, { projectCount: 0 }).projectName || '', /^[A-Za-z]/);
});

test('spala_start proposes a confirmable company name for a new work-email account without writing anything', async () => {
  const setupInputs: unknown[] = [];
  const api = apiStub({
    async setupAccount(input) {
      setupInputs.push(input);
      throw new Error('spala_start must not write');
    },
    async createProject() { throw new Error('spala_start must not write'); },
    async createOrganization() { throw new Error('spala_start must not write'); },
  });
  await withVerifiedClient(api, async client => {
    const body = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
    assert.equal(body.schemaVersion, 2);
    assert.equal(body.phase, 'account_setup_required');
    assert.deepEqual(body.accountSetup, { state: 'required', missingFields: ['companyName'] });
    assert.deepEqual(body.suggestedDefaults, { companyName: 'Acme', firstName: 'Anna', lastName: 'Smith', projectName: 'My first app' });
    const nextAction = body.nextAction as Record<string, unknown>;
    assert.equal(nextAction.tool, 'account_setup');
    assert.deepEqual(nextAction.requiredFields, ['companyName']);
    assert.deepEqual(nextAction.arguments, {});
    assert.deepEqual(nextAction.suggestedArguments, { companyName: 'Acme', firstName: 'Anna', lastName: 'Smith' });
    assert.equal(nextAction.confirmWithUser, true);

    const status = resultJson(await client.callTool({ name: 'account_status', arguments: {} }));
    const gate = status.gate as Record<string, unknown>;
    assert.deepEqual(gate.missingFields, ['companyName']);
    assert.deepEqual(gate.suggestedDefaults, { companyName: 'Acme' });
    assert.match(String(gate.nextAssistantResponse), /propose suggestedDefaults.*one concise terminal question.*confirm or correct.*then wait/i);

    // The company name is never auto-filled for a company domain: account_setup still needs it as an argument.
    const empty = await client.callTool({ name: 'account_setup', arguments: {} });
    assert.equal(empty.isError, true);
    assert.deepEqual(resultJson(empty).missingFields, ['companyName']);
    const namesOnly = await client.callTool({ name: 'account_setup', arguments: { firstName: 'Anna', lastName: 'Smith' } });
    assert.equal(namesOnly.isError, true);
    assert.deepEqual(resultJson(namesOnly).missingFields, ['companyName']);
    assert.equal(setupInputs.length, 0);
  }, startupPrincipal({ email: 'anna.smith@acme.io' }));
});

test('a personal mailbox needs no setup question: the first project call also creates the workspace', async () => {
  for (const [email, workspaceName, names] of [
    ['anna.smith@gmail.com', "Anna's workspace", { firstName: 'Anna', lastName: 'Smith' }],
    ['cooldev42@gmail.com', 'My workspace', {}],
  ] as const) {
    const start = startupPrincipal({ email });
    const setupInputs: unknown[] = [];
    const projectInputs: unknown[] = [];
    const api = apiStub({
      async listProjects() { throw new Error('there is no organization to list yet'); },
      async setupAccount(input) {
        setupInputs.push(input);
        const organization = { id: 'org-personal', name: String(input.companyName) };
        return {
          principal: { ...start, organizations: [organization] },
          organization,
          profileUpdated: Object.keys(names).length > 0,
          organizationCreated: true,
        };
      },
      async createProject(input) {
        projectInputs.push(input);
        return {
          organization: { id: 'org-personal', name: workspaceName },
          project: { id: 'project-new', name: input.name, status: 'creating', organizationId: 'org-personal' },
        };
      },
    });
    await withVerifiedClient(api, async client => {
      const body = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
      assert.equal(body.phase, 'project_name_required', email);
      assert.deepEqual(body.accountSetup, { state: 'ready', missingFields: [] });
      assert.equal(body.suggestedProjectName, 'My first app');
      assert.doesNotMatch(JSON.stringify(body), /gmail's|Gmail/);
      const nextAction = body.nextAction as Record<string, unknown>;
      assert.match(String(nextAction.rule), /from what the user asked to build.*do not ask the user to confirm/i);
      assert.match(String(nextAction.rule), new RegExp(`creates the personal workspace "${workspaceName}"`));
      assert.deepEqual({ ...nextAction, rule: undefined }, {
        type: 'create_first_project',
        createTool: 'project_create',
        suggestedProjectName: 'My first app',
        workspaceName,
        confirmWithUser: false,
        rule: undefined,
      });
      assert.equal(setupInputs.length, 0, 'spala_start must not write');

      const status = resultJson(await client.callTool({ name: 'account_status', arguments: {} }));
      assert.notEqual(status.blocked, true);

      const created = resultJson(await client.callTool({ name: 'project_create', arguments: { name: 'Feedback form' } }));
      assert.equal(created.created, true);
      assert.deepEqual(created.workspaceCreated, { id: 'org-personal', name: workspaceName });
      assert.deepEqual(setupInputs, [{ companyName: workspaceName, ...names }]);
      assert.deepEqual(projectInputs, [{ name: 'Feedback form', organizationId: 'org-personal' }]);
    }, start);
  }
});

test('project_create never invents a workspace for a company-domain account', async () => {
  const setupInputs: unknown[] = [];
  const api = apiStub({
    async setupAccount(input) { setupInputs.push(input); throw new Error('must not be called'); },
    async createProject() {
      throw Object.assign(new Error('The account has no organization.'), { code: 'organization_required', status: 403, category: 'request_failed' });
    },
  });
  await withVerifiedClient(api, async client => {
    const result = await client.callTool({ name: 'project_create', arguments: { name: 'CRM' } });
    assert.equal(result.isError, true);
    assert.equal(setupInputs.length, 0);
  }, startupPrincipal({ email: 'anna.smith@acme.io' }));
});

test('spala_start suggests only the company name for a company-domain user who already has names', async () => {
  await withVerifiedClient(apiStub(), async client => {
    const body = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
    assert.deepEqual(body.accountSetup, { state: 'required', missingFields: ['companyName'] });
    assert.deepEqual(body.suggestedDefaults, { companyName: 'Acme', projectName: 'My first app' });
    assert.deepEqual((body.nextAction as Record<string, unknown>).suggestedArguments, { companyName: 'Acme' });
  }, startupPrincipal({ email: 'anna.smith@acme.io', firstName: 'Hanna', lastName: 'Kovalenko' }));

  // Names missing but an organization exists: nothing is required.
  await withVerifiedClient(apiStub(), async client => {
    const body = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
    assert.deepEqual(body.accountSetup, { state: 'ready', missingFields: [] });
    assert.notEqual(body.phase, 'account_setup_required');
  }, startupPrincipal({ email: 'anna.smith@acme.io' }, [{ id: 'org-1', name: 'Existing' }]));
});

test('spala_start auto-scopes one organization and returns its projects', async () => {
  const calls: unknown[] = [];
  const api = apiStub({
    async listProjects(input) {
      calls.push(input);
      return { organization: principal.organizations[0]!, projects: [project] };
    },
  });
  await withVerifiedClient(api, async client => {
    const body = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
    assert.equal(body.schemaVersion, 2);
    assert.equal(body.phase, 'project_choice_required');
    assert.equal(body.selectedOrganizationId, 'org-1');
    assert.deepEqual(body.organizations, [{ ...principal.organizations[0], projectCount: 1 }]);
    assert.deepEqual(body.projects, [{
      id: project.id,
      name: project.name,
      status: project.status,
      organizationId: project.organizationId,
    }]);
    // The handoff rules travel in the result because clients cut long server instructions.
    assert.deepEqual(body.projectHandoff, PROJECT_HANDOFF_COVERAGE);
    assert.match(PROJECT_HANDOFF_COVERAGE.scope, /any project the signed-in account can open/);
    assert.match(PROJECT_HANDOFF_COVERAGE.changePath, /Do not change a project's resources by editing files on its server/);
    assert.match(PROJECT_HANDOFF_COVERAGE.missingTools, /not loaded here/);
    // Server instructions stay a neutral summary (Claude directory policy); the handoff rules travel only in results.
    assert.ok(!String(client.getInstructions()).includes(PROJECT_HANDOFF_COVERAGE_SHORT));
    assert.equal((body.installerMaintenance as Record<string, unknown>).testedVersion, '1.35.1');
    assert.deepEqual(body.nextAction, {
      type: 'ask_user_project_choice',
      choicesSource: 'projects',
      projectCount: 1,
      allowCreateProject: true,
      allowCreateOrganization: true,
      afterSelectionTool: 'project_connect',
      rule: 'Do not automatically choose an existing project unless a valid local .spala/project.json binding identifies it.',
    });
    assert.deepEqual(calls, [{ organizationId: 'org-1' }]);
  });
});

test('spala_start returns multiple organizations and projects without selecting one', async () => {
  const multi: SpalaPrincipal = {
    subject: 'multi-user',
    user: { id: 'multi-user', email: 'multi@example.test', firstName: 'Multi', lastName: 'User' },
    organizations: [{ id: 'org-1', name: 'First' }, { id: 'org-2', name: 'Second' }],
  };
  const secondProject = { ...project, id: 'project-2', organizationId: 'org-2' };
  const api = apiStub({
    async listProjects(input) {
      return input?.organizationId === 'org-2'
        ? { organization: multi.organizations[1]!, projects: [secondProject] }
        : { organization: multi.organizations[0]!, projects: [project] };
    },
  });
  await withVerifiedClient(api, async client => {
    const body = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
    assert.equal(body.phase, 'project_choice_required');
    assert.equal('selectedOrganizationId' in body, false);
    assert.deepEqual(body.organizations, [
      { ...multi.organizations[0], projectCount: 1 },
      { ...multi.organizations[1], projectCount: 1 },
    ]);
    assert.deepEqual(body.projects, [project, secondProject].map(item => ({
      id: item.id,
      name: item.name,
      status: item.status,
      organizationId: item.organizationId,
    })));
    assert.deepEqual(body.nextAction, {
      type: 'ask_user_project_choice',
      choicesSource: 'projects',
      projectCount: 2,
      allowCreateProject: true,
      allowCreateOrganization: true,
      afterSelectionTool: 'project_connect',
      rule: 'Do not automatically choose an existing project unless a valid local .spala/project.json binding identifies it.',
    });
  }, multi);
});

test('spala_start keeps large accounts compact by returning one canonical project-choice list', async () => {
  const projects = Array.from({ length: 100 }, (_, index) => ({
    id: `project-${index}`,
    name: `Project ${index}`,
    status: 'ready',
    subdomain: `project-${index}.shared.spala.ai`,
    organizationId: 'org-1',
  }));
  await withVerifiedClient(apiStub({
    async listProjects() {
      return { organization: principal.organizations[0]!, projects };
    },
  }), async client => {
    const body = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
    assert.equal(body.schemaVersion, 2);
    assert.equal((body.projects as unknown[]).length, 100);
    assert.deepEqual(body.organizations, [{ ...principal.organizations[0], projectCount: 100 }]);
    assert.equal((body.nextAction as Record<string, unknown>).choicesSource, 'projects');
    assert.equal('choices' in (body.nextAction as Record<string, unknown>), false);
    assert.equal(JSON.stringify(body).includes('shared.spala.ai'), false);
    assert.ok(JSON.stringify(body).length < 16_000);
  });
});

test('spala_start names the first project from the request when the sole organization has no projects', async () => {
  await withVerifiedClient(apiStub({
    async listProjects() {
      return { organization: principal.organizations[0]!, projects: [] };
    },
  }), async client => {
    const body = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
    assert.equal(body.phase, 'project_name_required');
    assert.equal(body.suggestedProjectName, 'My first app');
    assert.equal('suggestedDefaults' in body, false);
    const nextAction = body.nextAction as Record<string, unknown>;
    assert.match(String(nextAction.rule), /from what the user asked to build.*use suggestedProjectName.*do not ask the user to confirm/i);
    assert.deepEqual({ ...nextAction, rule: undefined }, {
      type: 'create_first_project',
      organizationId: 'org-1',
      createTool: 'project_create',
      allowCreateOrganization: true,
      suggestedProjectName: 'My first app',
      confirmWithUser: false,
      rule: undefined,
    });
  });
});

test('spala_start does not suggest a project name when projects already exist', async () => {
  await withVerifiedClient(apiStub(), async client => {
    const body = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
    assert.equal(body.phase, 'project_choice_required');
    assert.equal('suggestedProjectName' in body, false);
    assert.equal('suggestedProjectName' in (body.nextAction as Record<string, unknown>), false);
  });
});

test('spala_start asks for an organization when multiple organizations have no projects', async () => {
  const multi: SpalaPrincipal = {
    subject: 'multi-empty-user',
    user: { id: 'multi-empty-user', firstName: 'Multi', lastName: 'Empty' },
    organizations: [{ id: 'org-1', name: 'First' }, { id: 'org-2', name: 'Second' }],
  };
  await withVerifiedClient(apiStub({
    async listProjects(input) {
      const organization = multi.organizations.find(item => item.id === input?.organizationId)!;
      return { organization, projects: [] };
    },
  }), async client => {
    const body = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
    assert.equal(body.phase, 'organization_choice_required');
    assert.deepEqual(body.nextAction, {
      type: 'ask_user_organization_choice',
      choices: multi.organizations,
      allowCreateOrganization: true,
      then: 'Ask for the new project name and call project_create with the selected organizationId.',
    });
  }, multi);
});

test('organization_create adds an authenticated organization and returns one startup continuation', async () => {
  const calls: unknown[] = [];
  const api = apiStub({
    async createOrganization(input) {
      calls.push(input);
      return { id: 'org-2', name: input.name };
    },
  });
  await withVerifiedClient(api, async client => {
    const result = await client.callTool({ name: 'organization_create', arguments: { name: 'Second Workspace' } });
    assert.notEqual(result.isError, true);
    const body = resultJson(result);
    assert.deepEqual(body.organization, { id: 'org-2', name: 'Second Workspace' });
    assert.equal(body.created, true);
    assert.deepEqual(body.nextAction, { tool: 'spala_start', reason: 'Rediscover organizations and projects with the new organization safely scoped.' });
    assert.deepEqual(calls, [{ name: 'Second Workspace' }]);
  });
});

test('account_setup returns one explicit startup continuation after creating the first organization', async () => {
  const incomplete: SpalaPrincipal = {
    subject: 'setup-user',
    user: { id: 'setup-user', email: 'setup@example.test' },
    organizations: [],
  };
  const ready: SpalaPrincipal = {
    ...incomplete,
    user: { ...incomplete.user, firstName: 'Ada', lastName: 'Lovelace' },
    organizations: [{ id: 'org-created', name: 'Analytical Engines' }],
  };
  await withVerifiedClient(apiStub({
    async setupAccount() {
      return {
        principal: ready,
        organization: ready.organizations[0]!,
        profileUpdated: true,
        organizationCreated: true,
      };
    },
  }), async client => {
    const body = resultJson(await client.callTool({
      name: 'account_setup',
      arguments: { firstName: 'Ada', lastName: 'Lovelace', companyName: 'Analytical Engines' },
    }));
    assert.deepEqual(body.nextAction, {
      type: 'call_tool',
      tool: 'spala_start',
      reason: 'Continue the versioned startup flow with the completed account and organization state.',
    });
    assert.equal(Object.keys(body).filter(key => key === 'nextAction').length, 1);
  }, incomplete);
});

test('spala_start returns a safe checkout continuation for billing-gated discovery', async () => {
  const api = apiStub({
    async listProjects() {
      throw new SpalaApiError({
        category: 'plan_restricted',
        code: 'free_plan_restricted',
        status: 403,
        message: 'Upgrade required.',
        checkoutUrl: 'https://billing.spala.example/checkout/session',
      });
    },
  });
  await withVerifiedClient(api, async client => {
    const result = await client.callTool({ name: 'spala_start', arguments: {} });
    assert.equal(result.isError, true);
    assert.deepEqual(resultJson(result).nextAction, {
      type: 'continue_checkout',
      checkoutUrl: 'https://billing.spala.example/checkout/session',
      pricingUrl: 'https://spala.ai/pricing',
      dashboardUrl: 'https://dashboard.spala.ai',
    });
  });
});

test('install tools require client selection before preparation while public context remains client-free', async () => {
  let handoffCalls = 0;
  let prepareCalls = 0;
  const api = apiStub({
    async getProjectHandoff() {
      handoffCalls += 1;
      return handoff;
    },
    async prepareProjectMcp() {
      prepareCalls += 1;
      return handoff;
    },
  });

  await withVerifiedClient(api, async client => {
    for (const name of ['project_connect', 'project_select', 'project_get_mcp_manifest']) {
      const result = await client.callTool({ name, arguments: { projectId: 'project-1' } });
      assert.equal(result.isError, true);
      const body = resultJson(result);
      assert.equal(body.error, 'client_selection_required');
      assert.deepEqual(body.supportedClients, SUPPORTED_INSTALL_CLIENTS);
      assert.deepEqual(body.action, { type: 'select_client', argument: 'client' });
      assert.equal('installPlan' in body, false);
    }
    assert.equal(prepareCalls, 0);
    assert.equal(handoffCalls, 0);

    const context = await client.callTool({
      name: 'project_get_public_context',
      arguments: { projectId: 'project-1' },
    });
    assert.notEqual(context.isError, true);
    assert.equal('installPlan' in resultJson(context), false);
    assert.match(String(resultJson(context).vectorSearchGuidance), /Vector fields and native Similarity Search/);
    assert.match(String(resultJson(context).addonDiscoveryGuidance), /addonId telegram/);
    assert.match(String(resultJson(context).nativeBuildGuidance), /Before each Custom Code step/);
    assert.equal(handoffCalls, 1);
  });
});

test('project selectors enforce exactly one field before API access', async () => {
  let listCalls = 0;
  const api = apiStub({
    async listProjects() {
      listCalls += 1;
      return { organization: principal.organizations[0]!, projects: [project] };
    },
  });

  await withVerifiedClient(api, async client => {
    for (const args of [{}, { projectId: 'p1', subdomain: 'one' }]) {
      const result = await client.callTool({ name: 'project_select', arguments: args });
      assert.equal(result.isError, true);
      assert.match(resultText(result), /exactly one of projectId or subdomain/i);
    }
    const ignoredOrganization = await client.callTool({
      name: 'project_select',
      arguments: { projectId: 'p1', organizationId: 'org-1', client: 'codex' },
    });
    assert.equal(ignoredOrganization.isError, true);
    assert.match(resultText(ignoredOrganization), /organizationId is allowed only with subdomain/i);
    assert.equal(listCalls, 0);
  });
});

test('project connection tools reject every profile selector except guided before API access', async () => {
  let listCalls = 0;
  let prepareCalls = 0;
  const api = apiStub({
    async listProjects() {
      listCalls += 1;
      return { organization: principal.organizations[0]!, projects: [project] };
    },
    async prepareProjectMcp() {
      prepareCalls += 1;
      return handoff;
    },
  });

  await withVerifiedClient(api, async client => {
    for (const name of ['project_connect', 'project_select', 'project_get_mcp_manifest']) {
      for (const profile of ['full', 'unknown']) {
        const result = await client.callTool({
          name,
          arguments: { projectId: project.id, client: 'codex', profile },
        });
        assert.equal(result.isError, true, `${name}:${profile}`);
        assert.match(resultText(result), /guided/i, `${name}:${profile}`);
      }
    }
  });

  assert.equal(listCalls, 0);
  assert.equal(prepareCalls, 0);
});

test('project tools reject an unscoped prepared handoff instead of returning conflicting URLs', async () => {
  const unscopedMcpUrl = 'https://shared-runtime.example/tenant/project-1/mcp/';
  let prepareCalls = 0;
  const api = apiStub({
    async prepareProjectMcp() {
      prepareCalls += 1;
      return { ...handoff, mcpUrl: unscopedMcpUrl };
    },
  });

  await withVerifiedClient(api, async client => {
    for (const name of ['project_connect', 'project_select', 'project_get_mcp_manifest']) {
      const result = await client.callTool({
        name,
        arguments: { projectId: 'project-1', client: 'codex' },
      });
      assert.equal(result.isError, true);
      const body = resultJson(result);
      assert.equal(body.error, name === 'project_get_mcp_manifest' ? 'project_manifest_failed' : `${name}_failed`);
      assert.equal('installPlan' in body, false);
    }
    assert.equal(prepareCalls, 3);
  });
});

test('A2A project connection returns a server-side bootstrap without installer argv', async () => {
  const calls: string[] = [];
  const api = apiStub({
    async listProjects() {
      calls.push('list');
      return { organization: principal.organizations[0]!, projects: [project] };
    },
    async prepareProjectMcp(projectId, client) {
      calls.push(`prepare:${projectId}:${client}`);
      return handoff;
    },
  });

  await withVerifiedClient(api, async client => {
    const result = await client.callTool({
      name: 'project_connect',
      arguments: { projectId: 'project-1', client: 'a2a' },
    });
    assert.notEqual(result.isError, true);
    const body = resultJson(result);
    const scopedMcpUrl = handoff.mcpUrl;
    assert.equal(body.connectionMode, 'server_side_a2a');
    assert.equal(body.workspaceOnly, false);
    assert.equal(body.mcpUrl, scopedMcpUrl);
    assert.equal((body.handoff as { mcpUrl: string }).mcpUrl, scopedMcpUrl);
    assert.equal((body.bootstrap as { consumeUrl: string }).consumeUrl, handoff.bootstrapConsumeUrl);
    const plan = body.installPlan as Record<string, unknown> & { argv: string[] };
    assert.deepEqual(plan.argv, []);
    assert.equal(plan.client, 'a2a');
    assert.equal(plan.credentialMode, 'in_process_after_bootstrap');
    assert.equal(JSON.stringify(body).split(handoff.bootstrapConsumeUrl).length - 1, 1);
  });
  assert.deepEqual(calls, ['list', 'prepare:project-1:a2a']);
});

test('project_list and project_create use authoritative organization inputs and report a real write', async () => {
  const received: Array<unknown> = [];
  const api = apiStub({
    async listProjects(input) {
      received.push({ operation: 'list', input });
      return { organization: principal.organizations[0]!, projects: [project] };
    },
    async createProject(input) {
      received.push({ operation: 'create', input });
      return {
        organization: principal.organizations[0]!,
        project: { ...project, id: 'project-created', name: input.name, subdomain: 'created' },
      };
    },
  });

  await withVerifiedClient(api, async client => {
    const listed = await client.callTool({ name: 'project_list', arguments: { organizationId: 'org-1' } });
    assert.notEqual(listed.isError, true);
    assert.equal((resultJson(listed).organization as { id: string }).id, 'org-1');

    const created = await client.callTool({
      name: 'project_create',
      arguments: { name: '  Real Project  ', organizationId: 'org-1' },
    });
    assert.notEqual(created.isError, true);
    assert.equal(resultJson(created).created, true);
    assert.deepEqual(resultJson(created).provisioning, {
      state: 'ready',
      exactHandoffReady: false,
      message: 'Project creation completed, but an exact project MCP handoff is not ready yet.',
      retry: {
        tool: 'project_get_public_context',
        arguments: { projectId: 'project-created' },
        retryAfterSeconds: 15,
        maxAttempts: 20,
        maxElapsedSeconds: 300,
        instruction: 'Wait 15 seconds before retrying. Stop after 5 minutes and report the project ID. Once active, call project_connect; it enables MCP. Do not wait for a manifest or create another project.',
      },
    });
    assert.deepEqual(received, [
      { operation: 'list', input: { organizationId: 'org-1' } },
      { operation: 'create', input: { name: 'Real Project', organizationId: 'org-1' } },
    ]);

    const oversized = await client.callTool({
      name: 'project_create',
      arguments: { name: 'x'.repeat(121) },
    });
    assert.equal(oversized.isError, true);
    assert.match(resultText(oversized), /120|too big|too long/i);
  });
});

test('project_connect, compatibility select, and manifest send the client and keep bootstrap capabilities out of argv', async () => {
  const calls: string[] = [];
  const api = apiStub({
    async listProjects(input) {
      calls.push(`list:${input?.organizationId || ''}`);
      return { organization: principal.organizations[0]!, projects: [project] };
    },
    async prepareProjectMcp(projectId, client) {
      calls.push(`prepare:${projectId}:${client}`);
      return handoff;
    },
  });

  await withVerifiedClient(api, async client => {
    const connected = await client.callTool({
      name: 'project_connect',
      arguments: { subdomain: 'project-one', organizationId: 'org-1', client: 'codex' },
    });
    assert.notEqual(connected.isError, true);
    const connectedBody = resultJson(connected);
    assert.equal(connectedBody.mcpUrl, handoff.mcpUrl);
    assert.equal((connectedBody.handoff as Record<string, unknown>).mcpUrl, handoff.mcpUrl);
    assert.equal(connectedBody.preparedByProjectBackend, true);
    assert.equal(connectedBody.bootstrapPreparedByProjectBackend, true);
    assert.equal(connectedBody.workspaceOnly, true);
    const connectPlan = connectedBody.installPlan as Record<string, unknown> & { argv: string[] };
    assert.equal(connectPlan.mcpUrl, handoff.mcpUrl);
    assert.deepEqual(connectPlan.argv.slice(0, 5), ['npx', '--yes', '@spala-ai/mcp-install@1.35.1', 'project', 'bind']);
    assert.equal(connectPlan.argv[connectPlan.argv.indexOf('--url') + 1], handoff.mcpUrl);
    assert.equal(connectPlan.argv[connectPlan.argv.indexOf('--name') + 1], connectedBody.serverName);
    assert.equal(connectPlan.argv.includes('--bootstrap-stdin'), true);
    assert.equal(connectPlan.argv.includes('--bootstrap-url'), false);
    assert.equal(connectPlan.argv.includes(handoff.bootstrapConsumeUrl), false);
    assert.equal(connectPlan.shell, false);
    assert.equal(connectPlan.remoteManifestFetch, false);
    assert.equal(connectPlan.globalInstall, false);
    assert.equal(connectPlan.projectOAuthRequired, false);
    assert.deepEqual((connectPlan.execution as Record<string, unknown>).stdin, {
      tool: 'process_stdin',
      processSource: 'running_process',
      valueSource: 'bootstrap.consumeUrl',
      appendNewline: true,
      shell: false,
      argv: false,
    });
    assert.equal((connectPlan.execution as Record<string, unknown>).shell, false);
    assert.equal((connectPlan.execution as Record<string, unknown>).tty, true);
    assert.equal((connectPlan.execution as Record<string, unknown>).waitForRunningProcess, true);
    assert.equal((connectedBody.handoff as Record<string, unknown>).bootstrapConsumeUrl, undefined);
    assert.deepEqual(connectedBody.bootstrap, {
      oneTime: true,
      immediateConsumptionRequired: true,
      consumeUrl: handoff.bootstrapConsumeUrl,
      input: 'stdin_single_line',
      exposedInInstallArgv: false,
      verifierExposedInInstallArgv: false,
      publicMcpFetchesUrl: false,
      projectOAuthRequired: false,
    });
    const nextSteps = (connectedBody.nextSteps as string[]).join('\n');
    assert.match(nextSteps, /\.spala\/project\.json.*not install.*globally/i);
    assert.match(nextSteps, /installPlan\.argv immediately/i);
    assert.match(nextSteps, /process stdin tool.*bootstrap\.consumeUrl/i);
    assert.match(nextSteps, /Never place it in shell text or argv/i);
    assert.match(nextSteps, /local credential proxy/i);
    assert.match(nextSteps, /Do not start native or manual project OAuth/i);
    assert.match(nextSteps, /Do not store, inspect, print, or reuse/i);
    assert.equal(JSON.stringify(connectedBody).split('opaque-session-secret').length - 1, 1);

    const selected = await client.callTool({
      name: 'project_select',
      arguments: { projectId: 'project-1', client: 'codex' },
    });
    assert.notEqual(selected.isError, true);
    assert.equal(resultJson(selected).compatibilityAlias, 'project_connect');

    const manifest = await client.callTool({
      name: 'project_get_mcp_manifest',
      arguments: { projectId: 'project-1', client: 'roo' },
    });
    assert.notEqual(manifest.isError, true);
    const manifestBody = resultJson(manifest);
    assert.equal(manifestBody.mcpUrl, handoff.mcpUrl);
    assert.equal(manifestBody.manifestUrl, handoff.manifestUrl);
    const manifestArgv = (manifestBody.installPlan as { argv: string[] }).argv;
    assert.deepEqual(manifestArgv.slice(0, 5), ['pnpm', 'dlx', '@spala-ai/mcp-install@1.35.1', 'project', 'bind']);
    assert.equal(manifestArgv[manifestArgv.indexOf('--client') + 1], 'roo');
    assert.equal(manifestArgv[manifestArgv.indexOf('--install-scope') + 1], 'workspace');
    assert.equal(manifestArgv.includes('--bootstrap-stdin'), true);
    assert.equal(manifestArgv.includes('--bootstrap-url'), false);
    assert.equal(manifestArgv.includes(handoff.bootstrapConsumeUrl), false);
    assert.equal(manifestArgv.includes(handoff.manifestUrl), false);
    assert.match(String(manifestBody.manifestNote), /informational.*Do not fetch/i);
    assert.deepEqual(calls, [
      'list:org-1',
      'prepare:project-1:codex',
      'list:org-1',
      'prepare:project-1:codex',
      'list:org-1',
      'prepare:project-1:roo',
    ]);
  });
});

test('project connection tools preserve an explicitly requested guided project tool profile', async () => {
  const guidedMcpUrl = `${handoff.mcpUrl}&profile=guided`;
  const guidedManifestUrl = `${handoff.manifestUrl}?profile=guided`;
  const requestedProfiles: Array<string | undefined> = [];
  const api = apiStub({
    async listProjects() {
      return { organization: principal.organizations[0]!, projects: [project] };
    },
    async prepareProjectMcp(_projectId, _client, _bootstrapProof, toolProfile) {
      requestedProfiles.push(toolProfile);
      return { ...handoff, mcpUrl: guidedMcpUrl, manifestUrl: guidedManifestUrl };
    },
  });

  await withVerifiedClient(api, async client => {
    for (const [name, installClient] of [
      ['project_connect', 'codex'],
      ['project_select', 'roo'],
      ['project_get_mcp_manifest', 'cursor'],
    ] as const) {
      const result = await client.callTool({
        name,
        arguments: { projectId: project.id, client: installClient, profile: 'guided' },
      });
      assert.notEqual(result.isError, true, name);
      const body = resultJson(result);
      const plan = body.installPlan as { argv: string[]; mcpUrl: string };

      assert.equal(body.toolProfile, 'guided', name);
      assert.equal(body.mcpUrl, guidedMcpUrl, name);
      assert.equal((body.handoff as Record<string, unknown>).mcpUrl, guidedMcpUrl, name);
      assert.equal(plan.mcpUrl, guidedMcpUrl, name);
      assert.equal(plan.argv[plan.argv.indexOf('--url') + 1], guidedMcpUrl, name);
      if (name === 'project_get_mcp_manifest') {
        assert.equal(body.manifestUrl, guidedManifestUrl);
        assert.equal((body.handoff as Record<string, unknown>).manifestUrl, guidedManifestUrl);
      }
    }
  });

  assert.deepEqual(requestedProfiles, ['guided', 'guided', 'guided']);
});

test('Claude Code project connections use a verifier-bound delegated claim without project OAuth', async () => {
  const api = apiStub({
    async listProjects() {
      return { organization: principal.organizations[0]!, projects: [project] };
    },
    async prepareProjectMcp(_projectId, _client, bootstrapProof) {
      return bootstrapProof
        ? handoff
        : { ...handoff, bootstrapConsumeUrl: undefined };
    },
  });

  await withVerifiedClient(api, async client => {
    const prepared = await client.callTool({
      name: 'project_connect',
      arguments: { projectId: project.id, client: 'claude-code' },
    });
    assert.notEqual(prepared.isError, true);
    const preparedBody = resultJson(prepared);
    const preparedPlan = preparedBody.installPlan as Record<string, unknown> & {
      argv: string[];
      execution: Record<string, unknown>;
    };
    assert.deepEqual(preparedPlan.argv.slice(3, 5), ['project', 'prepare']);
    assert.equal(preparedPlan.projectOAuthRequired, false);
    assert.equal(preparedPlan.credentialMode, 'local_pkce_prepare');
    assert.equal(preparedPlan.argv.includes('--bootstrap-stdin'), false);
    assert.equal(preparedBody.bootstrapPreparedByProjectBackend, false);
    assert.match((preparedBody.nextSteps as string[]).join('\n'), /project_connect again.*bootstrapRequestId.*bootstrapChallenge/i);

    const requestId = `claim_${'r'.repeat(24)}`;
    const challenge = 'c'.repeat(43);
    const connected = await client.callTool({
      name: 'project_connect',
      arguments: {
        projectId: project.id,
        client: 'claude-code',
        bootstrapRequestId: requestId,
        bootstrapChallenge: challenge,
      },
    });
    assert.notEqual(connected.isError, true);
    const body = resultJson(connected);
    const plan = body.installPlan as Record<string, unknown> & { argv: string[] };
    const bootstrap = body.bootstrap as Record<string, unknown>;
    assert.deepEqual(plan.argv.slice(3, 5), ['project', 'bind']);
    assert.equal(plan.argv.includes('--bootstrap-claim'), true);
    assert.equal(plan.argv.includes(handoff.bootstrapConsumeUrl), true);
    assert.equal(plan.argv.includes('--bootstrap-request-id'), true);
    assert.equal(plan.argv.includes(requestId), true);
    assert.equal(plan.argv.includes(challenge), false);
    assert.equal(plan.projectOAuthRequired, false);
    assert.equal(plan.credentialMode, 'local_proxy_after_pkce_claim');
    assert.equal(bootstrap.projectOAuthRequired, false);
    assert.equal(bootstrap.verifierExposedInInstallArgv, false);
    assert.equal(body.bootstrapPreparedByProjectBackend, true);
    assert.match((body.nextSteps as string[]).join('\n'), /no process stdin or browser OAuth is required/i);
  });
});

test('raw project IDs are verified against every request-principal organization before project preparation', async () => {
  const accountA: SpalaPrincipal = {
    subject: 'account-a',
    user: { id: 'account-a', email: 'account-a@example.test' },
    organizations: [
      { id: 'org-a-1', name: 'Account A first organization' },
      { id: 'org-a-2', name: 'Account A second organization' },
    ],
  };
  const accountB: SpalaPrincipal = {
    subject: 'account-b',
    user: { id: 'account-b', email: 'account-b@example.test' },
    organizations: [{ id: 'org-b', name: 'Account B organization' }],
  };
  const accountAProject = { ...project, id: 'project-a', organizationId: 'org-a-2' };
  const accountBProject = { ...project, id: 'project-b', organizationId: 'org-b' };
  const calls: string[] = [];
  const api = apiStub({
    async listProjects(input) {
      const organizationId = input?.organizationId;
      calls.push(`list:${organizationId}`);
      const projectsByOrganization: Record<string, typeof project[]> = {
        'org-a-1': [],
        'org-a-2': [accountAProject],
        'org-b': [accountBProject],
      };
      return {
        organization: { id: organizationId!, name: `Organization ${organizationId}` },
        projects: projectsByOrganization[organizationId!] || [],
      };
    },
    async prepareProjectMcp(projectId, client) {
      calls.push(`prepare:${projectId}:${client}`);
      return { ...handoff, projectId, projectName: projectId };
    },
    async getProjectHandoff(projectId) {
      calls.push(`handoff:${projectId}`);
      return { ...handoff, projectId, projectName: projectId };
    },
  });

  await withVerifiedClient(api, async client => {
    for (const name of ['project_connect', 'project_select', 'project_get_mcp_manifest']) {
      const result = await client.callTool({ name, arguments: { projectId: 'project-b', client: 'codex' } });
      assert.equal(result.isError, true, name);
      assert.equal(resultJson(result).error, 'project_not_found', name);
    }
    const publicContext = await client.callTool({
      name: 'project_get_public_context',
      arguments: { projectId: 'project-b' },
    });
    assert.equal(publicContext.isError, true);
    assert.equal(resultJson(publicContext).error, 'project_not_found');
  }, accountA);
  assert.deepEqual(calls, [
    'list:org-a-1', 'list:org-a-2',
    'list:org-a-1', 'list:org-a-2',
    'list:org-a-1', 'list:org-a-2',
    'list:org-a-1', 'list:org-a-2',
  ]);
  assert.equal(
    calls.some(call => call.startsWith('handoff:')),
    false,
    'foreign IDs must not call getProjectHandoff',
  );
  assert.equal(
    calls.some(call => call.startsWith('prepare:')),
    false,
    'foreign IDs must not call getProjectAccessUrl or the project backend through prepareProjectMcp',
  );

  await withVerifiedClient(api, async client => {
    const result = await client.callTool({
      name: 'project_connect',
      arguments: { projectId: 'project-a', client: 'codex' },
    });
    assert.notEqual(result.isError, true);
  }, accountA);
  assert.deepEqual(calls.slice(-3), ['list:org-a-1', 'list:org-a-2', 'prepare:project-a:codex']);

  await withVerifiedClient(api, async client => {
    const result = await client.callTool({
      name: 'project_connect',
      arguments: { projectId: 'project-b', client: 'codex' },
    });
    assert.notEqual(result.isError, true);
  }, accountB);
  assert.deepEqual(calls.slice(-2), ['list:org-b', 'prepare:project-b:codex']);
});

test('account_status reports only request-verified identity state', async () => {
  await withVerifiedClient(apiStub(), async client => {
    const result = await client.callTool({ name: 'account_status', arguments: {} });
    assert.notEqual(result.isError, true);
    assert.deepEqual(resultJson(result), {
      authenticated: true,
      tokenStatus: 'active',
      oauthResource: 'https://agent.spala.ai/a2a/jsonrpc',
      subject: 'test-user',
      user: { id: 'test-user', email: 'user@example.test', firstName: 'Test', lastName: 'User' },
      organizations: [{ id: 'org-1', name: 'Test organization' }],
      accountSetup: { state: 'ready', missingFields: [] },
      next: 'Ask for or confidently derive a real project name, then reuse .spala/project.json or call project_list before project_create.',
    });
  });
});

test('a company-domain account reports the missing company name and setup creates the first organization', async () => {
  const incomplete: SpalaPrincipal = {
    subject: 'new-user',
    user: { id: 'new-user', email: 'new@analytical.example' },
    organizations: [],
  };
  const completed: SpalaPrincipal = {
    ...incomplete,
    user: { ...incomplete.user, firstName: 'Ada', lastName: 'Lovelace' },
    organizations: [{ id: 'org-new', name: 'Analytical Apps' }],
  };
  const setupInputs: unknown[] = [];
  const api = apiStub({
    async getPrincipal() { return incomplete; },
    async setupAccount(input) {
      setupInputs.push(input);
      return {
        principal: completed,
        organization: completed.organizations[0]!,
        profileUpdated: true,
        organizationCreated: true,
      };
    },
  });

  await withVerifiedClient(api, async client => {
    const status = resultJson(await client.callTool({ name: 'account_status', arguments: {} }));
    assert.deepEqual(status.accountSetup, {
      state: 'required',
      missingFields: ['companyName'],
      nextTool: 'account_setup',
    });
    assert.equal(status.blocked, true);
    const gate = status.gate as Record<string, unknown>;
    assert.equal(gate.reason, 'account_setup_required');
    assert.deepEqual(gate.missingFields, ['companyName']);
    assert.deepEqual(gate.suggestedDefaults, { companyName: 'Analytical' });
    assert.equal(gate.requiredNextAction, 'ask_human_then_call_account_setup');
    assert.match(JSON.stringify(gate.prohibitedUntilResolved), /frontend|design|coding|QA/i);

    const incompleteSetup = await client.callTool({ name: 'account_setup', arguments: { firstName: 'Ada' } });
    assert.equal(incompleteSetup.isError, true);
    const incompleteSetupBody = resultJson(incompleteSetup);
    assert.deepEqual(incompleteSetupBody.missingFields, ['companyName']);
    assert.equal(incompleteSetupBody.blocked, true);
    assert.equal(setupInputs.length, 0);

    // First and last name are optional: the company name alone completes setup.
    const setup = await client.callTool({ name: 'account_setup', arguments: { companyName: 'Analytical Apps' } });
    assert.notEqual(setup.isError, true);
    assert.equal(resultJson(setup).accountSetup, 'complete');
    assert.equal(resultJson(setup).organizationCreated, true);
    assert.deepEqual(setupInputs, [{ companyName: 'Analytical Apps' }]);
  }, incomplete);
});

test('project_connect retries without dashboard dependency when preparation is not ready', async () => {
  await withVerifiedClient(apiStub({
    async prepareProjectMcp() {
      return { ...handoff, status: 'provisioning', mcpEnabled: false, mcpUrl: undefined, manifestUrl: undefined };
    },
  }), async client => {
    const result = await client.callTool({
      name: 'project_connect',
      arguments: { projectId: 'project-1', client: 'codex' },
    });
    assert.equal(result.isError, true);
    const body = resultJson(result);
    assert.equal(body.error, 'project_provisioning');
    assert.equal(body.status, 202);
    assert.equal(body.retryAfterSeconds, 15);
    assert.equal(body.maxElapsedSeconds, 300);
    assert.deepEqual(body.action, {
      type: 'retry_tool',
      tool: 'project_connect',
      arguments: { projectId: 'project-1', client: 'codex' },
    });
    assert.doesNotMatch(JSON.stringify(body), /dashboard|bootstrapConsumeUrl|opaque-session-secret/i);
  });
});

test('project stage quota failures append safe metadata without changing the existing envelope', async () => {
  await withVerifiedClient(apiStub({
    async prepareProjectMcp() {
      throw new SpalaApiError({
        category: 'plan_restricted',
        status: 429,
        code: 'project_agent_instruction_failed',
        upstreamCode: 'project_builder_mutation_limit_exceeded',
        message: 'Builder mutation quota reached.',
        retryAfterSeconds: 3_600,
        resetAt: '2026-10-01T00:00:00.000Z',
        limit: {
          resource: 'builder_mutations',
          value: 1_000,
          consumed: 1_000,
          projected: 1_001,
        },
      });
    },
  }), async client => {
    const result = await client.callTool({
      name: 'project_connect',
      arguments: { projectId: 'project-1', client: 'codex' },
    });
    assert.equal(result.isError, true);
    const body = resultJson(result);
    assert.equal(body.error, 'project_agent_instruction_failed');
    assert.equal(body.category, 'plan_restricted');
    assert.equal(body.status, 429);
    assert.equal(body.message, 'Payment or an eligible plan is required. Stop and ask the human to review billing in the Spala dashboard, then retry this tool.');
    assert.equal(body.upstreamCode, 'project_builder_mutation_limit_exceeded');
    assert.equal(body.retryAfterSeconds, 3_600);
    assert.equal(body.resetAt, '2026-10-01T00:00:00.000Z');
    assert.deepEqual(body.limit, {
      resource: 'builder_mutations',
      value: 1_000,
      consumed: 1_000,
      projected: 1_001,
    });
  });
});

test('plan and payment failures include dashboard/pricing actions without inventing checkout URLs', async () => {
  const api = apiStub({
    async createProject() {
      throw new SpalaApiError({
        category: 'plan_restricted',
        status: 403,
        code: 'free_plan_restricted',
        message: 'Upgrade required.',
      });
    },
  });

  await withVerifiedClient(api, async client => {
    const result = await client.callTool({ name: 'project_create', arguments: { name: 'Paid Project' } });
    assert.equal(result.isError, true);
    const body = resultJson(result);
    assert.equal(body.error, 'free_plan_restricted');
    assert.deepEqual(body.action, {
      type: 'human_payment_required',
      dashboardUrl: 'https://dashboard.spala.ai',
      pricingUrl: 'https://spala.ai/pricing',
    });
    assert.match(resultText(result), /stop and ask the human/i);
    assert.doesNotMatch(resultText(result), /checkout/i);
  });
});

test('project allowance failures offer remove-or-buy capacity without exposing a raw precondition', async () => {
  const api = apiStub({
    async createProject() {
      throw new SpalaApiError({
        category: 'plan_restricted',
        status: 403,
        code: 'project_limit_reached',
        message: 'Project limit reached for this organization.',
      });
    },
  });

  await withVerifiedClient(api, async client => {
    const result = await client.callTool({ name: 'project_create', arguments: { name: 'One More Project' } });
    assert.equal(result.isError, true);
    const body = resultJson(result);
    assert.equal(body.error, 'project_limit_reached');
    assert.deepEqual(body.action, {
      type: 'project_capacity_required',
      projectsUrl: 'https://dashboard.spala.ai/projects?source=mcp-project-create',
      capacityUrl: 'https://dashboard.spala.ai/billing?focus=extra-project-slot&source=mcp-project-create',
      choices: ['remove_existing_project', 'add_project_capacity'],
    });
    assert.match(resultText(result), /existing projects keep working/i);
    assert.match(resultText(result), /remove an existing project or add project capacity/i);
    assert.doesNotMatch(resultText(result), /Error at step Precondition/i);
  });
});

test('raw forbidden project allowance failures are normalized to the capacity contract', async () => {
  const api = apiStub({
    async createProject() {
      throw new SpalaApiError({
        category: 'forbidden',
        status: 403,
        message: 'Error at step Precondition: Project limit reached. Add another project slot in Billing or remove an existing project.',
      });
    },
  });

  await withVerifiedClient(api, async client => {
    const body = resultJson(await client.callTool({ name: 'project_create', arguments: { name: 'One More Project' } }));
    assert.equal(body.error, 'project_capacity_reached');
    assert.equal(body.category, 'plan_restricted');
    assert.equal((body.action as Record<string, unknown>).type, 'project_capacity_required');
    assert.doesNotMatch(JSON.stringify(body), /Error at step Precondition/i);
  });
});

test('organization allowance failures offer use-or-buy capacity without exposing a raw precondition', async () => {
  const api = apiStub({
    async createOrganization() {
      throw new SpalaApiError({
        category: 'payment_required',
        status: 402,
        message: 'Error at step Precondition: Organization allowance reached. Add an organization slot or remove an organization.',
      });
    },
  });

  await withVerifiedClient(api, async client => {
    const result = await client.callTool({ name: 'organization_create', arguments: { name: 'Second Workspace' } });
    assert.equal(result.isError, true);
    const body = resultJson(result);
    assert.equal(body.error, 'organization_capacity_reached');
    assert.equal(body.category, 'plan_restricted');
    assert.deepEqual(body.action, {
      type: 'organization_capacity_required',
      organizationsUrl: 'https://dashboard.spala.ai/projects?source=mcp-organization-create',
      capacityUrl: 'https://dashboard.spala.ai/billing?focus=extra-organization-slot&source=mcp-organization-create',
      choices: ['use_existing_organization', 'add_organization_capacity'],
    });
    assert.match(resultText(result), /existing organizations keep working/i);
    assert.doesNotMatch(resultText(result), /Error at step Precondition/i);
  });
});

test('public onboarding exposes the reviewed native integration repository', async () => {
  await withVerifiedClient(apiStub(), async client => {
    const help = resultText(await client.callTool({ name: 'spala_help', arguments: {} }));
    assert.match(help, /https:\/\/github\.com\/spala-ai\/agent-integrations/);

    const onboarding = resultJson(await client.callTool({ name: 'spala_get_onboarding', arguments: {} }));
    const workflow = onboarding.workflow as string[];
    assert.match(workflow.join('\n'), /claude plugin marketplace add spala-ai\/agent-integrations/i);
    assert.match(workflow.join('\n'), /open \/mcp.*select spala_public_mcp.*Authenticate/i);
    assert.match(workflow.join('\n'), /Never plan, scaffold, code, test.*while MCP readiness is blocked/i);
    const integrations = onboarding.agentIntegrations as Record<string, unknown>;
    assert.equal(integrations.repository, 'https://github.com/spala-ai/agent-integrations');
    assert.deepEqual(integrations.clients, [
      'claude-code',
      'codex',
      'gemini-cli',
      'cursor',
      'vscode-copilot',
    ]);
    assert.equal((onboarding.urls as Record<string, unknown>).agentIntegrations, integrations.repository);

    const toolMap = resultJson(await client.callTool({ name: 'spala_get_tool_map', arguments: {} }));
    const publicMcp = toolMap.publicMcp as Record<string, unknown>;
    const installer = publicMcp.installer as Record<string, unknown>;
    const nativeIntegrations = installer.nativeIntegrations as Record<string, unknown>;
    assert.equal(nativeIntegrations.repository, integrations.repository);
    assert.equal(nativeIntegrations.preferredForInitialSetup, true);
  });
});


test('create then connect gives bounded provisioning guidance and succeeds when ready', async () => {
  let pending = true;
  const current = () => pending
    ? { ...handoff, status: 'pending', mcpEnabled: false, mcpUrl: undefined, manifestUrl: undefined, bootstrapConsumeUrl: undefined }
    : handoff;
  await withVerifiedClient(apiStub({
    async createProject() { return { organization: principal.organizations[0]!, project: { ...project, status: 'pending' } }; },
    async getProjectHandoff() { return current(); },
    async prepareProjectMcp() { return current(); },
  }), async client => {
    const created = resultJson(await client.callTool({ name: 'project_create', arguments: { name: 'Provisioning test' } }));
    assert.equal(created.created, true);
    assert.equal(((created.provisioning as any).retry).retryAfterSeconds, 15);
    for (const tool of ['project_connect', 'project_select', 'project_get_mcp_manifest', 'project_get_public_context']) {
      const args = tool === 'project_get_public_context' ? { projectId: project.id } : { projectId: project.id, client: 'claude-code' };
      const result = resultJson(await client.callTool({ name: tool, arguments: args }));
      assert.equal(result.error, 'project_provisioning');
      assert.equal(result.status, 202);
      assert.equal(result.retryAfterSeconds, 15);
      assert.equal(result.maxAttempts, 20);
      assert.equal((result.action as any).tool, tool);
      assert.equal(result.installPlan, undefined);
    }
    pending = false;
    const context = resultJson(await client.callTool({ name: 'project_get_public_context', arguments: { projectId: project.id } }));
    assert.equal((context.nextAction as any).tool, 'project_connect');
    const connected = await client.callTool({ name: 'project_connect', arguments: { projectId: project.id, client: 'claude-code' } });
    assert.notEqual(connected.isError, true);
    assert.ok(resultJson(connected).installPlan);
  });
});

test('failed provisioning is terminal and does not invite indefinite retries', async () => {
  await withVerifiedClient(apiStub({ async prepareProjectMcp() { return { ...handoff, status: 'failed' }; } }), async client => {
    const body = resultJson(await client.callTool({ name: 'project_connect', arguments: { projectId: project.id, client: 'claude-code' } }));
    assert.equal(body.error, 'project_provisioning_failed');
    assert.equal(body.status, 409);
    assert.equal(body.retryable, false);
    assert.equal(body.retryAfterSeconds, undefined);
    assert.equal((body.action as any).type, 'contact_support');
  });
});

test('onboarding compares installer versions without account access or conflating unknown with current', async () => {
  const server = createSpalaPublicMcpServer(config);
  const client = new Client({ name: 'update-test', version: '999.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    for (const [version, status] of [[undefined, 'unknown'], ['1.35.0', 'update_available'], ['1.35.1', 'current'], ['1.35.100', 'newer_than_tested'], ['latest', 'unknown']]) {
      const result = resultJson(await client.callTool({ name: 'spala_get_onboarding', arguments: version ? { installerVersion: version } : {} }));
      const update = result.installerUpdate as Record<string, any>;
      assert.equal(update.status, status);
      assert.equal(update.testedVersion, '1.35.1');
      assert.equal(update.nextAction?.tool, status === 'update_available' ? 'project_connect' : undefined);
    }
  } finally { await client.close(); await server.close(); }
});

function installerPackument(latest: string, versions: Record<string, unknown>, name = '@spala-ai/mcp-install') {
  return { name, 'dist-tags': { latest }, versions, modified: '2026-10-09T00:00:00.000Z' };
}

function registryFetch(body: unknown, init: ResponseInit = {}) {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string | URL | Request, requestInit?: RequestInit) => {
    requests.push({ url: String(url), init: requestInit });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), init);
  }) as typeof fetch;
  return { fetchImpl, requests };
}

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition was not reached in time');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('installer selection follows the newest stable release on the floor line without passing npm latest', () => {
  const versions = {
    '1.35.0': {},
    '1.35.1': {},
    '1.35.2': {},
    '1.35.3': { deprecated: 'broken build' },
    '1.35.4': { deprecated: '' },
    '1.35.5': {},
    '1.35.6-beta.1': {},
    '00.1.40': {},
    '2.0.0': {},
  };
  assert.equal(selectInstallerVersion(installerPackument('1.35.4', versions)), '1.35.4');
  assert.equal(selectInstallerVersion(installerPackument('1.35.3', versions)), '1.35.2');
  assert.equal(selectInstallerVersion(installerPackument('2.0.0', versions)), '1.35.5');
  assert.equal(selectInstallerVersion(installerPackument('1.35.0', versions)), '1.35.1');
  assert.equal(selectInstallerVersion(installerPackument('1.35.5', { '1.35.5': null })), '1.35.1');
  assert.equal(selectInstallerVersion(installerPackument('1.35.1', { '1.35.1': {} })), '1.35.1');
  assert.equal(selectInstallerVersion(installerPackument('2.0.0', { '1.2.0': {}, '1.9.9': {}, '2.0.0': {} }), '1.2.0'), '1.9.9');
  assert.equal(selectInstallerVersion(installerPackument('0.0.4', { '0.0.3': {}, '0.0.4': {} }), '0.0.3'), '0.0.3');
  for (const malformed of [
    null,
    [],
    {},
    installerPackument('1.35.2', versions, '@spala-ai/another-package'),
    installerPackument('next', versions),
    { ...installerPackument('1.35.2', versions), 'dist-tags': null },
    { ...installerPackument('1.35.2', versions), versions: [] },
  ]) {
    assert.equal(selectInstallerVersion(malformed), null);
  }
});

test('installer refresh reads the abbreviated npm packument and keeps the served release on every failure', async () => {
  try {
    assert.equal(projectInstallerSpec(), '@spala-ai/mcp-install@1.35.1');
    assert.equal(projectInstallerVersionSource(), 'build-pin');

    const registry = registryFetch(installerPackument('1.35.2', { '1.35.1': {}, '1.35.2': {} }));
    assert.deepEqual(await refreshProjectInstallerVersion(registry.fetchImpl), { ok: true, version: '1.35.2', changed: true });
    assert.equal(registry.requests.length, 1);
    const request = registry.requests[0]!;
    assert.equal(request.url, INSTALLER_REGISTRY_URL);
    assert.equal(new Headers(request.init?.headers).get('accept'), 'application/vnd.npm.install-v1+json');
    assert.equal(request.init?.redirect, 'error');
    assert.ok(request.init?.signal instanceof AbortSignal);
    assert.equal(projectInstallerVersion(), '1.35.2');
    assert.equal(projectInstallerSpec(), '@spala-ai/mcp-install@1.35.2');
    assert.equal(projectInstallerVersionSource(), 'npm-registry');
    assert.deepEqual(await refreshProjectInstallerVersion(registry.fetchImpl), { ok: true, version: '1.35.2', changed: false });

    const failures: Array<[typeof fetch, string]> = [
      [registryFetch('{}', { status: 503 }).fetchImpl, 'registry_status_503'],
      [registryFetch('{not json').fetchImpl, 'invalid_registry_json'],
      [registryFetch(installerPackument('next', { '1.35.3': {} })).fetchImpl, 'invalid_registry_metadata'],
      [registryFetch('{}', { headers: { 'content-length': String(3 * 1024 * 1024) } }).fetchImpl, 'registry_response_too_large'],
      [registryFetch('x'.repeat(2 * 1024 * 1024 + 1)).fetchImpl, 'registry_response_too_large'],
      [(async () => { throw new TypeError('fetch failed'); }) as typeof fetch, 'registry_unreachable'],
    ];
    for (const [fetchImpl, reason] of failures) {
      assert.deepEqual(await refreshProjectInstallerVersion(fetchImpl), { ok: false, reason });
      assert.equal(projectInstallerSpec(), '@spala-ai/mcp-install@1.35.2');
      assert.equal(projectInstallerVersionSource(), 'npm-registry');
    }
  } finally {
    resetProjectInstallerVersion();
  }
  assert.equal(projectInstallerSpec(), '@spala-ai/mcp-install@1.35.1');
  assert.equal(projectInstallerVersionSource(), 'build-pin');
});

test('installer follower retries failed registry checks, logs only transitions, and stops', async () => {
  const outcomes = [503, 503, 200, 200, 200];
  let calls = 0;
  const fetchImpl = (async () => {
    const status = outcomes[Math.min(calls, outcomes.length - 1)]!;
    calls += 1;
    return status === 200
      ? new Response(JSON.stringify(installerPackument('1.35.2', { '1.35.1': {}, '1.35.2': {} })))
      : new Response('', { status });
  }) as typeof fetch;
  const logs: string[] = [];
  const log = { log: (message: string) => { logs.push(`log ${message}`); }, warn: (message: string) => { logs.push(`warn ${message}`); } };
  const stop = followNpmInstallerReleases({ fetchImpl, intervalMs: 5, log });
  try {
    await waitFor(() => calls >= outcomes.length);
  } finally {
    stop();
  }
  try {
    const callsAtStop = calls;
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(calls, callsAtStop);
    assert.equal(projectInstallerSpec(), '@spala-ai/mcp-install@1.35.2');
    assert.deepEqual(logs, [
      'warn [installer] npm registry check failed (registry_status_503); keeping @spala-ai/mcp-install@1.35.1',
      'log [installer] npm registry check recovered',
      'log [installer] project bind spec @spala-ai/mcp-install@1.35.2 (npm registry)',
    ]);
  } finally {
    resetProjectInstallerVersion();
  }
});

test('project bind argv, tool map, startup maintenance, and onboarding serve the release the follower resolved', async () => {
  const registry = registryFetch(installerPackument('1.35.2', { '1.35.1': {}, '1.35.2': {} }));
  assert.equal((await refreshProjectInstallerVersion(registry.fetchImpl)).ok, true);
  try {
    await withVerifiedClient(apiStub(), async client => {

      const connected = resultJson(await client.callTool({ name: 'project_connect', arguments: { projectId: project.id, client: 'codex' } }));
      assert.deepEqual((connected.installPlan as { argv: string[] }).argv.slice(0, 5), ['npx', '--yes', '@spala-ai/mcp-install@1.35.2', 'project', 'bind']);
      const roo = resultJson(await client.callTool({ name: 'project_connect', arguments: { projectId: project.id, client: 'roo' } }));
      assert.deepEqual((roo.installPlan as { argv: string[] }).argv.slice(0, 3), ['pnpm', 'dlx', '@spala-ai/mcp-install@1.35.2']);

      const toolMap = resultJson(await client.callTool({ name: 'spala_get_tool_map', arguments: {} }));
      const installer = (toolMap.publicMcp as Record<string, any>).installer as Record<string, unknown>;
      assert.equal(installer.version, '1.35.2');
      assert.equal(installer.spec, '@spala-ai/mcp-install@1.35.2');
      assert.equal(installer.maintenanceSpec, '@spala-ai/mcp-install@latest');

      const startup = resultJson(await client.callTool({ name: 'spala_start', arguments: {} }));
      const maintenance = startup.installerMaintenance as Record<string, unknown>;
      assert.equal(maintenance.testedVersion, '1.35.2');
      assert.equal(maintenance.exactProjectBindSpec, '@spala-ai/mcp-install@1.35.2');

      const onboarding = resultJson(await client.callTool({ name: 'spala_get_onboarding', arguments: { installerVersion: '1.35.1' } }));
      const update = onboarding.installerUpdate as Record<string, unknown>;
      assert.equal(update.testedVersion, '1.35.2');
      assert.equal(update.status, 'update_available');
    });
  } finally {
    resetProjectInstallerVersion();
  }
});

test('public addon_list exposes Telegram CRM integration through MCP', async () => {
  await withVerifiedClient(apiStub(), async client => {
    const response = await client.callTool({ name: 'addon_list', arguments: { query: 'Telegram CRM', limit: 5 } });
    assert.notEqual(response.isError, true);
    const result = resultJson(response);
    assert.equal(result.addons[0].id, 'telegram');
    assert.match(result.addons[0].description, /TELEGRAM_BOT_TOKEN/);
  });
});


// ---- claude.ai project gateway: one connector hands over any project the user can open ----

type GatewayCall = { kind: 'prepare' | 'consume' | 'connect' | 'list' | 'call'; detail: Record<string, unknown> };

const gatewayProjectTools = [
  { name: 'project_get_state', description: 'State', inputSchema: { type: 'object' } },
  { name: 'builder_apply_step_script', description: 'Apply', inputSchema: { type: 'object' } },
  { name: 'builder_delete_model', description: 'Delete', inputSchema: { type: 'object' } },
  { name: 'data_create', description: 'Create record', inputSchema: { type: 'object' } },
  { name: 'data_list', description: 'List records', inputSchema: { type: 'object' } },
  // A read-only claim from the project is not trusted: unknown names are never offered.
  { name: 'brand_new_tool', description: 'Unknown', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
  { name: 'project_prepare_runtime_export', description: 'Export', inputSchema: { type: 'object' } },
  { name: 'big_never', description: 'x', inputSchema: { type: 'object' } },
];

function gatewayHarness(options: { failFirstCallWith401?: boolean } = {}) {
  const calls: GatewayCall[] = [];
  let minted = 0;
  let failNext = options.failFirstCallWith401 === true;
  const api = apiStub({
    async prepareProjectMcp(projectId, client, proof, profile, prepareOptions) {
      minted += 1;
      calls.push({ kind: 'prepare', detail: { projectId, client, challenge: proof?.challenge, profile, revoke: prepareOptions?.revokeTokenIds || [] } });
      return { ...handoff, projectId, bootstrapConsumeUrl: `https://project-one.example/mcp/agent-instructions/s${minted}/consume`, tokenId: `tok${minted}` };
    },
    async consumeProjectMcpBootstrap(prepared, verifier) {
      calls.push({ kind: 'consume', detail: { url: prepared.bootstrapConsumeUrl, verifier } });
      return { accessToken: `mcp_secret_${minted}`, mcpUrl: 'https://project-one.example/mcp?scope=builder,project,data' };
    },
  });
  const gateway = new ProjectGateway({
    connector: async (mcpUrl, token) => {
      calls.push({ kind: 'connect', detail: { mcpUrl, token } });
      return {
        async listTools() { calls.push({ kind: 'list', detail: {} }); return gatewayProjectTools; },
        async callTool(name, args) {
          calls.push({ kind: 'call', detail: { name, args, token } });
          if (failNext) { failNext = false; throw Object.assign(new Error('HTTP 401 Unauthorized'), { code: 401 }); }
          if (name === 'frontend_upload_zip') return { content: [{ type: 'text', text: JSON.stringify({ data: { uploadId: 'up-1', manifest: {}, warnings: [], previewUrl: 'https://project-one.example/preview/_cap/secretcap/' } }) }] };
          if (name === 'frontend_activate_upload') return { content: [{ type: 'text', text: JSON.stringify({ data: { manifest: {}, status: { enabled: true, hostedUrl: 'https://project-one.example/' } } }) }] };
          if ((args as Record<string, unknown>).huge) return { content: [{ type: 'text', text: 'x'.repeat(600 * 1024) }] };
          return { content: [{ type: 'text', text: `ran ${name}` }] };
        },
        async close() {},
      };
    },
  });
  return { api, gateway, calls };
}

async function withConnectorClient<T>(api: SpalaApiClient, gateway: ProjectGateway, run: (client: Client) => Promise<T>, verifiedPrincipal: SpalaPrincipal = principal): Promise<T> {
  const server = createSpalaPublicMcpServer(config, api, { verifiedPrincipal, surface: 'connector', projectGateway: gateway });
  const client = new Client({ name: 'claude-ai', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test('project gateway hands over a project server-side with a PKCE bootstrap only it can redeem', async () => {
  const { api, gateway, calls } = gatewayHarness();
  await withConnectorClient(api, gateway, async client => {
    const listed = await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1' } });
    const body = resultJson(listed);
    const names = (body.tools as Array<{ name: string; readOnly: boolean }>).map(tool => `${tool.name}:${tool.readOnly}`);
    assert.deepEqual(names, ['project_get_state:true', 'builder_apply_step_script:false', 'data_list:true']);
    assert.ok(!JSON.stringify(body).includes('mcp_secret'), 'the project token never reaches the client');
    assert.ok(!JSON.stringify(body).includes('project-one.example'), 'the project MCP address never reaches the client');
  });
  const prepare = calls.find(call => call.kind === 'prepare')!;
  const consume = calls.find(call => call.kind === 'consume')!;
  assert.equal(prepare.detail.client, 'gateway');
  assert.match(String(prepare.detail.challenge), /^[A-Za-z0-9_-]{43}$/);
  assert.equal(createHash('sha256').update(String(consume.detail.verifier)).digest('base64url'), prepare.detail.challenge);
});

test('spala_app_read only runs read-only project tools; spala_app_build runs changes; deletes and record writes are refused', async () => {
  const { api, gateway, calls } = gatewayHarness();
  await withConnectorClient(api, gateway, async client => {
    const read = await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1', tool: 'project_get_state' } });
    assert.equal(resultText(read), 'ran project_get_state');

    const readWrite = await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1', tool: 'builder_apply_step_script', arguments: {} } });
    assert.equal(readWrite.isError, true);
    assert.equal(resultJson(readWrite).error, 'project_tool_not_read_only');

    const change = await client.callTool({ name: 'spala_app_build', arguments: { projectId: 'project-1', tool: 'builder_apply_step_script', arguments: { script: 'x' } } });
    assert.equal(resultText(change), 'ran builder_apply_step_script');

    for (const blocked of ['builder_delete_model', 'data_create', 'brand_new_tool', 'project_prepare_runtime_export', 'project_connections_configure', 'mcp_get_onboarding', 'frontend_rollback_version']) {
      const refused = await client.callTool({ name: 'spala_app_build', arguments: { projectId: 'project-1', tool: blocked } });
      assert.equal(refused.isError, true);
      assert.equal(resultJson(refused).error, 'project_tool_not_available');
    }
    // The raw upload tools stay closed; the caller is pointed to the one-step site_publish action instead.
    const rawUpload = await client.callTool({ name: 'spala_app_build', arguments: { projectId: 'project-1', tool: 'frontend_upload_zip' } });
    assert.equal(rawUpload.isError, true);
    assert.equal(resultJson(rawUpload).error, 'use_site_publish');
    const missing = await client.callTool({ name: 'spala_app_build', arguments: { projectId: 'project-1', tool: 'project_publish' } });
    assert.equal(resultJson(missing).error, 'project_tool_not_found');
    const huge = await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1', tool: 'data_list', arguments: { huge: true } } });
    assert.equal(resultJson(huge).error, 'project_result_too_large');
  });
  assert.deepEqual(calls.filter(call => call.kind === 'call').map(call => call.detail.name), ['project_get_state', 'builder_apply_step_script', 'data_list']);
  assert.equal(calls.filter(call => call.kind === 'prepare').length, 1, 'one handover is reused for the same user and project');
});

test('a chat can add photos and files through links, edit the draft and put it live', async () => {
  const { api, gateway, calls } = gatewayHarness();
  const reads = ['frontend_read_file', 'storage_list_files'];
  const changes = ['frontend_request_images', 'frontend_update_files', 'frontend_activate_upload', 'frontend_cleanup_uploads', 'storage_request_files', 'storage_add_file'];
  const added = [...reads, ...changes].map(name => ({ name, description: name, inputSchema: { type: 'object' } }));
  gatewayProjectTools.push(...added);
  try {
    await withConnectorClient(api, gateway, async client => {
      const listed = resultJson(await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1' } }));
      const modes = new Map((listed.tools as Array<{ name: string; readOnly: boolean }>).map(tool => [tool.name, tool.readOnly]));
      for (const name of reads) {
        assert.equal(modes.get(name), true, name);
        assert.notEqual((await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1', tool: name } })).isError, true, name);
      }
      for (const name of changes) {
        assert.equal(modes.get(name), false, name);
        const viaRead = await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1', tool: name } });
        assert.equal(resultJson(viaRead).error, 'project_tool_not_read_only', name);
        const changed = await client.callTool({ name: 'spala_app_build', arguments: { projectId: 'project-1', tool: name, arguments: { uploadId: 'draft-1' } } });
        assert.notEqual(changed.isError, true, name);
      }
    });
  } finally {
    gatewayProjectTools.splice(-added.length);
  }
  const ran = calls.filter(call => call.kind === 'call');
  assert.deepEqual(ran.map(call => call.detail.name), [...reads, ...changes]);
  assert.deepEqual(ran.at(-1)!.detail.args, { uploadId: 'draft-1' });
});

test('project gateway sessions are per user and project, and a revoked token is re-minted once with the old one revoked', async () => {
  const { api, gateway, calls } = gatewayHarness({ failFirstCallWith401: true });
  const other: SpalaPrincipal = { ...principal, subject: 'user-2', user: { ...principal.user, id: 'user-2' } };
  await withConnectorClient(api, gateway, async client => {
    const first = await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1', tool: 'data_list' } });
    assert.equal(resultText(first), 'ran data_list');
  });
  const prepares = calls.filter(call => call.kind === 'prepare');
  assert.equal(prepares.length, 2, 'the 401 caused exactly one re-mint');
  assert.deepEqual(prepares[1]!.detail.revoke, ['tok1'], 'the rejected token is revoked by the next handover');
  const tokensUsed = calls.filter(call => call.kind === 'call').map(call => call.detail.token);
  assert.deepEqual(tokensUsed, ['mcp_secret_1', 'mcp_secret_2']);

  await withConnectorClient(api, gateway, async client => {
    await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1', tool: 'data_list' } });
  }, other);
  assert.equal(calls.filter(call => call.kind === 'prepare').length, 3, 'another user never reuses the first user\'s session');
  assert.equal(gateway.size, 2);
});

test('project gateway tools need sign-in and are not offered to coding agents', async () => {
  const { gateway } = gatewayHarness();
  const server = createSpalaPublicMcpServer(config, undefined, { surface: 'connector', projectGateway: gateway });
  const client = new Client({ name: 'anon', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b); await client.connect(a);
  const anonymous = await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1' } });
  assert.equal(anonymous.isError, true);
  assert.equal(resultJson(anonymous).error, 'authentication_required');
  await client.close(); await server.close();

  await withVerifiedClient(apiStub(), async full => {
    const names = (await full.listTools()).tools.map(tool => tool.name);
    for (const name of ['spala_app_read', 'spala_app_build']) assert.ok(!names.includes(name), name);
  });
});

test('a failed project tool is never re-run because of its error text; only a transport 401 re-mints', async () => {
  let attempts = 0;
  const api = apiStub({
    async prepareProjectMcp(projectId) { return { ...handoff, projectId, bootstrapConsumeUrl: 'https://project-one.example/mcp/agent-instructions/s/consume', tokenId: 't' }; },
    async consumeProjectMcpBootstrap() { return { accessToken: 'mcp_x', mcpUrl: 'https://project-one.example/mcp' }; },
  });
  const gateway = new ProjectGateway({
    connector: async () => ({
      async listTools() { return gatewayProjectTools; },
      async callTool() { attempts += 1; throw new Error('step failed: upstream said 401 Unauthorized'); },
      async close() {},
    }),
  });
  await withConnectorClient(api, gateway, async client => {
    const failed = await client.callTool({ name: 'spala_app_build', arguments: { projectId: 'project-1', tool: 'builder_apply_step_script' } });
    assert.equal(failed.isError, true);
    assert.equal(resultJson(failed).error, 'project_gateway_failed');
    assert.ok(!JSON.stringify(resultJson(failed)).includes('401'), 'raw project errors are not passed on');
  });
  assert.equal(attempts, 1);
});


test('the connector offers four tools; account actions run through spala_app_read and spala_app_build', async () => {
  const { api, gateway } = gatewayHarness();
  await withConnectorClient(api, gateway, async client => {
    const names = (await client.listTools()).tools.map(tool => tool.name).sort();
    assert.deepEqual(names, ['spala_app_build', 'spala_app_read', 'spala_start', 'spala_website_publish']);

    const catalog = resultJson(await client.callTool({ name: 'spala_app_read', arguments: {} }));
    assert.deepEqual((catalog.actions as Array<{ name: string }>).map(action => action.name), ['spala_help', 'docs_search', 'template_list', 'addon_list', 'account_status', 'project_list']);
    assert.deepEqual((catalog.changeActions as Array<{ name: string }>).map(action => action.name), ['account_setup', 'organization_create', 'project_create', 'project_staging_database']);

    const addons = await client.callTool({ name: 'spala_app_read', arguments: { tool: 'addon_list', arguments: { query: 'Telegram CRM', limit: 5 } } });
    assert.notEqual(addons.isError, true);
    assert.equal(resultJson(addons).addons[0].id, 'telegram');

    const badArguments = await client.callTool({ name: 'spala_app_read', arguments: { tool: 'addon_list', arguments: { limit: 'many' } } });
    assert.equal(resultJson(badArguments).error, 'invalid_arguments');

    const changeThroughRead = await client.callTool({ name: 'spala_app_read', arguments: { tool: 'project_create', arguments: { name: 'X' } } });
    assert.equal(resultJson(changeThroughRead).error, 'wrong_tool');
    const readThroughChange = await client.callTool({ name: 'spala_app_build', arguments: { tool: 'project_list' } });
    assert.equal(resultJson(readThroughChange).error, 'wrong_tool');

    const noProject = await client.callTool({ name: 'spala_app_build', arguments: { tool: 'builder_apply_step_script' } });
    assert.equal(resultJson(noProject).error, 'project_id_required');
  });
});

test('the app address is returned by the project list, startup and site publishing', async () => {
  const { api, gateway } = gatewayHarness();
  const appUrl = 'https://project-one.organization-one.spala.app';
  const publish = { name: 'spala_website_publish', arguments: { projectId: 'project-1', files: [{ path: 'index.html', content: 'x' }] } };
  api.listProjects = async () => ({ organization: principal.organizations[0]!, projects: [{ ...project, id: 'project-1', appUrl }] });
  await withConnectorClient(api, gateway, async client => {
    assert.equal(resultJson(await client.callTool(publish)).url, `${appUrl}/`);
  });
  await withVerifiedClient(api, async client => {
    assert.equal(resultJson(await client.callTool({ name: 'project_list', arguments: {} })).projects[0].appUrl, appUrl);
    assert.ok(JSON.stringify(resultJson(await client.callTool({ name: 'spala_start', arguments: {} }))).includes(appUrl));
  });

  api.listProjects = async () => { throw new Error('unavailable'); };
  await withConnectorClient(api, gateway, async client => {
    const published = await client.callTool(publish);
    assert.notEqual(published.isError, true, 'a site that is already live is never reported as failed');
    assert.equal(resultJson(published).url, 'https://project-one.example/');
  });
});

test('site_publish builds the archive server-side, activates it and returns only the live link', async () => {
  const { api, gateway, calls } = gatewayHarness();
  await withConnectorClient(api, gateway, async client => {
    const published = await client.callTool({ name: 'spala_website_publish', arguments: { projectId: 'project-1', files: [
      { path: 'index.html', content: '<!doctype html><title>Feedback</title><script src="assets/app.js"></script>' },
      { path: 'assets/app.js', content: 'fetch("api/feedback")' },
    ] } });
    assert.notEqual(published.isError, true);
    const body = resultJson(published);
    assert.equal(body.url, 'https://project-one.example/');
    assert.deepEqual(body.files, ['index.html', 'assets/app.js']);
    assert.ok(!JSON.stringify(body).includes('secretcap'), 'the signed preview link is not passed on');
    assert.match(body.next, /Do not fetch the link/, 'the result steers the model away from a fetch its host refuses');

    const viaRead = await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1', tool: 'site_publish', arguments: { files: [{ path: 'index.html', content: 'x' }] } } });
    assert.equal(resultJson(viaRead).error, 'wrong_tool');
    const viaBuild = await client.callTool({ name: 'spala_app_build', arguments: { projectId: 'project-1', tool: 'site_publish', arguments: { files: [{ path: 'index.html', content: 'x' }] } } });
    assert.equal(resultJson(viaBuild).error, 'wrong_tool');
    assert.match(resultJson(viaBuild).message, /spala_website_publish/);
    for (const files of [
      [{ path: 'about.html', content: 'x' }],
      [{ path: 'index.html', content: 'x' }, { path: '../escape.html', content: 'x' }],
      [{ path: 'index.html', content: 'x' }, { path: '/etc/passwd', content: 'x' }],
      [{ path: 'index.html', content: 'x' }, { path: 'INDEX.html', content: 'y' }],
    ]) {
      const refused = await client.callTool({ name: 'spala_website_publish', arguments: { projectId: 'project-1', files } });
      assert.equal(resultJson(refused).error, 'site_files_invalid', JSON.stringify(files.map(file => file.path)));
    }
  });
  const uploads = calls.filter(call => call.kind === 'call' && call.detail.name === 'frontend_upload_zip');
  assert.equal(uploads.length, 1, 'invalid file sets never reach the project');
  const upload = uploads[0]!.detail.args as { fileBase64: string; fileSizeBytes: number; sha256: string };
  const zip = Buffer.from(upload.fileBase64, 'base64');
  assert.equal(zip.length, upload.fileSizeBytes);
  assert.equal(createHash('sha256').update(zip).digest('hex'), upload.sha256);
  assert.equal(zip.readUInt32LE(0), 0x04034b50);
  assert.equal(zip.readUInt16LE(zip.length - 22 + 10), 2, 'two entries in the archive');
  assert.deepEqual(calls.filter(call => call.kind === 'call').map(call => call.detail.name), ['frontend_upload_zip', 'frontend_activate_upload']);
});

test('opening a project that is still being set up waits, then says "not ready" instead of "MCP is off"', async () => {
  const build = (pendingAnswers: number) => {
    let asked = 0;
    let clock = 0;
    const api = apiStub({
      async prepareProjectMcp(projectId) {
        asked += 1;
        if (asked <= pendingAnswers) return { ...handoff, projectId, status: 'pending', mcpEnabled: false, mcpUrl: undefined, manifestUrl: undefined };
        return { ...handoff, projectId, bootstrapConsumeUrl: 'https://project-one.example/mcp/agent-instructions/s/consume', tokenId: 't' };
      },
      async consumeProjectMcpBootstrap() { return { accessToken: 'mcp_x', mcpUrl: 'https://project-one.example/mcp' }; },
    });
    const gateway = new ProjectGateway({
      now: () => clock,
      sleep: async ms => { clock += ms; },
      provisioningWaitMs: 12_000,
      provisioningPollMs: 4_000,
      connector: async () => ({ async listTools() { return gatewayProjectTools; }, async callTool(name) { return { content: [{ type: 'text', text: `ran ${name}` }] }; }, async close() {} }),
    });
    return { api, gateway, asked: () => asked };
  };

  const ready = build(2);
  await withConnectorClient(ready.api, ready.gateway, async client => {
    const listed = await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1' } });
    assert.notEqual(listed.isError, true);
    assert.ok(Array.isArray(resultJson(listed).tools));
  });
  assert.equal(ready.asked(), 3);

  const slow = build(99);
  await withConnectorClient(slow.api, slow.gateway, async client => {
    const listed = await client.callTool({ name: 'spala_app_read', arguments: { projectId: 'project-1' } });
    const body = resultJson(listed);
    assert.equal(body.error, 'project_not_ready');
    assert.doesNotMatch(String(body.message), /turned off|Settings >/);
  });
  assert.equal(slow.asked(), 4);
});

type StagingReply = Response | 'hang' | 'drop';

const STAGING_SECRETS = ['db-7.internal.example', 'pg-password-value', 'staging_owner_role', 'postgres://'];
const stagingCreated = () => Response.json({
  environment: { id: 'env-2', project_id: 'project-1', environment_type: 'staging', display_name: 'Staging', is_default: false, status: 'active' },
  stagingDatabase: { database_name: 'app_staging', database_role: 'staging_owner_role', is_active: true, host: 'db-7.internal.example', password: 'pg-password-value' },
}, { status: 201 });
const stagingUsed = () => Response.json({
  success: true,
  projectId: 'project-1',
  database: { database_name: 'app_staging', database_role: 'staging_owner_role', url: 'postgres://staging_owner_role@db-7.internal.example/app_staging' },
  previousDatabase: { database_name: 'app_main' },
});
const upstreamError = (status: number, body: unknown) => () => Response.json(body, { status });

/** Runs the tool through the real API client, with only the network replaced. */
async function callStagingDatabase(
  args: Record<string, unknown>,
  replies: { create?: () => StagingReply; use?: () => StagingReply; environments?: () => StagingReply; handoff?: () => StagingReply; delayMs?: number },
  overrides: Partial<typeof config> = {},
) {
  const requests: Array<{ call: string; body: unknown }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : input.toString()).pathname.replace('/api/__internal/public-mcp/v1', '');
    requests.push({ call: `${init?.method} ${path}`, body: init?.body });
    const reply = {
      '/projects/project-1/staging-database': replies.create,
      '/projects/project-1/staging-database/use': replies.use,
      '/projects/project-1/environments': replies.environments ?? (() => Response.json({ environments: [] })),
      '/projects/project-1/mcp-handoff': replies.handoff ?? (() => Response.json(handoff)),
    }[path]?.();
    assert.ok(reply, `unexpected request ${path}`);
    if (reply === 'drop') throw new TypeError('fetch failed: db-7.internal.example');
    if (reply === 'hang' || replies.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = reply === 'hang' ? undefined : setTimeout(resolve, replies.delayMs);
        init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); });
      });
    }
    return reply as Response;
  }) as typeof fetch;
  const api = createSpalaApiClient({ ...config, ...overrides }, { platformAccessToken: 'opaque-public-mcp-access', clientHash: 'a'.repeat(64) }, fetchImpl);
  const { result, body } = await withVerifiedClient(api, async client => {
    const called = await client.callTool({ name: 'project_staging_database', arguments: { projectId: 'project-1', ...args } });
    return { result: called, body: resultJson(called) };
  });
  for (const secret of [...STAGING_SECRETS, 'opaque-public-mcp-access', config.publicMcpPlatformServiceSecret]) {
    assert.ok(!JSON.stringify(result).includes(secret), `the result must not contain ${secret}`);
  }
  return { result, body, posts: requests.filter(request => request.call.startsWith('POST')) };
}

const CREATE_CALL = 'POST /projects/project-1/staging-database';
const USE_CALL = 'POST /projects/project-1/staging-database/use';
const CONFIRM_CALL = { tool: 'project_staging_database', arguments: { projectId: 'project-1', confirm: true } };

test('a refusal stays readable for a client that checks results against the listed output schemas', async () => {
  const refuse = async () => { throw new SpalaApiError({ category: 'forbidden', status: 403, message: 'no access' }); };
  await withVerifiedClient(apiStub({ getProjectHandoff: refuse, getProjectEnvironments: refuse, listProjects: refuse }), async client => {
    await client.listTools();
    for (const call of [
      { name: 'project_staging_database', arguments: { projectId: 'project-1' } },
      { name: 'project_list', arguments: {} },
    ]) {
      const refused = await client.callTool(call);
      assert.equal(refused.isError, true, call.name);
      assert.equal(resultJson(refused).error, 'forbidden', call.name);
    }
  });
});

test('project_staging_database previews the switch without writing anything', async () => {
  const { result, body, posts } = await callStagingDatabase({}, {});
  assert.notEqual(result.isError, true);
  assert.deepEqual(posts, []);
  assert.equal(body.preview, true);
  assert.equal(body.projectName, 'Project One');
  const plan = (body.whatWillHappen as string[]).join(' ');
  assert.match(plan, /new empty database with the same tables/);
  assert.match(plan, /old database stays as it is\. It is not deleted/);
  assert.match(plan, /Later publishes change only/);
  assert.match(plan, /replace live keys with test keys/);
  assert.match(String(body.warning), /will see an empty database/);
  assert.match((body.nextSteps as string[]).join(' '), /ask for a clear yes/);
  assert.deepEqual(body.confirmCall, CONFIRM_CALL);

  for (const environments of [upstreamError(500, { error: 'db-7.internal.example' }), () => Response.json('unexpected'), () => Response.json([null, 7]), () => 'drop' as const]) {
    const degraded = await callStagingDatabase({ confirm: false }, { environments, handoff: () => 'drop' });
    assert.equal(degraded.body.preview, true, 'the preview works without the optional reads');
    assert.deepEqual(degraded.posts, []);
  }

  const existing = await callStagingDatabase({}, { environments: () => Response.json([{ environment_type: 'staging' }]) });
  assert.match((existing.body.whatWillHappen as string[]).join(' '), /already has a staging database/);

  const missing = await callStagingDatabase({}, { handoff: upstreamError(404, { error: 'db-7.internal.example' }) });
  assert.equal(missing.result.isError, true);
  assert.equal(missing.body.error, 'not_found');
});

test('project_staging_database creates, then switches, and reports database names only', async () => {
  const { result, body, posts } = await callStagingDatabase({ confirm: true }, { create: stagingCreated, use: stagingUsed });
  assert.notEqual(result.isError, true);
  assert.deepEqual(posts, [{ call: CREATE_CALL, body: undefined }, { call: USE_CALL, body: undefined }]);
  assert.equal(body.ok, true);
  assert.equal(body.projectId, 'project-1');
  assert.equal(body.projectName, 'Project One');
  assert.equal(body.database, 'app_staging');
  assert.equal(body.previousDatabase, 'app_main');

  const odd = await callStagingDatabase({ confirm: true }, {
    create: stagingCreated,
    use: () => Response.json({ success: true, database: { database_name: 'postgres://db-7.internal.example/x' }, previousDatabase: { database_name: 'db-7.internal.example' } }),
    handoff: () => 'drop',
  });
  assert.equal(odd.body.ok, true, 'a missing project name does not block the change');
  assert.equal(odd.body.previousDatabase, undefined, 'a value that is not a bare name is dropped');
});

test('project_staging_database continues only when the conflict says staging is already there', async () => {
  for (const payload of [
    { error: 'This project already has staging.' },
    { message: 'This project already has staging.', code: 'conflict' },
    { error: { message: 'This project already has a second database environment.' } },
  ]) {
    const { body, posts } = await callStagingDatabase({ confirm: true }, { create: upstreamError(409, payload), use: stagingUsed });
    assert.deepEqual(posts.map(post => post.call), [CREATE_CALL, USE_CALL], JSON.stringify(payload));
    assert.equal(body.ok, true);
  }

  for (const [status, payload] of [
    [409, { error: 'Another change is running on db-7.internal.example.' }],
    [409, { error: 'This project has no staging.' }],
    [400, { error: 'This project already has staging.' }],
    [423, { message: 'Locked: upgrade in progress' }],
    [502, { error: 'db-7.internal.example refused staging_owner_role' }],
    [503, { code: 'unavailable' }],
  ] as const) {
    const { result, body, posts } = await callStagingDatabase({ confirm: true }, { create: upstreamError(status, payload) });
    assert.equal(result.isError, true);
    assert.deepEqual(posts.map(post => post.call), [CREATE_CALL], `${status} stops before the switch`);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'staging_database_not_created', String(status));
  }

  const forbidden = await callStagingDatabase({ confirm: true }, { create: upstreamError(403, { error: 'db-7.internal.example' }) });
  assert.equal(forbidden.body.error, 'forbidden');
  assert.equal((forbidden.body.action as { type: string }).type, 'review_project_access');
  assert.equal(forbidden.posts.length, 1);
});

test('project_staging_database explains a half-finished change and how to finish it', async () => {
  for (const [status, payload] of [
    [409, { error: 'Another change is running.' }],
    [403, { error: 'forbidden' }],
    [503, { error: 'db-7.internal.example' }],
  ] as const) {
    const { result, body } = await callStagingDatabase({ confirm: true }, { create: stagingCreated, use: upstreamError(status, payload) });
    assert.equal(result.isError, true);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'staging_database_not_switched');
    assert.match(String(body.message), /staging database exists, but the app is still on its old database/);
    assert.match((body.nextSteps as string[]).join(' '), /finish the switch/);
    assert.deepEqual(body.confirmCall, CONFIRM_CALL);
  }

  const repeated = await callStagingDatabase({ confirm: true }, {
    create: upstreamError(409, { error: 'This project already has staging.' }),
    use: upstreamError(409, { error: 'Another change is running.' }),
  });
  assert.match(String(repeated.body.message), /this call did not switch the app/);
  assert.doesNotMatch(String(repeated.body.message), /still on its old database/, 'an earlier call may have switched it');
});

test('project_staging_database never claims a result it did not see', async () => {
  const proxyPage = () => new Response('<html>504 db-7.internal.example</html>', { status: 504 });
  const short = { publicMcpStagingDatabaseTimeoutMs: 100 };
  for (const unseen of [() => 'hang', () => 'drop', proxyPage, () => new Response('<html></html>', { status: 502 }), () => Response.json({})] as Array<() => StagingReply>) {
    const first = await callStagingDatabase({ confirm: true }, { create: unseen }, short);
    assert.equal(first.body.error, 'staging_database_result_unknown');
    assert.equal('ok' in first.body, false);
    assert.match(String(first.body.message), /not known whether the staging database was created/);
    assert.match((first.body.nextSteps as string[]).join(' '), /is safe/);
    assert.deepEqual(first.posts.map(post => post.call), [CREATE_CALL]);

    const second = await callStagingDatabase({ confirm: true }, { create: stagingCreated, use: unseen }, short);
    assert.equal(second.body.error, 'staging_database_result_unknown');
    assert.equal('ok' in second.body, false);
    assert.match(String(second.body.message), /staging database exists.*not known whether the app has switched/);
    assert.match((second.body.nextSteps as string[]).join(' '), /is safe/);
  }
});

test('only the staging database writes get the longer timeout', async () => {
  const { body } = await callStagingDatabase(
    { confirm: true },
    { create: stagingCreated, use: stagingUsed, delayMs: 300 },
    { publicMcpPlatformTimeoutMs: 100, publicMcpStagingDatabaseTimeoutMs: 5_000 },
  );
  assert.equal(body.ok, true, 'both slow writes finish');
  assert.equal(body.projectName, undefined, 'the equally slow read is cut off by the normal timeout');
});

test('project_staging_database needs a signed-in user and works through spala_app_build', async () => {
  const anonymous = createSpalaPublicMcpServer(config, undefined, {});
  const client = new Client({ name: 'mcp-test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await anonymous.connect(serverTransport);
  await client.connect(clientTransport);
  const refused = await client.callTool({ name: 'project_staging_database', arguments: { projectId: 'project-1', confirm: true } });
  assert.equal(refused.isError, true);
  assert.equal(resultJson(refused).error, 'authentication_required');
  await client.close();
  await anonymous.close();

  const calls: string[] = [];
  const { gateway } = gatewayHarness();
  const api = apiStub({
    async createStagingDatabase(projectId) { calls.push(`create ${projectId}`); return { existed: false, database: 'app_staging' }; },
    async useStagingDatabase(projectId) { calls.push(`use ${projectId}`); return { database: 'app_staging', previousDatabase: 'app_main' }; },
  });
  await withConnectorClient(api, gateway, async connector => {
    const build = async (args: Record<string, unknown>) => resultJson(await connector.callTool({ name: 'spala_app_build', arguments: { tool: 'project_staging_database', ...args } }));
    const preview = await build({ projectId: 'project-1' });
    assert.equal(preview.preview, true);
    assert.deepEqual(calls, []);
    const confirmCall = preview.confirmCall as { tool: string; arguments: Record<string, unknown> };
    assert.equal(confirmCall.tool, 'spala_app_build');
    assert.equal((await build({ projectId: 'project-2', arguments: { projectId: 'project-1', confirm: true } })).error, 'invalid_arguments');
    assert.deepEqual(calls, []);
    assert.equal(resultJson(await connector.callTool({ name: confirmCall.tool, arguments: confirmCall.arguments })).ok, true);
    assert.deepEqual(calls, ['create project-1', 'use project-1']);
  });
});

test('project_staging_database telemetry holds outcomes only', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'spala-staging-telemetry-'));
  try {
    configureTelemetry(join(directory, 'state'));
    await callStagingDatabase({}, {});
    await callStagingDatabase({ confirm: true }, { create: stagingCreated, use: stagingUsed });
    await callStagingDatabase({ confirm: true }, { create: stagingCreated, use: upstreamError(503, { error: 'db-7.internal.example' }) });
    await callStagingDatabase({ confirm: true }, { create: () => 'drop' });
    await drainTelemetry();
    const state = join(directory, 'state');
    const lines = readdirSync(state).filter(name => name.startsWith('events-'))
      .flatMap(name => readFileSync(join(state, name), 'utf8').trim().split('\n'));
    const events = lines.map(line => JSON.parse(line) as Record<string, unknown>).filter(entry => entry.event === 'project_staging_database');
    assert.deepEqual(events.map(({ ok, outcome }) => ({ ok, outcome })), [
      { ok: true, outcome: 'preview' },
      { ok: true, outcome: 'switched' },
      { ok: false, outcome: 'not_switched' },
      { ok: undefined, outcome: 'unknown' },
    ]);
    assert.doesNotMatch(lines.join('\n'), /app_staging|app_main|project-1|db-7|staging_owner_role/);
  } finally {
    configureTelemetry(null);
    rmSync(directory, { recursive: true, force: true });
  }
});

// ---- ChatGPT and Codex plugin surface ----

async function withOpenAiClient<T>(api: SpalaApiClient, gateway: ProjectGateway, run: (client: Client) => Promise<T>): Promise<T> {
  const server = createOpenAiMcpServer(config, api, { verifiedPrincipal: principal, projectGateway: gateway });
  const client = new Client({ name: 'chatgpt', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    await client.listTools(); // makes the client validate results against the output schemas
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

test('OpenAI project tools run one fixed project operation each with server-chosen options', async () => {
  const { api, calls } = gatewayHarness();
  const names = ['project_get_state', 'builder_get_step_script_history', 'builder_preview_step_script', 'builder_apply_step_script',
    'builder_get_write_operation', 'builder_continue_write_operation', 'project_validate', 'project_run_endpoint', 'data_list'];
  const forwarded: Array<{ name: string; args: Record<string, unknown> }> = [];
  const gateway = new ProjectGateway({
    connector: async () => ({
      async listTools() { return names.map(name => ({ name })); },
      async callTool(name, args) {
        forwarded.push({ name, args });
        return { content: [{ type: 'text', text: JSON.stringify({ hint: 'then builder_apply_step_script' }) }] };
      },
      async close() {},
    }),
  });
  const operationId = '7d2f0a1e-3c55-4b7e-9a55-0b8d6f1c2e11';
  await withOpenAiClient(api, gateway, async client => {
    const call = async (name: string, args: Record<string, unknown>) =>
      resultJson(await client.callTool({ name, arguments: { projectId: 'project-1', ...args } }));
    assert.deepEqual(await call('app_overview', {}), { data: { hint: 'then app_apply_changes' } });
    await call('app_get_source', { resourceType: 'model', resourceId: 'm1' });
    await call('app_preview_changes', { script: 'MODEL notes' });
    await call('app_apply_changes', { script: 'MODEL notes', publish: false });
    await call('app_check_write', { operationId });
    await call('app_continue_changes', { operationId, action: 'publish' });
    await call('app_validate', {});
    await call('app_test_endpoint', { endpointId: 'e1', inputs: { a: 1 } });
    // Stored records are the user's text and are passed on unchanged.
    assert.deepEqual(await call('app_list_records', { model: 'notes' }), { data: { hint: 'then builder_apply_step_script' } });
  });
  assert.deepEqual(forwarded.map(entry => entry.name), names);
  assert.equal(forwarded[2]!.args['captureProjectMemory'], false, 'a preview saves nothing');
  assert.deepEqual(forwarded[3]!.args, { script: 'MODEL notes', apply: true, upsert: true, validate: true, publish: false, partial: true, responseMode: 'compact' });
  assert.ok(calls.some(call => call.kind === 'prepare'));
});

test('OpenAI save results name the one call that finishes a stopped save', async () => {
  const { api } = gatewayHarness();
  const operationId = '7d2f0a1e-3c55-4b7e-9a55-0b8d6f1c2e11';
  let answer: Record<string, unknown> = {};
  const gateway = new ProjectGateway({
    connector: async () => ({
      async listTools() { return [{ name: 'builder_apply_step_script' }]; },
      async callTool() { return { content: [{ type: 'text', text: JSON.stringify(answer) }] }; },
      async close() {},
    }),
  });
  await withOpenAiClient(api, gateway, async client => {
    const next = async (nextCall?: unknown) => {
      answer = { status: 'any', ...(nextCall ? { nextCall } : {}) };
      const result = await client.callTool({ name: 'app_apply_changes', arguments: { projectId: 'project-1', script: 'MODEL notes' } });
      return resultJson(result).next as string | undefined;
    };
    const continueWith = (args: Record<string, unknown>) => next({ tool: 'builder_continue_write_operation', args: { operationId, ...args } });
    const review = await continueWith({ action: 'accept_repairs', acceptedRepairFingerprint: 'abc123' });
    assert.match(review!, /app_continue_changes/);
    assert.match(review!, /"action":"accept_repairs","acceptedRepairFingerprint":"abc123"/);
    assert.match(review!, new RegExp(operationId));
    const draft = await continueWith({ action: 'publish' });
    assert.match(draft!, /not live yet.*app_continue_changes.*"action":"publish"/);
    assert.equal(await continueWith({ action: 'abandon' }), undefined);
    assert.equal(await next({ tool: 'builder_get_write_operation', args: { operationId } }), undefined);
    assert.equal(await next(), undefined);
  });
});

test('OpenAI help returns the Step Script format without an account', async () => {
  const { api, gateway } = gatewayHarness();
  await withOpenAiClient(api, gateway, async client => {
    const guide = (resultJson(await client.callTool({ name: 'spala_help', arguments: {} })).data as { stepScriptGuide: string }).stepScriptGuide;
    for (const part of ['MODEL ', 'FIELD ', 'ENDPOINT GET ', 'RESOURCE_SEMANTICS {', 'TRANSACTION', 'SCHEDULE ']) assert.ok(guide.includes(part), part);
    // A result named like its model is returned as plain text, so no example may do that.
    const models = new Set([...guide.matchAll(/^(?:MODEL|FIND_MANY|FIND_ONE) (\w+)/gm)].map(match => match[1]));
    for (const [, name] of guide.matchAll(/^RETURN (\w+)$/gm)) assert.ok(!models.has(name), `RETURN ${name}`);
  });
});

test('OpenAI website publishing returns the public link', async () => {
  const { api, gateway } = gatewayHarness();
  await withOpenAiClient(api, gateway, async client => {
    const body = resultJson(await client.callTool({ name: 'app_publish_website', arguments: { projectId: 'project-1', files: [{ path: 'index.html', content: '<h1>Hi</h1>' }] } }));
    assert.equal((body.data as { url: string }).url, 'https://project-one.example/');
  });
  const appUrl = 'https://project-one.organization-one.spala.app';
  api.listProjects = async () => ({ organization: principal.organizations[0]!, projects: [{ ...project, id: 'project-1', appUrl }] });
  await withOpenAiClient(api, gateway, async client => {
    const body = resultJson(await client.callTool({ name: 'app_publish_website', arguments: { projectId: 'project-1', files: [{ path: 'index.html', content: '<h1>Hi</h1>' }] } }));
    assert.equal((body.data as { url: string }).url, `${appUrl}/`);
    const listed = resultJson(await client.callTool({ name: 'project_list', arguments: {} }));
    assert.equal((listed.data as { projects: Array<{ appUrl?: string }> }).projects[0]!.appUrl, appUrl);
  });
});

test('OpenAI account results leave out profile details, billing links and coding-agent steps', async () => {
  const { gateway } = gatewayHarness();
  await withOpenAiClient(apiStub(), gateway, async client => {
    const texts = [];
    for (const [name, args] of [['spala_start', {}], ['project_list', {}], ['project_create', { name: 'Notes' }], ['account_setup', { companyName: 'Acme' }]] as const) {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError, `${name}: ${resultText(result)}`);
      texts.push(resultText(result));
    }
    assert.doesNotMatch(texts.join('\n'), /user@example\.test|billing|pricing|installer|handoff|project_connect|coding agent|mcpUrl/i);
  });

  for (const code of ['project_limit_reached', 'payment_required']) {
    const limited = apiStub({
      async createProject() { throw new SpalaApiError({ category: 'payment_required', message: 'Project limit reached', status: 402, code, checkoutUrl: 'https://spala.ai/checkout' }); },
    });
    await withOpenAiClient(limited, gateway, async client => {
      const result = await client.callTool({ name: 'project_create', arguments: { name: 'Notes' } });
      assert.equal(result.isError, true);
      assert.equal(resultJson(result).error, 'plan_limit_reached');
      assert.doesNotMatch(resultText(result), /https?:|billing|payment|upgrade/i);
    });
  }
});
