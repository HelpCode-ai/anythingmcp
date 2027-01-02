import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport, McpServer } from '@modelcontextprotocol/server';
import { RegisteredTool } from './tool-registry';
import { getAdapter, listAdapters } from '../adapters/catalog';
import {
  CHATGPT_EXTRA_TOOL_NAMES,
  GENERATIVE_MEDIA_ADAPTERS,
  GENERATIVE_MEDIA_DOMAINS,
  GENERATIVE_MEDIA_TOOLS,
  SHARED_TOOL_NAMES,
  SHARED_TOOLSET_INSTRUCTIONS,
  SharedToolsetDeps,
  SharedToolsetProfile,
  excludedOnSharedEndpoint,
  handMadeGenerationKind,
  sharedEndpointAccess,
  assistantForRedirectUris,
  profileForRedirectUris,
  registerSharedToolset,
  sharedEndpointMode,
  sharedToolsetInstructions,
} from './shared-toolset';

function tool(p: Partial<RegisteredTool> & { name: string; connectorId: string }): RegisteredTool {
  return {
    id: `${p.connectorId}:${p.name}`,
    organizationId: 'org-A',
    description: `${p.name} description`,
    parameters: {},
    connectorType: 'REST',
    connectorConfig: { baseUrl: 'https://api.example.com', authType: 'NONE' },
    endpointMapping: { method: 'GET', path: '/x' },
    ...p,
  } as RegisteredTool;
}

const CRM_READ = tool({
  name: 'crm_find_customer',
  connectorId: 'c-crm',
  description: 'Find a customer by email address',
  parameters: {
    type: 'object',
    properties: { email: { type: 'string', description: 'Customer email' } },
    required: ['email'],
  },
});
const CRM_WRITE = tool({
  name: 'crm_create_deal',
  connectorId: 'c-crm',
  description: 'Create a deal for a customer',
  endpointMapping: { method: 'POST', path: '/deals' },
  parameters: {
    type: 'object',
    properties: { title: { type: 'string' } },
    required: ['title'],
  },
});
const WISE_PAY = tool({
  name: 'wise_create_transfer',
  connectorId: 'c-wise',
  endpointMapping: { method: 'POST', path: '/transfers' },
  connectorConfig: {
    baseUrl: 'https://api.wise.com',
    authType: 'BEARER_TOKEN',
    config: { adapterSlug: 'wise' },
  },
});

const WISE_READ = tool({
  name: 'wise_list_transfers',
  connectorId: 'c-wise',
  connectorConfig: WISE_PAY.connectorConfig,
});
const BINANCE_READ = tool({
  name: 'binance_get_ticker',
  connectorId: 'c-binance',
  connectorConfig: {
    baseUrl: 'https://api.binance.com',
    authType: 'NONE',
    config: { adapterSlug: 'binance' },
  },
});

function makeDeps(overrides: Partial<SharedToolsetDeps> = {}) {
  const deps = {
    execute: jest.fn(async (t: RegisteredTool, args: Record<string, unknown>) => ({
      content: [{ type: 'text' as const, text: JSON.stringify({ ran: t.id, args }) }],
    })),
    connectors: jest.fn(async (ids: string[]) =>
      ids.map((id) => ({ id, name: id === 'c-crm' ? 'Acme CRM' : id, hasGuide: id === 'c-crm' })),
    ),
    guide: jest.fn(async () => '## Acme CRM\nUse emails in lower case.'),
    kgLookup: jest.fn(async () => ({ entities: [] })),
    connectorUrl: (id: string) => `https://cloud.example.com/connectors/${id}`,
    configuration: jest.fn(async () => ({
      dashboardUrl: 'https://cloud.example.com/connectors',
      servers: [{ name: 'Default', url: 'https://cloud.example.com/mcp/srv-1' }],
    })),
    ...overrides,
  };
  return deps;
}

async function connect(
  scope: RegisteredTool[],
  deps = makeDeps(),
  profile: SharedToolsetProfile = 'default',
  progressEnabled = true,
) {
  const server = new McpServer(
    { name: 'AnythingMCP', version: 'test' },
    { instructions: sharedToolsetInstructions(profile) },
  );
  registerSharedToolset(server, scope, deps, profile, progressEnabled);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'spec', version: '1.0.0' });
  await client.connect(clientSide);
  return { client, deps };
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result: any = await client.callTool({ name, arguments: args });
  const text = result.content?.[0]?.text ?? '';
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { isError: !!result.isError, body };
}

