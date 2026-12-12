import { expect, test, type Page } from '@playwright/test';

const USER = { id: 'u1', email: 'test@example.com', name: 'Test', role: 'ADMIN', organizationId: 'o1', emailVerified: true };
const PROTO = `syntax = "proto3";
package example;
message Request { oneof recipient { string name = 1; uint64 id = 2; } }
message Reply { string message = 1; }
service Greeter { rpc Hello(Request) returns (Reply); }`;
const TOOL = {
  id: 't1',
  name: 'example-Greeter-Hello',
  description: 'Greet a customer.',
  isEnabled: true,
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string' },
      id: { type: 'string', pattern: '^\\d{1,20}$', description: 'uint64 as a decimal string' },
    },
    additionalProperties: false,
  },
  endpointMapping: {
    method: 'grpc',
    path: '/example.Greeter/Hello',
    grpc: {
      requestType: 'T0',
      responseType: 'T1',
      types: {
        T0: {
          fields: { name: { type: 'string', id: 1 }, id: { type: 'uint64', id: 2 } },
          oneofs: { recipient: { oneof: ['name', 'id'] } },
        },
        T1: { fields: { message: { type: 'string', id: 1 } } },
      },
    },
  },
};

async function mockApi(page: Page, baseURL: string, tools: typeof TOOL[] = []) {
  const creates: unknown[] = [];
  const updates: unknown[] = [];
  const imports: unknown[] = [];
  const edits: unknown[] = [];
  const deletes: string[] = [];
  const connector = {
    id: 'c1', userId: USER.id, name: 'Greeter', type: 'GRPC', isActive: true,
    baseUrl: 'https://grpc.example.com:50051', authType: 'CERTIFICATE', tools,
    createdAt: '2026-01-01T00:00:00Z', mcpServers: [{ id: 'm1' }],
  };
  await page.context().addCookies([{ name: 'amcp_token', value: 't', url: baseURL }]);
  await page.addInitScript((user) => {
    localStorage.setItem('amcp_token', 't');
    localStorage.setItem('amcp_user', JSON.stringify(user));
  }, USER);
  await page.route(/\/api\//, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    switch (`${request.method()} ${path}`) {
      case 'GET /api/users/me/onboarding-state': return json({ onboardingCompletedAt: connector.createdAt });
      case 'GET /api/users/me': return json(USER);
      case 'GET /api/license/status': return json({ plan: 'community', status: 'active' });
      case 'GET /api/connectors': return json([connector]);
      case 'GET /api/connectors/c1': return json(connector);
      case 'POST /api/connectors':
        creates.push(request.postDataJSON());
        return json({ id: 'c1', name: connector.name }, 201);
      case 'PUT /api/connectors/c1':
        updates.push(request.postDataJSON());
        return json({});
      case 'POST /api/connectors/c1/test': return json({ message: 'TLS handshake failed' }, 422);
      case 'DELETE /api/connectors/c1':
        deletes.push(path);
        return json({});
      case 'POST /api/connectors/c1/import':
        imports.push(request.postDataJSON());
        if (!request.postDataJSON().content) return json({ error: 'Reflection unavailable' }, 201);
        connector.tools = [TOOL];
        return json({ message: 'Imported one tool', tools: [TOOL] }, 201);
      case 'PUT /api/connectors/c1/tools/t1':
        edits.push(request.postDataJSON());
        return json({});
      default: return json({});
    }
  });
  return { creates, updates, imports, edits, deletes };
}

async function openForm(page: Page) {
  await page.goto('/connectors/new');
  await page.getByRole('button', { name: /^gRPC/ }).click();
  await expect(page.getByText(/Streaming methods are skipped/)).toBeVisible();
  await page.getByPlaceholder('e.g., My REST API').fill('Greeter');
  await page.getByPlaceholder('https://grpc.example.com:50051').fill('https://grpc.example.com:50051');
}

async function upload(page: Page, content: string) {
  await page.getByRole('radio', { name: 'Upload a .proto file' }).check();
  await page.getByLabel('Choose a .proto file').setInputFiles({
    name: 'greeter.proto', mimeType: 'text/plain', buffer: Buffer.from(content),
  });
}

