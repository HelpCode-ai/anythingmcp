import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpEndpointController } from './mcp-endpoint.controller';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import { McpSessionManager } from '../mcp-servers/mcp-session.manager';
import { withRegistryIndexes } from './registry-test-double';

/**
 * Live sessions (MCP_STATEFUL_SESSIONS=true) follow the membership of their
 * workspace: every request on a session asks the same question as opening the
 * server. Real HTTP, transport, session manager and membership query; only the
 * database rows and the tool executor are fakes. `principal` is what
 * McpCombinedAuthGuard leaves in `req.user` for each way of signing in.
 */
describe('McpEndpointController — live sessions and membership', () => {
  const before = process.env.MCP_STATEFUL_SESSIONS;
  const SERVER = { id: 'srv-A', name: 'A', version: '1.0.0', isActive: true, organizationId: 'org-A', connectors: [] };
  const TOOL = {
    id: 't-1', name: 'crm_list', connectorId: 'c-1', organizationId: 'org-A', description: 'List',
    parameters: { type: 'object', properties: {} }, endpointMapping: { method: 'GET', path: '/' }, connectorType: 'REST', connectorConfig: { baseUrl: '' },
  };

  type Member = { userId: string; organizationId: string; deactivatedAt: Date | null };
  let members: Member[];
  let principal: Record<string, unknown>;
  let sessions: McpSessionManager;
  let executeTool: jest.Mock;
  let http: Server;
  let url: string;

  const oauth = (organizationId: string) => ({ sub: 'u', organizationId, authMethod: 'jwt', azp: 'client-1' });
  const appToken = (organizationId: string) => ({ sub: 'u', organizationId, authMethod: 'jwt' });
  const apiKey = (organizationId: string) => ({ sub: 'u', organizationId, authMethod: 'mcp_api_key', apiKeyName: 'agent', mcpServerId: null });

  beforeEach(async () => {
    process.env.MCP_STATEFUL_SESSIONS = 'true';
    members = [
      { userId: 'u', organizationId: 'org-A', deactivatedAt: null },
      { userId: 'u', organizationId: 'org-B', deactivatedAt: null },
    ];
    sessions = new McpSessionManager();
    const prisma = {
      organizationMember: {
        count: jest.fn(async ({ where }: any) =>
          members.filter((m) => Object.entries(where).every(([k, v]) => (m as any)[k] === v)).length,
        ),
      },
    };
    const servers = new McpServersService(prisma as any, {} as any, sessions);
    jest.spyOn(servers, 'findById').mockResolvedValue(SERVER as any);
    jest.spyOn(servers, 'getConnectorIds').mockResolvedValue(['c-1']);
    jest.spyOn(servers, 'getVisibleContent').mockResolvedValue({ instructions: undefined, connectors: [], resources: [] } as any);
    executeTool = jest.fn().mockResolvedValue({ content: [{ type: 'text', text: 'rows' }] });
    const controller = new McpEndpointController(
      servers,
      withRegistryIndexes({ getAllTools: () => [TOOL as any] }) as any,
      { executeTool } as any,
      { getAllowedToolIds: jest.fn().mockResolvedValue(null) } as any,
      { lookup: jest.fn(), isEnabled: jest.fn().mockResolvedValue(false), captureIntentEnabled: jest.fn().mockResolvedValue(false) } as any,
      sessions,
      { resolve: jest.fn().mockResolvedValue(null), serverScope: jest.fn().mockResolvedValue('granted') } as any,
      { create: jest.fn(), hasVisible: jest.fn().mockResolvedValue(false) } as any,
    );
    jest.spyOn((controller as any).logger, 'warn').mockImplementation(() => undefined);

    http = createServer(async (req: any, res: any) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c);
      req.user = principal;
      // The two Express helpers the controller uses.
      res.status = (code: number) => ((res.statusCode = code), res);
      res.json = (body: unknown) => (res.setHeader('content-type', 'application/json'), res.end(JSON.stringify(body)), res);
      if (req.method === 'DELETE') await controller.handleDelete('srv-A', req, res);
      else await controller.handlePost('srv-A', req, res, JSON.parse(Buffer.concat(chunks).toString()));
    });
    await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp/srv-A`;
  });

  afterEach(async () => {
    await sessions.onModuleDestroy();
    http.closeAllConnections();
    await new Promise((done) => http.close(done));
    jest.restoreAllMocks();
    if (before === undefined) delete process.env.MCP_STATEFUL_SESSIONS;
    else process.env.MCP_STATEFUL_SESSIONS = before;
  });

  const send = (method: string, body?: unknown, sessionId?: string) =>
    fetch(url, {
      method,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(sessionId ? { 'mcp-session-id': sessionId, 'mcp-protocol-version': '2025-06-18' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  const initialize = () =>
    send('POST', {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });

  async function open(as: Record<string, unknown>): Promise<string> {
    principal = as;
    const res = await initialize();
    expect(res.status).toBe(200);
    await res.text();
    const id = res.headers.get('mcp-session-id')!;
    expect(sessions.get(id)).toBeDefined();
    return id;
  }

  async function call(sessionId: string) {
    const res = await send('POST', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'crm_list', arguments: {} } }, sessionId);
    return { status: res.status, body: await res.text() };
  }

  const expectClosed = async (id: string) => {
    expect(await call(id)).toMatchObject({ status: 404, body: expect.stringContaining('Session not found') });
    expect(executeTool).not.toHaveBeenCalled();
    expect(sessions.get(id)).toBeUndefined();
  };

  it.each([
    ['deactivated', () => { members[0].deactivatedAt = new Date(); }],
    ['removed', () => { members.shift(); }],
  ])('closes the session of a member who was %s, for every way of signing in again', async (_how, end) => {
    const ids = [await open(oauth('org-A')), await open(oauth('org-A')), await open(oauth('org-A'))];
    end();
    for (const [i, as] of [oauth('org-B'), appToken('org-B'), apiKey('org-B')].entries()) {
      principal = as;
      await expectClosed(ids[i]);
    }
    // Initializing again gets the endpoint's own refusal.
    principal = oauth('org-B');
    expect((await initialize()).status).toBe(401);
    principal = apiKey('org-B');
    expect((await initialize()).status).toBe(403);
  });

  it('refuses the DELETE of such a session too, and it is closed', async () => {
    const id = await open(oauth('org-A'));
    members[0].deactivatedAt = new Date();
    principal = oauth('org-B');
    expect((await send('DELETE', undefined, id)).status).toBe(404);
    expect(sessions.get(id)).toBeUndefined();
  });

  it('a member who was reactivated opens a new session', async () => {
    const id = await open(oauth('org-A'));
    members[0].deactivatedAt = new Date();
    principal = oauth('org-B');
    await expectClosed(id);
    members[0].deactivatedAt = null;
    expect((await call(await open(oauth('org-B')))).body).toContain('rows');
  });

  it.each([
    ['OAuth', oauth('org-A')],
    ['OAuth, with another active workspace', oauth('org-B')],
    ['an app token', appToken('org-A')],
    ['an app token, with another active workspace', appToken('org-B')],
    ['an API key', apiKey('org-A')],
    ['the static API key', { authMethod: 'static_api_key' }],
    ['the static bearer token', { authMethod: 'static_bearer' }],
    ['no sign-in (open instance)', { authMethod: 'none' }],
  ])('keeps serving an open session: %s', async (_name, as) => {
    const id = await open(as);
    for (let i = 0; i < 2; i++) expect(await call(id)).toMatchObject({ status: 200, body: expect.stringContaining('rows') });
    expect(executeTool).toHaveBeenCalledTimes(2);
    expect((await send('DELETE', undefined, id)).status).toBe(200);
  });

  it('a refreshed token and a switch of the active workspace keep the session', async () => {
    const id = await open(oauth('org-A'));
    principal = { ...oauth('org-B'), jti: 'new-token' };
    expect((await call(id)).status).toBe(200);
  });

  it("someone else's request neither uses nor closes a session", async () => {
    const id = await open(oauth('org-A'));
    principal = { ...oauth('org-B'), sub: 'someone-else' };
    expect((await call(id)).status).toBe(404);
    expect(sessions.get(id)).toBeDefined();
  });
});