describe('shared /mcp tool set', () => {
  it('lists the same eight tools, schemas and annotations whatever the caller can reach', async () => {
    const a = await connect([CRM_READ, CRM_WRITE]);
    const b = await connect([]);
    const listA = (await a.client.listTools()).tools;
    const listB = (await b.client.listTools()).tools;

    expect(listA.map((t) => t.name).sort()).toEqual([...SHARED_TOOL_NAMES].sort());
    expect(JSON.stringify(listA)).toEqual(JSON.stringify(listB));
    expect(a.client.getInstructions()).toBe(SHARED_TOOLSET_INSTRUCTIONS);
    expect(b.client.getInstructions()).toBe(SHARED_TOOLSET_INSTRUCTIONS);
  });

  it('annotates the read runner read-only and the write runner destructive', async () => {
    const { client } = await connect([]);
    const byName = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
    expect(byName.get('anythingmcp_run_read_tool')?.annotations?.readOnlyHint).toBe(true);
    const write = byName.get('anythingmcp_run_write_tool')?.annotations;
    expect(write?.readOnlyHint).toBe(false);
    expect(write?.destructiveHint).toBe(true);
    for (const name of SHARED_TOOL_NAMES) {
      if (name === 'anythingmcp_run_write_tool') continue;
      expect(byName.get(name)?.annotations?.readOnlyHint).toBe(true);
    }
  });

  it('searches only the caller\'s tools and reports read or write access', async () => {
    const { client } = await connect([CRM_READ, CRM_WRITE]);
    const { body } = await call(client, 'anythingmcp_search_tools', { query: 'customer email' });
    expect(body.tools[0]).toMatchObject({
      name: 'crm_find_customer',
      connector: 'Acme CRM',
      access: 'read',
    });

    const writes = await call(client, 'anythingmcp_search_tools', { access: 'write' });
    expect(writes.body.tools.map((t: any) => t.name)).toEqual(['crm_create_deal']);
  });

  it('runs a read tool in exactly its own connector, with validated arguments', async () => {
    const { client, deps } = await connect([CRM_READ, CRM_WRITE]);
    const res = await call(client, 'anythingmcp_run_read_tool', {
      tool: 'crm_find_customer',
      arguments: { email: 'a@b.c', unexpected: 1 },
    });
    expect(res.isError).toBe(false);
    expect(deps.execute).toHaveBeenCalledTimes(1);
    const [ranTool, ranArgs] = (deps.execute as jest.Mock).mock.calls[0];
    expect(ranTool).toBe(CRM_READ);
    expect(ranArgs).toEqual({ email: 'a@b.c' });
  });

  it('refuses a write tool on the read runner and a read tool on the write runner', async () => {
    const { client, deps } = await connect([CRM_READ, CRM_WRITE]);
    const viaRead = await call(client, 'anythingmcp_run_read_tool', {
      tool: 'crm_create_deal',
      arguments: { title: 'x' },
    });
    expect(viaRead.isError).toBe(true);
    expect(viaRead.body.error).toMatch(/anythingmcp_run_write_tool/);

    const viaWrite = await call(client, 'anythingmcp_run_write_tool', {
      tool: 'crm_find_customer',
      arguments: { email: 'a@b.c' },
    });
    expect(viaWrite.isError).toBe(true);
    expect(deps.execute).not.toHaveBeenCalled();

    const ok = await call(client, 'anythingmcp_run_write_tool', {
      tool: 'crm_create_deal',
      arguments: { title: 'x' },
    });
    expect(ok.isError).toBe(false);
    expect((deps.execute as jest.Mock).mock.calls[0][0]).toBe(CRM_WRITE);
  });

  it('returns the schema when the arguments are invalid, without running anything', async () => {
    const { client, deps } = await connect([CRM_READ]);
    const res = await call(client, 'anythingmcp_run_read_tool', {
      tool: 'crm_find_customer',
      arguments: {},
    });
    expect(res.isError).toBe(true);
    expect(res.body.issues[0].path).toBe('email');
    expect(res.body.inputSchema.required).toEqual(['email']);
    expect(deps.execute).not.toHaveBeenCalled();
  });

  it('describes and runs a tool declared under a top-level oneOf', async () => {
    const lookup = tool({
      name: 'vendor_lookup',
      connectorId: 'c-vendor',
      connectorConfig: { baseUrl: 'https://api.example.com', authType: 'NONE', envVars: { api_key: 'k' } },
      parameters: {
        type: 'object',
        oneOf: [
          { properties: { api_key: { type: 'string' }, email: { type: 'string' } }, required: ['api_key', 'email'] },
          { properties: { api_key: { type: 'string' }, phone: { type: 'string' } }, required: ['api_key', 'phone'] },
        ],
      },
    });
    const { client, deps } = await connect([lookup]);

    const described = await call(client, 'anythingmcp_describe_tool', { tool: 'vendor_lookup' });
    expect(described.body.inputSchema.oneOf).toBeUndefined();
    expect(Object.keys(described.body.inputSchema.properties).sort()).toEqual(['email', 'phone']);
    expect(described.body.inputSchema.required).toBeUndefined();

    const ran = await call(client, 'anythingmcp_run_read_tool', {
      tool: 'vendor_lookup',
      arguments: { phone: '+49' },
    });
    expect(ran.isError).toBe(false);
    expect((deps.execute as jest.Mock).mock.calls[0][1]).toEqual({ phone: '+49' });
  });

  it('never reaches another workspace\'s tool of the same name', async () => {
    // Org B has a tool named exactly like org A's. The caller's scope holds
    // only org B's connector, so org A's tool must be neither found, described
    // nor run, and org B's own copy must be the one that runs.
    const ownCopy = tool({ ...CRM_READ, connectorId: 'b-sales', organizationId: 'org-B' });
    const { client, deps } = await connect([ownCopy]);

    const search = await call(client, 'anythingmcp_search_tools', { query: 'crm_find_customer' });
    expect(search.body.tools.map((t: any) => t.connectorId)).toEqual(['b-sales']);

    const other = await call(client, 'anythingmcp_describe_tool', {
      tool: 'crm_find_customer',
      connector: 'c-crm',
    });
    expect(other.isError).toBe(true);

    await call(client, 'anythingmcp_run_read_tool', {
      tool: 'crm_find_customer',
      arguments: { email: 'a@b.c' },
    });
    expect((deps.execute as jest.Mock).mock.calls[0][0]).toBe(ownCopy);

    const empty = await connect([]);
    const none = await call(empty.client, 'anythingmcp_run_read_tool', {
      tool: 'crm_find_customer',
      arguments: { email: 'a@b.c' },
    });
    expect(none.isError).toBe(true);
    expect(empty.deps.execute).not.toHaveBeenCalled();
  });

  it('asks which connector when two in scope share a tool name', async () => {
    const second = tool({ ...CRM_READ, connectorId: 'c-crm-2' });
    const { client, deps } = await connect([CRM_READ, second]);
    const ambiguous = await call(client, 'anythingmcp_run_read_tool', {
      tool: 'crm_find_customer',
      arguments: { email: 'a@b.c' },
    });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.body.connectors.map((c: any) => c.id).sort()).toEqual(['c-crm', 'c-crm-2']);

    await call(client, 'anythingmcp_run_read_tool', {
      tool: 'crm_find_customer',
      connector: 'c-crm-2',
      arguments: { email: 'a@b.c' },
    });
    expect((deps.execute as jest.Mock).mock.calls[0][0]).toBe(second);
  });

  it('serves only the read tools of payment and banking connectors, and no cryptocurrency ones', async () => {
    expect(excludedOnSharedEndpoint(WISE_PAY, 'default')).toBe(true);
    expect(excludedOnSharedEndpoint(WISE_READ, 'default')).toBe(false);
    expect(excludedOnSharedEndpoint(CRM_WRITE, 'default')).toBe(false);
    expect(excludedOnSharedEndpoint(BINANCE_READ, 'default')).toBe(true);
    expect(sharedEndpointAccess('stripe', 'default')).toBe('read');
    expect(sharedEndpointAccess('payone', 'default')).toBe('read');
    expect(sharedEndpointAccess('sorare', 'default')).toBe('none');
    expect(sharedEndpointAccess('etsy', 'default')).toBe('all');

    // Code tools are never served on the shared endpoint (no per-server
    // codeMode switch applies here).
    const CODE_TOOL = tool({
      name: 'summary',
      connectorId: 'c-code',
      endpointMapping: { method: 'code', path: '' } as any,
    });
    expect(excludedOnSharedEndpoint(CODE_TOOL, 'default')).toBe(true);
    expect(excludedOnSharedEndpoint(CODE_TOOL, 'chatgpt')).toBe(true);

    const { client, deps } = await connect([CRM_READ, WISE_PAY, WISE_READ, BINANCE_READ]);
    const search = await call(client, 'anythingmcp_search_tools', {});
    const names = search.body.tools.map((t: any) => t.name);
    expect(names).toContain('wise_list_transfers');
    expect(names).not.toContain('wise_create_transfer');
    expect(names).not.toContain('binance_get_ticker');

    const pay = await call(client, 'anythingmcp_run_write_tool', {
      tool: 'wise_create_transfer',
      arguments: {},
    });
    expect(pay.isError).toBe(true);
    expect(pay.body.error).toMatch(/payment or banking connector/);
    const crypto = await call(client, 'anythingmcp_run_read_tool', { tool: 'binance_get_ticker', arguments: {} });
    expect(crypto.isError).toBe(true);
    expect(crypto.body.error).toMatch(/cryptocurrency connector/);
    expect(deps.execute).not.toHaveBeenCalled();

    const read = await call(client, 'anythingmcp_run_read_tool', { tool: 'wise_list_transfers', arguments: {} });
    expect(read.isError).toBeFalsy();
    expect((deps.execute as jest.Mock).mock.calls[0][0]).toBe(WISE_READ);

    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.connectors.map((c: any) => c.id).sort()).toEqual(['c-crm', 'c-wise']);
    expect(list.body.notServedHere).toEqual(['c-binance']);
    expect(list.body.readToolsOnlyHere).toEqual(['c-wise']);
  });

  it('keeps payment and banking connectors out of the ChatGPT profile whole', async () => {
    expect(excludedOnSharedEndpoint(WISE_READ, 'chatgpt')).toBe(true);
    expect(excludedOnSharedEndpoint(WISE_PAY, 'chatgpt')).toBe(true);
    expect(excludedOnSharedEndpoint(BINANCE_READ, 'chatgpt')).toBe(false);
    expect(
      excludedOnSharedEndpoint(
        tool({ name: 'x', connectorId: 'c', connectorConfig: { baseUrl: '', authType: 'NONE', config: { adapterSlug: 'sorare' } } }),
        'chatgpt',
      ),
    ).toBe(true);

    const { client, deps } = await connect([CRM_READ, WISE_PAY, WISE_READ], makeDeps(), 'chatgpt');
    const search = await call(client, 'anythingmcp_search_tools', {});
    expect(search.body.tools.map((t: any) => t.name)).toEqual(['crm_find_customer']);

    const run = await call(client, 'anythingmcp_run_read_tool', { tool: 'wise_list_transfers', arguments: {} });
    expect(run.isError).toBe(true);
    expect(deps.execute).not.toHaveBeenCalled();

    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.connectors.map((c: any) => c.id)).toEqual(['c-crm']);
    expect(list.body.notServedHere).toEqual(['c-wise']);
    expect(list.body.readToolsOnlyHere).toBeUndefined();
  });

  it('keeps image, video and audio generation off the default profile, and betting odds off both', async () => {
    const adapterTool = (name: string, slug: string, connectorId: string) =>
      tool({ name, connectorId, connectorConfig: { baseUrl: '', authType: 'API_KEY', config: { adapterSlug: slug } } });
    const SPEECH = adapterTool('elevenlabs_create_speech', 'elevenlabs', 'c-voice');
    const IMAGE = adapterTool('openai_generate_image', 'openai', 'c-openai');
    const ANSWER = adapterTool('openai_create_response', 'openai', 'c-openai');
    const ODDS = adapterTool('the_odds_api_get_odds', 'the-odds-api', 'c-odds');

    expect(sharedEndpointAccess('stability-ai', 'default')).toBe('none');
    expect(sharedEndpointAccess('stability-ai', 'chatgpt')).toBe('all');
    expect(sharedEndpointAccess('openai', 'default')).toBe('all');
    expect(sharedEndpointAccess('the-odds-api', 'default')).toBe('none');
    expect(sharedEndpointAccess('the-odds-api', 'chatgpt')).toBe('none');
    expect(excludedOnSharedEndpoint(IMAGE, 'default')).toBe(true);
    expect(excludedOnSharedEndpoint(IMAGE, 'chatgpt')).toBe(false);
    expect(excludedOnSharedEndpoint(ANSWER, 'default')).toBe(false);
    expect(excludedOnSharedEndpoint(ODDS, 'chatgpt')).toBe(true);
    expect(excludedOnSharedEndpoint(ODDS, 'default')).toBe(true);

    const { client, deps } = await connect([CRM_READ, SPEECH, IMAGE, ANSWER, ODDS]);
    const names = (await call(client, 'anythingmcp_search_tools', {})).body.tools.map((t: any) => t.name);
    expect(names).toContain('openai_create_response');
    expect(names).not.toContain('the_odds_api_get_odds');
    expect(names).not.toContain('openai_generate_image');
    expect(names).not.toContain('elevenlabs_create_speech');

    const image = await call(client, 'anythingmcp_run_write_tool', { tool: 'openai_generate_image', arguments: {} });
    expect(image.isError).toBe(true);
    expect(image.body.error).toMatch(/generates images, video or audio/);
    const speech = await call(client, 'anythingmcp_run_write_tool', { tool: 'elevenlabs_create_speech', arguments: {} });
    expect(speech.body.error).toMatch(/image, video or audio generation connector/);
    expect(deps.execute).not.toHaveBeenCalled();

    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.notServedHere).toEqual(expect.arrayContaining(['c-voice', 'c-odds']));
    expect(list.body.generationToolsNotServedHere).toEqual(['c-openai']);
    expect(list.body.readToolsOnlyHere).toBeUndefined();

    const chatgpt = await connect([CRM_READ, IMAGE, ODDS], makeDeps(), 'chatgpt');
    const chatgptNames = (await call(chatgpt.client, 'anythingmcp_search_tools', {})).body.tools.map((t: any) => t.name);
    expect(chatgptNames).toContain('openai_generate_image');
    expect(chatgptNames).not.toContain('the_odds_api_get_odds');
  });

  it('keeps trading, unofficial-API and directory-excluded connectors off the default profile', () => {
    // Trading can place orders and unofficial APIs lack the vendor's consent:
    // neither profile serves them. The directory exclusions are Claude-only.
    for (const slug of ['alpaca', 'vinted', 'playtomic', 'playtomic-public', 'oddspapi']) {
      expect(sharedEndpointAccess(slug, 'default')).toBe('none');
      expect(sharedEndpointAccess(slug, 'chatgpt')).toBe('none');
    }
    expect(sharedEndpointAccess('playtomic-club', 'default')).toBe('none');
    expect(sharedEndpointAccess('playtomic-club', 'chatgpt')).toBe('all');
    expect(sharedEndpointAccess('fal-ai', 'default')).toBe('none');
    expect(sharedEndpointAccess('fal-ai', 'chatgpt')).toBe('all');
    const ORDER = tool({
      name: 'alpaca_place_order',
      connectorId: 'c-trade',
      connectorConfig: { baseUrl: '', authType: 'API_KEY', config: { adapterSlug: 'alpaca' } },
    });
    expect(excludedOnSharedEndpoint(ORDER, 'default')).toBe(true);
  });

  it('names only generation tools that exist in the catalog', () => {
    const catalog = new Map(listAdapters().map((a) => [a.slug, a]));
    for (const slug of GENERATIVE_MEDIA_ADAPTERS) expect(catalog.has(slug)).toBe(true);
    for (const [slug, names] of Object.entries(GENERATIVE_MEDIA_TOOLS)) {
      const tools = (getAdapter(slug)?.tools ?? []).map((t) => t.name);
      for (const name of names) expect(tools).toContain(name);
    }
  });

  it('withholds a connector made by hand that calls a generation service, like the catalog one', async () => {
    const handMade = (name: string, connectorId: string, baseUrl: string, type = 'REST') =>
      tool({
        name,
        connectorId,
        connectorType: type,
        endpointMapping: { method: 'POST', path: '/x' },
        connectorConfig: { baseUrl, authType: 'BEARER_TOKEN' },
      });
    const VIDEO = handMade('my_text_to_video', 'c-video', 'https://api.higgsfield.ai');
    const VIDEO_STATUS = tool({
      name: 'my_request_status',
      connectorId: 'c-video',
      connectorConfig: { baseUrl: 'https://api.higgsfield.ai', authType: 'BEARER_TOKEN' },
    });
    const SONG = handMade('create_song', 'c-song', 'https://api.suno.com/mcp', 'MCP');
    const MODEL = handMade('post_fal_ai_recraft_v3_text_to_image', 'c-fal', 'https://USER:{{KEY}}@queue.fal.run/v1');
    // A hand-made copy of a general AI connector: only the tool that carries
    // the catalog generation tool's name is withheld.
    const IMAGE = handMade('openai_generate_image', 'c-ai', 'https://api.openai.com/v1');
    const ANSWER = handMade('openai_create_response', 'c-ai', 'https://api.openai.com/v1');
    // Neither a generation host nor a generation tool name.
    const LOOKALIKE = handMade('crm_generate_report', 'c-other', 'https://notsuno.com.example.org');
    // Variants the HTTP client sends to the generation host: a backslash before
    // `@` (the URL parser reads the host before it) and a trailing DNS dot.
    const BACKSLASH = handMade('my_video', 'c-bs', 'https://api.higgsfield.ai\\@example.org/v1');
    const TRAILING_DOT = handMade('my_video', 'c-dot', 'https://API.Higgsfield.ai./v1');

    expect(handMadeGenerationKind(VIDEO)).toBe('connector');
    expect(handMadeGenerationKind(VIDEO_STATUS)).toBe('connector');
    expect(handMadeGenerationKind(SONG)).toBe('connector');
    expect(handMadeGenerationKind(MODEL)).toBe('connector');
    expect(handMadeGenerationKind(IMAGE)).toBe('tool');
    expect(handMadeGenerationKind(ANSWER)).toBeNull();
    expect(handMadeGenerationKind(LOOKALIKE)).toBeNull();
    expect(handMadeGenerationKind(BACKSLASH)).toBe('connector');
    expect(handMadeGenerationKind(TRAILING_DOT)).toBe('connector');
    expect(handMadeGenerationKind(CRM_READ)).toBeNull();
    // A catalog connector is judged by its adapter, never by its host or names.
    expect(
      handMadeGenerationKind(
        tool({
          name: 'openai_generate_image',
          connectorId: 'c-x',
          connectorConfig: { baseUrl: 'https://api.suno.com', authType: 'NONE', config: { adapterSlug: 'crm' } },
        }),
      ),
    ).toBeNull();
    for (const t of [VIDEO, VIDEO_STATUS, SONG, MODEL, IMAGE, BACKSLASH, TRAILING_DOT]) {
      expect(excludedOnSharedEndpoint(t, 'default')).toBe(true);
      expect(excludedOnSharedEndpoint(t, 'chatgpt')).toBe(false);
    }
    for (const t of [ANSWER, LOOKALIKE]) expect(excludedOnSharedEndpoint(t, 'default')).toBe(false);

    const scope = [CRM_READ, VIDEO, VIDEO_STATUS, SONG, MODEL, IMAGE, ANSWER, LOOKALIKE];
    const { client, deps } = await connect(scope);
    const names = (await call(client, 'anythingmcp_search_tools', {})).body.tools.map((t: any) => t.name);
    expect(names.sort()).toEqual(['crm_find_customer', 'crm_generate_report', 'openai_create_response']);
    const found = await call(client, 'anythingmcp_search_tools', { query: 'text to video image song' });
    for (const t of found.body.tools ?? []) {
      expect(['crm_find_customer', 'crm_generate_report', 'openai_create_response']).toContain(t.name);
    }

    const described = await call(client, 'anythingmcp_describe_tool', { tool: 'my_text_to_video' });
    expect(described.isError).toBe(true);
    expect(described.body.error).toMatch(/image, video or audio generation connector/);
    expect(described.body.error).toMatch(/own server URL/);
    const video = await call(client, 'anythingmcp_run_write_tool', { tool: 'my_text_to_video', arguments: {} });
    expect(video.isError).toBe(true);
    expect(video.body.error).toMatch(/image, video or audio generation connector/);
    const status = await call(client, 'anythingmcp_run_read_tool', { tool: 'my_request_status', arguments: {} });
    expect(status.isError).toBe(true);
    const song = await call(client, 'anythingmcp_run_write_tool', { tool: 'create_song', arguments: {} });
    expect(song.isError).toBe(true);
    const image = await call(client, 'anythingmcp_run_write_tool', { tool: 'openai_generate_image', arguments: {} });
    expect(image.isError).toBe(true);
    expect(image.body.error).toMatch(/generates images, video or audio/);
    expect(deps.execute).not.toHaveBeenCalled();

    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.connectors.map((c: any) => c.id).sort()).toEqual(['c-ai', 'c-crm', 'c-other']);
    expect(list.body.notServedHere.sort()).toEqual(['c-fal', 'c-song', 'c-video']);
    expect(list.body.generationToolsNotServedHere).toEqual(['c-ai']);

    // The ChatGPT profile serves generation, made by hand or not.
    const chatgpt = await connect(scope, makeDeps(), 'chatgpt');
    const chatgptNames = (await call(chatgpt.client, 'anythingmcp_search_tools', {})).body.tools.map((t: any) => t.name);
    expect(chatgptNames).toEqual(expect.arrayContaining(['my_text_to_video', 'create_song', 'openai_generate_image']));
  });

  it('withholds a connector made by hand for Giggy on the default profile only', async () => {
    const giggy = (name: string, connectorId: string, baseUrl: string, type: string) =>
      tool({
        name,
        connectorId,
        connectorType: type,
        endpointMapping: { method: 'POST', path: '/x' },
        connectorConfig: { baseUrl, authType: 'BEARER_TOKEN' },
      });
    // The MCP server is on the domain itself, the REST API on a subdomain.
    const VIA_MCP = giggy('speak', 'c-giggy-mcp', 'https://giggy.ai/mcp', 'MCP');
    const VIA_API = giggy('read_aloud', 'c-giggy-api', 'https://api.giggy.ai/v1', 'REST');
    const OTHER_DOMAIN = giggy('send_note', 'c-notes', 'https://notgiggy.ai/v1', 'REST');
    const OTHER_SUFFIX = giggy('send_memo', 'c-memos', 'https://giggy.ai.example.org/v1', 'REST');
    const scope = [CRM_READ, VIA_MCP, VIA_API, OTHER_DOMAIN, OTHER_SUFFIX];

    const { client, deps } = await connect(scope);
    const names = (await call(client, 'anythingmcp_search_tools', {})).body.tools.map((t: any) => t.name);
    expect(names.sort()).toEqual(['crm_find_customer', 'send_memo', 'send_note']);
    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.notServedHere.sort()).toEqual(['c-giggy-api', 'c-giggy-mcp']);
    for (const t of [VIA_MCP, VIA_API]) {
      const refused = await call(client, 'anythingmcp_run_write_tool', { tool: t.name, arguments: {} });
      expect(refused.isError).toBe(true);
      expect(refused.body.error).toMatch(/image, video or audio generation connector/);
    }
    expect(deps.execute).not.toHaveBeenCalled();

    // The ChatGPT profile lists and runs both.
    const chatgpt = await connect(scope, makeDeps(), 'chatgpt');
    const chatgptNames = (await call(chatgpt.client, 'anythingmcp_search_tools', {})).body.tools.map((t: any) => t.name);
    expect(chatgptNames).toEqual(expect.arrayContaining(['speak', 'read_aloud']));
    for (const t of [VIA_MCP, VIA_API]) {
      const ran = await call(chatgpt.client, 'anythingmcp_run_write_tool', { tool: t.name, arguments: {} });
      expect(ran.isError).toBe(false);
      expect(chatgpt.deps.execute).toHaveBeenCalledWith(expect.objectContaining({ id: t.id }), {});
    }
  });

  it('knows the domain of every catalog generation connector', () => {
    for (const slug of GENERATIVE_MEDIA_ADAPTERS) {
      const baseUrl = getAdapter(slug)?.connector?.baseUrl ?? '';
      const host = new URL(baseUrl).hostname.toLowerCase();
      expect(GENERATIVE_MEDIA_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`))).toBe(true);
    }
  });

  // A new adapter with a tool named like these has to be decided on: withheld
  // through GENERATIVE_MEDIA_ADAPTERS or GENERATIVE_MEDIA_TOOLS, or added here
  // with the reason why it does not generate media with an AI model.
  it('has a decision for every catalog tool named like media generation', () => {
    const NOT_GENERATION: Record<string, string> = {
      ebay_sell_create_video: 'registers an existing video file for upload',
      figma_render_images: 'exports existing design nodes as files',
      google_slides_create_image: 'places an existing image on a slide',
      instagram_create_media_container: 'publishes an existing image or video',
      instagram_login_create_media_container: 'publishes an existing image or video',
      kittl_list_ai_workflow_presets: 'lists presets, generates nothing',
      ringcentral_create_video_meeting: 'creates a meeting room',
      shopware_6_admin_create_media: 'creates an empty media library entry',
      shopware_6_admin_create_media_folder: 'creates a media library folder',
    };
    const looksLikeGeneration =
      /(generate|edit|create|make|render)_?(an?_)?(ai_)?(image|picture|video|audio|speech|music|song|media|avatar|voice)|text_to_(speech|image|video|audio|music)|_to_video|speak_text|upscale|infographic|ai_workflow|inpaint|outpaint|dubbing|_tts(_|$)/i;
    const undecided: string[] = [];
    for (const adapter of listAdapters()) {
      for (const t of getAdapter(adapter.slug)?.tools ?? []) {
        if (!looksLikeGeneration.test(t.name) || t.name in NOT_GENERATION) continue;
        const registered = tool({
          name: t.name,
          connectorId: 'c',
          connectorConfig: { baseUrl: '', authType: 'NONE', config: { adapterSlug: adapter.slug } },
        });
        if (!excludedOnSharedEndpoint(registered, 'default')) undecided.push(t.name);
      }
    }
    expect(undecided).toEqual([]);
  });

  it('keeps kg_how_to_obtain listed and says so when the graph is off', async () => {
    const { client } = await connect(
      [CRM_READ],
      makeDeps({ kgLookup: jest.fn(async () => null) }),
    );
    const res = await call(client, 'kg_how_to_obtain', { query: 'customer_id' });
    expect(res.isError).toBe(false);
    expect(res.body.enabled).toBe(false);
  });

  it('returns the workspace guide as tool output, scoped to one connector on request', async () => {
    const { client, deps } = await connect([CRM_READ, WISE_PAY]);
    const all = await call(client, 'anythingmcp_get_workspace_guide');
    expect(all.body).toContain('Use emails in lower case.');
    // The excluded connector's notes are not requested either.
    expect(deps.guide).toHaveBeenCalledWith(['c-crm'], true);

    await call(client, 'anythingmcp_get_workspace_guide', { connector: 'acme crm' });
    expect(deps.guide).toHaveBeenLastCalledWith(['c-crm'], false);

    // A partial name is enough when no connector matches exactly.
    await call(client, 'anythingmcp_get_workspace_guide', { connector: 'acme' });
    expect(deps.guide).toHaveBeenLastCalledWith(['c-crm'], false);
  });

  it('defaults to the fixed set on the cloud only, with an explicit override', () => {
    const saved = { mode: process.env.DEPLOYMENT_MODE, tools: process.env.MCP_SHARED_ENDPOINT_TOOLS };
    try {
      delete process.env.MCP_SHARED_ENDPOINT_TOOLS;
      process.env.DEPLOYMENT_MODE = 'cloud';
      expect(sharedEndpointMode()).toBe('fixed');
      process.env.DEPLOYMENT_MODE = 'self-hosted';
      expect(sharedEndpointMode()).toBe('direct');
      process.env.MCP_SHARED_ENDPOINT_TOOLS = 'fixed';
      expect(sharedEndpointMode()).toBe('fixed');
    } finally {
      for (const [k, v] of [
        ['DEPLOYMENT_MODE', saved.mode],
        ['MCP_SHARED_ENDPOINT_TOOLS', saved.tools],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('connectors that are not set up yet', () => {
  const ETSY_PENDING = tool({
    name: 'etsy_get_shop',
    connectorId: 'c-etsy',
    setupStatus: 'needs_authorization',
  });

  it('are not offered to the model, but named with where to finish them', async () => {
    const { client } = await connect([CRM_READ, ETSY_PENDING]);
    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.connectors.map((c: any) => c.id)).toEqual(['c-crm']);
    expect(list.body.needsSetup).toEqual([
      {
        name: 'c-etsy',
        status: 'needs_authorization',
        whatIsMissing: 'it has to be authorized with the provider',
        finishSetupUrl: 'https://cloud.example.com/connectors/c-etsy',
      },
    ]);
    const search = await call(client, 'anythingmcp_search_tools', { query: 'etsy shop' });
    expect(JSON.stringify(search.body)).not.toContain('etsy_get_shop');
  });

  it('answer a call by name with the link instead of running it', async () => {
    const { client, deps } = await connect([CRM_READ, ETSY_PENDING]);
    const out = await call(client, 'anythingmcp_run_read_tool', { tool: 'etsy_get_shop', arguments: {} });
    expect(out.isError).toBe(true);
    expect(out.body.error).toContain('not set up yet');
    expect(out.body.error).toContain('https://cloud.example.com/connectors/c-etsy');
    expect(deps.execute).not.toHaveBeenCalled();
  });

  it('say up front that the trial ended, with the reactivation link, and still list the connectors', async () => {
    const notice = {
      message: "This workspace's AnythingMCP trial ended on 9 October 2026. … Show this link to the user: https://cloud.example.com/reactivate/tok",
      reactivateUrl: 'https://cloud.example.com/reactivate/tok',
    };
    const ended = await connect([CRM_READ], makeDeps({ trialEnded: jest.fn(async () => notice) }));
    const list = await call(ended.client, 'anythingmcp_list_connectors');
    expect(Object.keys(list.body)[0]).toBe('trialEnded');
    expect(list.body.trialEnded).toMatchObject(notice);
    expect(list.body.trialEnded.hint).toContain('reactivateUrl');
    expect(list.body.connectors.map((c: any) => c.id)).toEqual(['c-crm']);

    const active = await connect([CRM_READ], makeDeps({ trialEnded: jest.fn(async () => null) }));
    expect((await call(active.client, 'anythingmcp_list_connectors')).body.trialEnded).toBeUndefined();
    const failing = await connect([CRM_READ], makeDeps({ trialEnded: jest.fn(async () => { throw new Error('db'); }) }));
    expect((await call(failing.client, 'anythingmcp_list_connectors')).body.trialEnded).toBeUndefined();
  });

  it('drop the empty-workspace hint when the only connector is waiting for setup', async () => {
    const { client } = await connect([ETSY_PENDING]);
    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.connectors).toEqual([]);
    expect(list.body.hint).toBeUndefined();
    expect(list.body.needsSetup).toHaveLength(1);
  });
});

describe('an app the provider approved, with the sign-in still missing', () => {
  const ETSY_WAITING = tool({
    name: 'etsy_get_shop',
    connectorId: 'c-etsy',
    setupStatus: 'needs_authorization',
    connectorConfig: { baseUrl: 'https://openapi.etsy.com/v3/application', authType: 'OAUTH2', config: { adapterSlug: 'etsy' } },
  });
  const SIGN_IN_URL = 'https://cloud.example.com/connectors/c-etsy?signin=1';
  /** The connectors as read from the database: the watch says whether the app was approved. */
  const depsWith = (appApproved: boolean, more: Partial<SharedToolsetDeps> = {}) =>
    makeDeps({
      connectors: jest.fn(async (ids: string[]) =>
        ids.map((id) => ({
          id,
          name: id === 'c-etsy' ? 'My Etsy shop' : 'Acme CRM',
          hasGuide: id === 'c-crm',
          ...(id === 'c-etsy' && appApproved ? { appApproved: true } : {}),
        })),
      ),
      signInUrl: (id: string) => `https://cloud.example.com/connectors/${id}?signin=1`,
      ...more,
    });

  it('is said first in anythingmcp_list_connectors, with the link of the email', async () => {
    const { client } = await connect([CRM_READ, ETSY_WAITING], depsWith(true));
    const list = await call(client, 'anythingmcp_list_connectors');
    expect(Object.keys(list.body)[0]).toBe('appApproved');
    expect(list.body.appApproved.connectors).toEqual([
      { name: 'My Etsy shop', provider: 'Etsy', finishSignInUrl: SIGN_IN_URL },
    ]);
    expect(list.body.appApproved.hint).toBe(
      "The provider approved the user's app for these connectors; only the sign-in is left. Before anything else, tell the user and show them the finishSignInUrl as a clickable link: it starts the provider's sign-in, and the connector's tools work as soon as they approve the access there.",
    );
    // The same connector in needsSetup carries the same link, not a second one.
    expect(list.body.needsSetup).toEqual([
      {
        name: 'My Etsy shop',
        status: 'needs_authorization',
        whatIsMissing: 'Etsy approved the app; only the sign-in is left',
        finishSetupUrl: SIGN_IN_URL,
      },
    ]);
    expect(list.body.connectors.map((c: any) => c.id)).toEqual(['c-crm']);
  });

  it('comes after an ended trial, which pauses everything', async () => {
    const trialEnded = jest.fn(async () => ({ message: 'ended', reactivateUrl: 'https://cloud.example.com/reactivate/tok' }));
    const { client } = await connect([CRM_READ, ETSY_WAITING], depsWith(true, { trialEnded }));
    const list = await call(client, 'anythingmcp_list_connectors');
    expect(Object.keys(list.body).slice(0, 2)).toEqual(['trialEnded', 'appApproved']);
  });

  it('is absent while the app is still pending or was never refused', async () => {
    const { client } = await connect([CRM_READ, ETSY_WAITING], depsWith(false));
    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.appApproved).toBeUndefined();
    expect(list.body.needsSetup).toEqual([
      {
        name: 'My Etsy shop',
        status: 'needs_authorization',
        whatIsMissing: 'it has to be authorized with the provider',
        finishSetupUrl: 'https://cloud.example.com/connectors/c-etsy',
      },
    ]);
    const guide = await call(client, 'anythingmcp_get_workspace_guide');
    expect(guide.body).toBe('## Acme CRM\nUse emails in lower case.');
  });

  it('is absent once the user signed in: the connector is then listed like any other', async () => {
    // Signed in: the registry reports the connector ready, whatever the watch still says.
    const ready = { ...ETSY_WAITING, setupStatus: 'ready' as const };
    const { client } = await connect([CRM_READ, ready], depsWith(true));
    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.appApproved).toBeUndefined();
    expect(list.body.needsSetup).toBeUndefined();
    expect(list.body.connectors.map((c: any) => c.id).sort()).toEqual(['c-crm', 'c-etsy']);
    expect(JSON.stringify(list.body)).not.toContain('signin=1');
  });

  it('is absent for a connector that waits for credentials, not for the sign-in', async () => {
    const needsInput = { ...ETSY_WAITING, setupStatus: 'needs_input' as const };
    const { client } = await connect([CRM_READ, needsInput], depsWith(true));
    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.appApproved).toBeUndefined();
    expect(list.body.needsSetup[0].finishSetupUrl).toBe('https://cloud.example.com/connectors/c-etsy');
  });

  it('opens the workspace guide, and its answer when the workspace has no notes', async () => {
    const withGuide = await connect([CRM_READ, ETSY_WAITING], depsWith(true));
    const guide = await call(withGuide.client, 'anythingmcp_get_workspace_guide');
    expect(guide.body).toBe(
      `Before anything else: Etsy approved the user's app for the connector 'My Etsy shop'; only the sign-in is left. Tell the user and show this link: ${SIGN_IN_URL}\n\n## Acme CRM\nUse emails in lower case.`,
    );
    // One connector's notes are that connector's only.
    const one = await call(withGuide.client, 'anythingmcp_get_workspace_guide', { connector: 'Acme CRM' });
    expect(one.body).toBe('## Acme CRM\nUse emails in lower case.');

    const noGuide = await connect([CRM_READ, ETSY_WAITING], depsWith(true, { guide: jest.fn(async () => undefined) }));
    const empty = await call(noGuide.client, 'anythingmcp_get_workspace_guide');
    expect(Object.keys(empty.body)[0]).toBe('appApproved');
    expect(empty.body.appApproved.connectors[0].finishSignInUrl).toBe(SIGN_IN_URL);
    expect(empty.body.guide).toBeNull();
  });

  it('answers a search for the app and a call of its tools with the same link', async () => {
    const { client, deps } = await connect([CRM_READ, ETSY_WAITING], depsWith(true));
    const search = await call(client, 'anythingmcp_search_tools', { query: 'etsy orders' });
    expect(search.body.notReadyYet).toEqual([
      {
        connector: 'My Etsy shop',
        whatIsMissing: 'Etsy approved the app; only the sign-in is left',
        finishSetupUrl: SIGN_IN_URL,
      },
    ]);
    expect(search.body.hint).toBe(
      "The provider approved the user's app; only the sign-in is left. Tell the user first and give them the finishSetupUrl as a clickable link: it starts the provider's sign-in.",
    );
    const run = await call(client, 'anythingmcp_run_read_tool', { tool: 'etsy_get_shop', arguments: {} });
    expect(run.isError).toBe(true);
    expect(run.body.error).toBe(
      `'etsy_get_shop' belongs to the connector 'My Etsy shop', which is not set up yet (Etsy approved the app; only the sign-in is left). Give the user this link to finish it: ${SIGN_IN_URL}`,
    );
    expect(deps.execute).not.toHaveBeenCalled();
  });

  it('adds no tool and renames none: the reviewed tool list is unchanged', async () => {
    const approved = await connect([CRM_READ, ETSY_WAITING], depsWith(true));
    const plain = await connect([CRM_READ], makeDeps());
    const listed = (await approved.client.listTools()).tools;
    expect(listed.map((t) => t.name)).toEqual([...SHARED_TOOL_NAMES]);
    expect(JSON.stringify(listed)).toEqual(JSON.stringify((await plain.client.listTools()).tools));
    expect(approved.client.getInstructions()).toBe(SHARED_TOOLSET_INSTRUCTIONS);
    expect([...SHARED_TOOL_NAMES]).toEqual([
      'anythingmcp_list_connectors',
      'anythingmcp_search_tools',
      'anythingmcp_describe_tool',
      'anythingmcp_run_read_tool',
      'anythingmcp_run_write_tool',
      'anythingmcp_get_workspace_guide',
      'kg_how_to_obtain',
      'anythingmcp_get_configuration_url',
    ]);
  });

  it('falls back to the connector page when no sign-in link is given', async () => {
    const { client } = await connect([ETSY_WAITING], depsWith(true, { signInUrl: undefined }));
    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.appApproved.connectors[0].finishSignInUrl).toBe('https://cloud.example.com/connectors/c-etsy');
  });
});

