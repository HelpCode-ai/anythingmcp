import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import * as adapter from './personio.json';
import { RestEngine } from '../../connectors/engines/rest.engine';
import { OAuth2TokenService } from '../../connectors/engines/oauth2-token.service';
import { LoginTokenService } from '../../connectors/engines/login-token.service';

/**
 * Personio (developer.personio.de): access token from POST /v2/auth/token
 * (client credentials grant, form body, valid for one day), sent as a Bearer
 * token to the v1 endpoints.
 *
 * Live part, reads only:
 *   RUN_PERSONIO_LIVE=1 npx jest src/adapters/de/personio
 * Without PERSONIO_CLIENT_ID and PERSONIO_CLIENT_SECRET it checks only how
 * Personio refuses wrong credentials and an unknown token.
 */

type Mapping = { method: string; path: string; queryParams?: Record<string, string> };
type Tool = { name: string; parameters: { required?: string[] }; endpointMapping: Mapping };
const a = adapter as unknown as {
  requiredEnvVars: string[];
  envVarMeta: Record<string, { secret?: boolean }>;
  probe: { tool: string; params?: Record<string, unknown> };
  instructions: string;
  connector: { baseUrl: string; authType: string; authConfig: Record<string, unknown> };
  tools: Tool[];
};
const tool = (name: string): Tool => {
  const found = a.tools.find((t) => t.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};

// In-memory token cache, as the connector row keeps it in production.
const engine = () => {
  const prisma = {
    connector: {
      findUnique: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const config = { get: (key: string) => (key === 'ENCRYPTION_KEY' ? 'test-encryption-key-32-chars-ok!' : undefined) };
  return new RestEngine(
    new OAuth2TokenService(prisma as never, config as never),
    {} as unknown as LoginTokenService,
  );
};
const authConfig = (clientId: string, clientSecret: string, tokenUrl = a.connector.authConfig.tokenUrl) => ({
  ...a.connector.authConfig,
  clientId,
  clientSecret,
  tokenUrl,
});
const caught = (call: Promise<unknown>): Promise<any> =>
  call.then(
    () => {
      throw new Error('expected the call to fail');
    },
    (error) => error,
  );

describe('personio adapter: static spec conformance', () => {
  it('gets its own token from the client ID and secret', () => {
    expect(a.requiredEnvVars).toEqual(['PERSONIO_CLIENT_ID', 'PERSONIO_CLIENT_SECRET']);
    expect(a.envVarMeta.PERSONIO_CLIENT_SECRET.secret).toBe(true);
    expect(a.connector.baseUrl).toBe('https://api.personio.de/v1');
    expect(a.connector.authType).toBe('OAUTH2');
    expect(a.connector.authConfig).toEqual({
      grant: 'client_credentials',
      clientId: '{{PERSONIO_CLIENT_ID}}',
      clientSecret: '{{PERSONIO_CLIENT_SECRET}}',
      tokenUrl: 'https://api.personio.de/v2/auth/token',
      tokenAuthMethod: 'client_secret_post',
    });
  });

  it('only reads, on the documented v1 routes', () => {
    expect(a.tools.map((t) => [t.name, t.endpointMapping.method, t.endpointMapping.path])).toEqual([
      ['personio_list_employees', 'GET', '/company/employees'],
      ['personio_get_employee', 'GET', '/company/employees/{id}'],
      ['personio_list_absences', 'GET', '/company/time-offs'],
      ['personio_list_attendances', 'GET', '/company/attendances'],
      ['personio_list_absence_types', 'GET', '/company/time-off-types'],
    ]);
    expect(tool('personio_list_attendances').parameters.required).toEqual(['start_date', 'end_date']);
  });

  it('checks an install with one employee', () => {
    expect(a.probe).toEqual({ tool: 'personio_list_employees', params: { limit: 1 } });
  });

  it('tells owners of an older install how to switch', () => {
    expect(a.instructions).toContain('Installed before with `PERSONIO_TOKEN`?');
  });
});

describe('personio adapter: token renewal over HTTP', () => {
  type Seen = { method?: string; url?: string; type?: string; authorization?: string; body: string };
  let server: Server;
  let origin: string;
  let seen: Seen[];
  let issued: number;
  let valid: string;

  beforeAll(async () => {
    // Answers with the shapes Personio's own endpoints use.
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, type: req.headers['content-type'], authorization: req.headers.authorization, body });
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/v2/auth/token') {
          if (new URLSearchParams(body).get('client_secret') !== 'right') {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'invalid_client', error_description: 'Client authentication failed' }));
            return;
          }
          valid = `token-${++issued}`;
          res.end(JSON.stringify({ access_token: valid, token_type: 'Bearer', expires_in: 86400, scope: '' }));
          return;
        }
        if (req.headers.authorization !== `Bearer ${valid}`) {
          res.statusCode = 401;
          res.end(JSON.stringify({ success: false, error: { message: 'Provided authorization is not valid', code: 401 } }));
          return;
        }
        res.end(JSON.stringify({ success: true, data: [] }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
  beforeEach(() => {
    seen = [];
    issued = 0;
    valid = '';
  });

  const config = (secret: string) => ({
    baseUrl: `${origin}/v1`,
    authType: a.connector.authType,
    authConfig: authConfig('id', secret, `${origin}/v2/auth/token`),
    connectorId: 'personio-test',
  });

  it('logs in once, reuses the token, and gets a new one when Personio refuses it', async () => {
    const rest = engine();
    const { endpointMapping } = tool('personio_list_employees');
    await rest.execute(config('right'), endpointMapping, { limit: 1 });
    await rest.execute(config('right'), endpointMapping, { limit: 1 });
    expect(issued).toBe(1);

    const login = seen[0];
    expect(login).toMatchObject({ method: 'POST', url: '/v2/auth/token' });
    expect(login.type).toContain('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(login.body))).toEqual({
      grant_type: 'client_credentials',
      client_id: 'id',
      client_secret: 'right',
    });
    expect(seen[1]).toMatchObject({ url: '/v1/company/employees?limit=1', authorization: 'Bearer token-1' });

    valid = 'expired-on-the-server';
    await expect(rest.execute(config('right'), endpointMapping, { limit: 1 })).resolves.toBeDefined();
    expect(issued).toBe(2);
    expect(seen.at(-1)?.authorization).toBe('Bearer token-2');
  });

  it("fails with Personio's reason when the secret is wrong", async () => {
    const error = await caught(engine().execute(config('wrong'), tool('personio_list_employees').endpointMapping, {}));
    expect(String(error.message)).toMatch(/Client authentication failed|invalid_client/);
    expect(String(error.message)).not.toContain('wrong');
    expect(seen.some((s) => s.url?.startsWith('/v1/'))).toBe(false);
  });
});