test('gRPC upload validates the key pair and sends TLS credentials only on connector creation', async ({ page, baseURL }) => {
  const calls = await mockApi(page, baseURL!);
  await openForm(page);
  await upload(page, PROTO);
  await page.getByText('TLS certificates (PEM)').click();
  await page.getByLabel('CA certificate', { exact: true }).fill('test CA');
  await page.getByLabel('Client certificate', { exact: true }).fill('test cert');
  await page.getByRole('button', { name: 'Create connector' }).click();
  await expect(page.getByText(/Enter the client certificate and private key together/)).toBeVisible();
  expect(calls.creates).toHaveLength(0);
  await page.getByLabel('Client private key').fill('test key');
  await page.getByRole('button', { name: '+ Add header' }).click();
  await page.getByLabel('Header name').fill('x-tenant');
  await page.getByLabel('Value of header x-tenant').fill('team');
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.getByText(/TLS handshake failed/)).toBeVisible();
  expect(calls.deletes).toEqual(['/api/connectors/c1']);
  await page.getByRole('button', { name: 'Create connector' }).click();
  await expect.poll(() => calls.imports).toEqual([{ source: 'grpc', content: PROTO }]);
  const payload = {
    name: 'Greeter', type: 'GRPC', baseUrl: 'https://grpc.example.com:50051', authType: 'CERTIFICATE',
    authConfig: { ca: 'test CA', cert: 'test cert', key: 'test key' }, headers: { 'x-tenant': 'team' },
  };
  expect(calls.creates).toEqual([payload, payload]);
});

test('failed gRPC reflection can be retried with a file on the saved connector', async ({ page, baseURL }) => {
  const calls = await mockApi(page, baseURL!);
  await openForm(page);
  await page.getByRole('button', { name: 'Create connector' }).click();
  await expect(page).toHaveURL(/\/connectors\/c1$/);
  await expect(page.getByText(/Reflection unavailable/)).toBeVisible();
  expect(calls.creates).toEqual([{ name: 'Greeter', type: 'GRPC', baseUrl: 'https://grpc.example.com:50051', authType: 'NONE' }]);
  const submit = page.getByRole('button', { name: 'Import', exact: true });
  await upload(page, ' ');
  await submit.click();
  await expect(page.getByText(/Choose a non-empty .proto file/)).toBeVisible();
  expect(calls.imports).toEqual([{ source: 'grpc' }]);
  await upload(page, PROTO);
  await submit.click();
  await expect(page.getByText(TOOL.name, { exact: true })).toBeVisible();
  expect(calls.imports).toEqual([{ source: 'grpc' }, { source: 'grpc', content: PROTO }]);
  expect(calls.creates).toHaveLength(1);

  await page.getByRole('button', { name: 'Edit', exact: true }).last().click();
  await expect(page.getByText(TOOL.endpointMapping.path, { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '+ Add header' }).click();
  await page.getByLabel('Header name').fill('x-tenant');
  await page.getByLabel('Value of header x-tenant').fill('{{TENANT}}');
  await page.getByRole('button', { name: 'Update Tool' }).click();
  await expect.poll(() => calls.edits).toHaveLength(1);
  expect(calls.edits[0]).toMatchObject({
    parameters: TOOL.parameters,
    endpointMapping: { ...TOOL.endpointMapping, headers: { 'x-tenant': '{{TENANT}}' } },
  });
});

test('the gRPC playground shows the request schema without selecting optional oneof fields', async ({ page, baseURL }) => {
  await mockApi(page, baseURL!, [TOOL]);
  await page.goto('/connectors/c1');
  await page.getByRole('main').getByRole('button', { name: 'Test', exact: true }).click();
  await expect(page.getByPlaceholder('{ "param": "value" }')).toHaveValue('{}');
  await page.getByText('Request schema', { exact: true }).click();
  await expect(page.getByText(/uint64 as a decimal string/)).toBeVisible();
});

test('existing gRPC credentials stay write-only and are removed only on request', async ({ page, baseURL }) => {
  const calls = await mockApi(page, baseURL!);
  await page.goto('/connectors/c1');
  const edit = page.getByRole('button', { name: 'Edit', exact: true });
  const save = page.getByRole('button', { name: 'Save Changes' });
  await edit.click();
  await page.getByText('TLS certificates (PEM)').click();
  await expect(page.getByLabel('Client private key')).toHaveValue('');
  await save.click();
  await expect(page.getByText('Connector updated.')).toBeVisible();
  expect(calls.updates[0]).not.toHaveProperty('authConfig');
  await edit.click();
  await page.getByText('TLS certificates (PEM)').click();
  await page.getByLabel('Remove stored certificates and private key').check();
  await save.click();
  await expect.poll(() => calls.updates).toHaveLength(2);
  expect(calls.updates[1]).toMatchObject({ authType: 'NONE', authConfig: {} });
});