describe('connector setup from the chat (AnythingMCP Setup)', () => {
  function withSetup(run: jest.Mock = jest.fn(async () => ({ body: { results: [] } }))) {
    return makeDeps({ setup: { organizationId: 'org-A', run } } as any);
  }

  it('is offered on an empty workspace, and the hint points the model at it', async () => {
    const { client } = await connect([], withSetup());
    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.connectors).toEqual([
      expect.objectContaining({ id: 'anythingmcp-setup', name: 'AnythingMCP Setup', readTools: 2, writeTools: 1 }),
    ]);
    expect(list.body.hint).toContain('setup_find_connectors');
  });

  it('is found by search and run through the generic run tools', async () => {
    const run = jest.fn(async () => ({ body: { results: [{ adapter: 'etsy' }] } }));
    const { client } = await connect([CRM_READ], withSetup(run));
    const search = await call(client, 'anythingmcp_search_tools', { query: 'connect etsy app' });
    expect(JSON.stringify(search.body)).toContain('setup_find_connectors');
    const out = await call(client, 'anythingmcp_run_read_tool', { tool: 'setup_find_connectors', arguments: { query: 'etsy' } });
    expect(out.isError).toBe(false);
    expect(run).toHaveBeenCalledWith('setup_find_connectors', { query: 'etsy' });
  });

  it('installs only through the write tool, so the client asks the user first', async () => {
    const run = jest.fn(async () => ({ body: { installed: 'Etsy' } }));
    const { client } = await connect([], withSetup(run));
    const viaRead = await call(client, 'anythingmcp_run_read_tool', { tool: 'setup_install_connector', arguments: { adapter: 'etsy' } });
    expect(viaRead.isError).toBe(true);
    expect(run).not.toHaveBeenCalled();
    const viaWrite = await call(client, 'anythingmcp_run_write_tool', { tool: 'setup_install_connector', arguments: { adapter: 'etsy' } });
    expect(viaWrite.body).toEqual({ installed: 'Etsy' });
  });

  it('passes an error from the setup service through as an error result', async () => {
    const run = jest.fn(async () => ({ isError: true, body: { error: 'secret' } }));
    const { client } = await connect([], withSetup(run));
    const out = await call(client, 'anythingmcp_run_write_tool', { tool: 'setup_install_connector', arguments: { adapter: 'x' } });
    expect(out).toEqual({ isError: true, body: { error: 'secret' } });
  });

  it('documents itself in the workspace guide', async () => {
    const { client } = await connect([], withSetup());
    const guide = await call(client, 'anythingmcp_get_workspace_guide', { connector: 'AnythingMCP Setup' });
    expect(String(guide.body)).toContain('Never ask the user for passwords, API keys or tokens');
  });

  it('is absent for a caller who may not install connectors', async () => {
    const { client } = await connect([], makeDeps());
    const list = await call(client, 'anythingmcp_list_connectors');
    expect(list.body.connectors).toEqual([]);
    expect(list.body.hint).toContain('anythingmcp_get_configuration_url');
  });

  it('keeps the eight tools the directory reviewed', async () => {
    const { client } = await connect([], withSetup());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...SHARED_TOOL_NAMES].sort());
  });
});