const live = process.env.RUN_PERSONIO_LIVE ? describe : describe.skip;
live('personio adapter: live', () => {
  const { baseUrl, authType } = a.connector;

  it('Personio knows the token endpoint and refuses unknown credentials', async () => {
    const error = await caught(
      engine().execute(
        { baseUrl, authType, authConfig: authConfig('not-a-client', 'not-a-secret') },
        tool('personio_list_absence_types').endpointMapping,
        {},
      ),
    );
    expect(String(error.message)).toMatch(/Client authentication failed|invalid_client/);
  }, 30000);

  it('answers 401 to an unknown token, which is what triggers the renewal', async () => {
    const error = await caught(
      engine().execute(
        { baseUrl, authType: 'BEARER_TOKEN', authConfig: { token: 'not-a-token' } },
        tool('personio_list_absence_types').endpointMapping,
        {},
      ),
    );
    expect(error.response?.status).toBe(401);
  }, 30000);

  const { PERSONIO_CLIENT_ID: id, PERSONIO_CLIENT_SECRET: secret } = process.env;
  (id && secret ? it : it.skip)('reads one employee and the absence types with real credentials', async () => {
    const rest = engine();
    for (const name of ['personio_list_employees', 'personio_list_absence_types']) {
      const answer: any = await rest.execute(
        { baseUrl, authType, authConfig: authConfig(id as string, secret as string) },
        tool(name).endpointMapping,
        { limit: 1 },
      );
      expect(JSON.stringify(answer)).toContain('"success":true');
    }
  }, 60000);
});