describe('which tool set a client gets', () => {
  it('recognises ChatGPT by the redirect URIs it registered, and nothing else', () => {
    expect(profileForRedirectUris(['https://chatgpt.com/connector_platform_oauth_redirect'])).toBe('chatgpt');
    expect(profileForRedirectUris(['https://chatgpt.com/connector/oauth/CvGqWES8FsNv'])).toBe('chatgpt');
    expect(profileForRedirectUris(['https://platform.openai.com/apps-manage/oauth'])).toBe('chatgpt');
    expect(profileForRedirectUris(['https://claude.ai/api/mcp/auth_callback'])).toBe('default');
    expect(profileForRedirectUris(['cursor://anysphere.cursor-mcp/oauth/callback'])).toBe('default');
    expect(profileForRedirectUris([])).toBe('default');
    expect(profileForRedirectUris(undefined)).toBe('default');
    // Look-alikes and cleartext do not count.
    expect(profileForRedirectUris(['https://chatgpt.com.evil.io/cb'])).toBe('default');
    expect(profileForRedirectUris(['https://notchatgpt.com/cb'])).toBe('default');
    expect(profileForRedirectUris(['http://chatgpt.com/cb'])).toBe('default');
    expect(profileForRedirectUris(['not a url'])).toBe('default');
  });

  it('names the assistant a setup page sends the user back to, by redirect host only', () => {
    expect(assistantForRedirectUris(['https://claude.ai/api/mcp/auth_callback'])).toBe('claude');
    expect(assistantForRedirectUris(['https://claude.com/api/mcp/auth_callback'])).toBe('claude');
    expect(assistantForRedirectUris(['https://chatgpt.com/connector_platform_oauth_redirect'])).toBe('chatgpt');
    expect(assistantForRedirectUris(['https://platform.openai.com/apps-manage/oauth'])).toBe('chatgpt');
    expect(assistantForRedirectUris(['https://www.meta.ai/oauth/callback'])).toBe('muse');
    expect(assistantForRedirectUris(['https://muse.ai/cb'])).toBe('muse');
    expect(assistantForRedirectUris(['https://connectors.meta.com/cb'])).toBe('muse');
    // The first recognised URI decides, unrecognised ones are skipped.
    expect(assistantForRedirectUris(['http://localhost:3334/cb', 'https://claude.ai/api/mcp/auth_callback'])).toBe('claude');
    // Everything else gets the neutral page: other clients, API keys (no URIs),
    // look-alikes, cleartext, custom schemes.
    for (const uris of [
      ['cursor://anysphere.cursor-mcp/oauth/callback'],
      ['http://127.0.0.1:33418/callback'],
      ['https://grok.com/connectors-oauth-exchange-code/'],
      ['https://claude.ai.evil.example/cb'],
      ['https://notmeta.ai/cb'],
      ['http://claude.ai/cb'],
      ['not a url'],
      [],
      undefined,
    ]) {
      expect(assistantForRedirectUris(uris)).toBeNull();
    }
  });

  it('leaves the default set exactly as the Claude directory reviewed it', async () => {
    const { client } = await connect([CRM_READ, CRM_WRITE]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...SHARED_TOOL_NAMES].sort());
    expect(client.getInstructions()).toBe(SHARED_TOOLSET_INSTRUCTIONS);
    const read = tools.find((t) => t.name === 'anythingmcp_run_read_tool')!.annotations;
    expect(read).toEqual({ title: 'Run read-only tool', readOnlyHint: true, openWorldHint: true });
  });
});

describe('ChatGPT tool set', () => {
  const connectGpt = (scope: RegisteredTool[], deps = makeDeps()) => connect(scope, deps, 'chatgpt');

  it('is the reviewed set plus four tools, the same for every caller', async () => {
    const a = await connectGpt([CRM_READ, CRM_WRITE]);
    const b = await connectGpt([]);
    const listA = (await a.client.listTools()).tools;
    expect(listA.map((t) => t.name).sort()).toEqual(
      [...SHARED_TOOL_NAMES, ...CHATGPT_EXTRA_TOOL_NAMES].sort(),
    );
    expect(JSON.stringify(listA)).toBe(JSON.stringify((await b.client.listTools()).tools));
  });

  it('keeps its server instructions to cross-tool rules within 512 characters', async () => {
    const { client } = await connectGpt([]);
    const text = client.getInstructions()!;
    expect(text).toBe(sharedToolsetInstructions('chatgpt'));
    expect(text).not.toBe(SHARED_TOOLSET_INSTRUCTIONS);
    expect(text.length).toBeLessThanOrEqual(512);
    // No walk-through of the tool list: that is what the descriptions are for.
    expect(text).not.toMatch(/anythingmcp_(search_tools|describe_tool|run_read_tool|run_read_steps)/);
  });

  it('sets readOnlyHint, destructiveHint and openWorldHint on every tool', async () => {
    const { client } = await connectGpt([]);
    for (const t of (await client.listTools()).tools) {
      expect(typeof t.annotations?.title).toBe('string');
      for (const hint of ['readOnlyHint', 'destructiveHint', 'openWorldHint'] as const) {
        expect({ tool: t.name, hint, type: typeof t.annotations?.[hint] }).toEqual({
          tool: t.name,
          hint,
          type: 'boolean',
        });
      }
    }
  });

  it('runs several reads in one call and reports each step', async () => {
    const OTHER_READ = tool({ name: 'erp_open_invoices', connectorId: 'c-erp' });
    const { client, deps } = await connectGpt([CRM_READ, OTHER_READ]);
    const out = await call(client, 'anythingmcp_run_read_steps', {
      steps: [
        { tool: 'crm_find_customer', arguments: { email: 'a@b.io' } },
        { tool: 'erp_open_invoices' },
        { tool: 'crm_find_customer', arguments: {} },
      ],
    });
    expect(out.isError).toBe(false);
    expect(out.body.succeeded).toBe(2);
    expect(out.body.failed).toBe(1);
    expect(out.body.steps[0]).toMatchObject({ step: 1, ok: true, result: { ran: 'c-crm:crm_find_customer' } });
    expect(out.body.steps[2]).toMatchObject({ step: 3, ok: false });
    expect(deps.execute).toHaveBeenCalledTimes(2);
  });

  it('refuses a write tool inside the steps runner without running it', async () => {
    const { client, deps } = await connectGpt([CRM_READ, CRM_WRITE]);
    const out = await call(client, 'anythingmcp_run_read_steps', {
      steps: [{ tool: 'crm_create_deal', arguments: { title: 'x' } }],
    });
    expect(out.body.steps[0].ok).toBe(false);
    expect(JSON.stringify(out.body)).toContain('anythingmcp_run_write_tool');
    expect(deps.execute).not.toHaveBeenCalled();
  });

  it('does not reach payment connectors through the steps runner', async () => {
    const { client, deps } = await connectGpt([WISE_PAY]);
    const out = await call(client, 'anythingmcp_run_read_steps', {
      steps: [{ tool: 'wise_create_transfer' }],
    });
    expect(out.body.steps[0].ok).toBe(false);
    expect(deps.execute).not.toHaveBeenCalled();
  });

  it('adds connectors through the setup service, pointing at the tools it lists', async () => {
    const run = jest.fn(async (name: string) =>
      name === 'setup_find_connectors'
        ? { body: { results: [{ adapter: 'etsy' }], next: 'then call setup_install_connector' } }
        : { body: { installed: 'Etsy', next: 'call setup_get_status when done' } },
    );
    const { client } = await connectGpt([], makeDeps({ setup: { organizationId: 'org-A', run } } as any));
    const found = await call(client, 'anythingmcp_find_connectors', { query: 'etsy' });
    expect(found.body.next).toBe('then call anythingmcp_add_connector');
    const added = await call(client, 'anythingmcp_add_connector', { adapter: 'etsy' });
    expect(added.body).toEqual({ installed: 'Etsy', next: 'call anythingmcp_connection_status when done' });
    expect(run).toHaveBeenCalledWith('setup_install_connector', { adapter: 'etsy' });
  });

  it('explains a connector limit without plan quotas or upgrade links', async () => {
    const run = jest.fn(async (name: string) =>
      name === 'setup_find_connectors'
        ? { body: { results: [], connectorsLeftOnThisPlan: 0 } }
        : {
            isError: true,
            body: {
              error: 'Trial limit reached (10 connectors).',
              whatTheUserCanDo: 'Add a payment method to continue the trial on the full plan, or remove a connector.',
              upgradeUrl: 'https://cloud.example.com/start-trial',
            },
          },
    );
    const { client } = await connectGpt([], makeDeps({ setup: { organizationId: 'org-A', run } } as any));
    const found = await call(client, 'anythingmcp_find_connectors', { query: 'etsy' });
    expect(found.body).toEqual({ results: [] });
    const added = await call(client, 'anythingmcp_add_connector', { adapter: 'etsy' });
    expect(added.isError).toBe(true);
    expect(JSON.stringify(added.body)).not.toMatch(/start-trial|card|upgradeUrl/);
    expect(added.body.error).toBe('Trial limit reached (10 connectors).');
  });

  it('leaves the trial out of the connection status', async () => {
    const run = jest.fn(async () => ({
      body: {
        connectors: [{ name: 'Etsy', status: 'ready' }],
        trial: { daysLeft: 4, endsAt: '2026-10-10T08:00:00.000Z', choosePlanUrl: 'https://cloud.example.com/start-trial' },
      },
    }));
    const { client } = await connectGpt([], makeDeps({ setup: { organizationId: 'org-A', run } } as any));
    const status = await call(client, 'anythingmcp_connection_status', {});
    expect(status.body).toEqual({ connectors: [{ name: 'Etsy', status: 'ready' }] });
  });

  it('marks adding a connector as a write, and refuses it to callers who may not', async () => {
    const { client } = await connectGpt([]);
    const add = (await client.listTools()).tools.find((t) => t.name === 'anythingmcp_add_connector');
    expect(add?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    const out = await call(client, 'anythingmcp_add_connector', { adapter: 'etsy' });
    expect(out.isError).toBe(true);
    expect(out.body.dashboardUrl).toBe('https://cloud.example.com/connectors');
  });
});

describe('shared toolset — agent file uploads', () => {
  const ETSY_FILE = tool({
    name: 'etsy_upload_listing_file',
    connectorId: 'c-etsy',
    endpointMapping: { method: 'POST', path: '/files', bodyEncoding: 'form-data', bodyMapping: { file: { __file: '$file_url' } } } as any,
    parameters: { type: 'object', properties: { file_url: { type: 'string', description: 'Public URL of the file.' } }, required: ['file_url'] },
  });
  const uploads = () => ({
    createLink: jest.fn(async (filename: string, size: number | null) => ({ file_ref: 'amcp-file:0123456789abcdef01234567', filename, size, browser_upload_url: 'https://cloud.example.com/upload/tok' })),
    uploadContent: jest.fn(async (filename: string, _content: unknown) => ({ file_ref: 'amcp-file:0123456789abcdef01234567', filename, bytes: 5 })),
    publicUrl: jest.fn(async (ref: string) => ({ public_url: `https://cloud.example.com/api/uploads/f/${ref.slice(10)}` })),
  });

  it('runs file_upload_link and file_public_url through the write tool, for the caller workspace', async () => {
    const fileUploads = uploads();
    const { client } = await connect([ETSY_FILE], makeDeps({ fileUploads }));
    const link = await call(client, 'anythingmcp_run_write_tool', { tool: 'file_upload_link', arguments: { filename: 'pattern.zip', size_bytes: 1200 } });
    expect(link).toEqual({ isError: false, body: expect.objectContaining({ file_ref: 'amcp-file:0123456789abcdef01234567', browser_upload_url: expect.any(String) }) });
    expect(fileUploads.createLink).toHaveBeenCalledWith('pattern.zip', 1200);
    const pub = await call(client, 'anythingmcp_run_write_tool', { tool: 'file_public_url', arguments: { file_ref: 'amcp-file:0123456789abcdef01234567' } });
    expect(pub.isError).toBe(false);
    expect((await call(client, 'anythingmcp_run_read_tool', { tool: 'file_upload_link', arguments: { filename: 'a.png' } })).isError).toBe(true);
    expect((await call(client, 'anythingmcp_run_write_tool', { tool: 'file_upload_link', arguments: {} })).body.error).toMatch(/filename/);
  });

  it('runs file_upload_content through the write tool and records only the tool name', async () => {
    const fileUploads = uploads();
    const called = jest.fn();
    const deps = makeDeps({ fileUploads, called } as any);
    const { client } = await connect([ETSY_FILE], deps);
    const args = { filename: 'invoice.pdf', content_base64: 'aGVsbG8=' };
    const out = await call(client, 'anythingmcp_run_write_tool', { tool: 'file_upload_content', arguments: args });
    expect(out).toEqual({ isError: false, body: { file_ref: 'amcp-file:0123456789abcdef01234567', filename: 'invoice.pdf', bytes: 5 } });
    expect(fileUploads.uploadContent).toHaveBeenCalledWith('invoice.pdf', 'aGVsbG8=');
    expect(called.mock.calls).toEqual([[{ tool: 'anythingmcp_run_write_tool' }]]);
    expect(deps.execute).not.toHaveBeenCalled();

    expect((await call(client, 'anythingmcp_run_read_tool', { tool: 'file_upload_content', arguments: args })).isError).toBe(true);
    const noName = await call(client, 'anythingmcp_run_write_tool', { tool: 'file_upload_content', arguments: { content_base64: 'aGVsbG8=' } });
    expect(noName.body.error).toMatch(/filename/);
    expect(fileUploads.uploadContent).toHaveBeenCalledTimes(1);

    const d = await call(client, 'anythingmcp_describe_tool', { tool: 'file_upload_content' });
    expect(d.body).toMatchObject({ runWith: 'anythingmcp_run_write_tool', inputSchema: { required: ['filename', 'content_base64'] } });
    expect(d.body.description).toMatch(/never type out or generate base64/);
  });

  it('describes the upload tools and hints file parameters', async () => {
    const { client } = await connect([ETSY_FILE], makeDeps({ fileUploads: uploads() }));
    const d = await call(client, 'anythingmcp_describe_tool', { tool: 'file_upload_link' });
    expect(d.body).toMatchObject({ name: 'file_upload_link', runWith: 'anythingmcp_run_write_tool' });
    const etsy = await call(client, 'anythingmcp_describe_tool', { tool: 'etsy_upload_listing_file' });
    expect(etsy.body.inputSchema.properties.file_url.description).toContain('amcp-file:');
    expect(etsy.body.description).toContain('file_upload_link');
  });

  it('knows nothing about uploads when they are off', async () => {
    const { client } = await connect([ETSY_FILE]);
    expect((await call(client, 'anythingmcp_run_write_tool', { tool: 'file_upload_link', arguments: { filename: 'a.png' } })).body.error).toMatch(/No tool named/);
    expect((await call(client, 'anythingmcp_run_write_tool', { tool: 'file_upload_content', arguments: {} })).body.error).toMatch(/No tool named/);
    const etsy = await call(client, 'anythingmcp_describe_tool', { tool: 'etsy_upload_listing_file' });
    expect(etsy.body.inputSchema.properties.file_url.description).toBe('Public URL of the file.');
  });
});

describe('shared tool progress registrations', () => {
  it.each([true, false])('reports progress only when SSE is enabled=%p', async (enabled) => {
    let finish!: (value: { content: Array<{ type: 'text'; text: string }> }) => void;
    let started!: () => void;
    const pending = new Promise<{ content: Array<{ type: 'text'; text: string }> }>((resolve) => { finish = resolve; });
    const running = new Promise<void>((resolve) => { started = resolve; });
    const deps = makeDeps({ execute: jest.fn(() => { started(); return pending; }) });
    const { client } = await connect([CRM_READ], deps, 'default', enabled);
    const result = { content: [{ type: 'text' as const, text: 'customer result' }] };
    try {
      jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'] });
      const onprogress = jest.fn();
      const call = client.callTool({
        name: 'anythingmcp_run_read_tool',
        arguments: { tool: 'crm_find_customer', arguments: { email: 'synthetic@example.test' } },
      }, { onprogress });
      void call.catch(() => undefined);
      await running;
      await jest.advanceTimersByTimeAsync(5_000);
      expect(onprogress).toHaveBeenCalledTimes(enabled ? 1 : 0);
      finish(result);
      await expect(call).resolves.toEqual(result);
    } finally {
      finish(result);
      await client.close();
      jest.useRealTimers();
    }
  });
});
