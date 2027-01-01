// ESM-only, and only needed to run SSO flows.
jest.mock('openid-client', () => ({}));

import { INestApplication, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import { ConnectorsController } from '../connectors/connectors.controller';
import { ToolsController } from '../connectors/tools.controller';
import { LicenseController } from '../license/license.controller';
import { LicenseGuardService, PLAN_ENDED_MESSAGE } from '../license/license-guard.service';
import { ReactivationController } from '../license/reactivation.controller';
import { TrialExtensionController } from '../license/trial-extension.controller';
import { McpServersController } from '../mcp-servers/mcp-servers.controller';
import { OrganizationsController } from '../organizations/organizations.controller';
import { UsersController } from '../users/users.controller';
import { PlanEndedInterceptor } from './plan-ended.interceptor';

/**
 * The real controllers and the real licence check behind HTTP, with the
 * interceptor registered the way PlanCapsModule does it. Handlers are replaced,
 * so a request that gets through only records `<Controller>.<handler>`.
 */
const CONTROLLERS = [
  // Tools first: /api/connectors/:connectorId/tools is the longer path.
  ToolsController,
  ConnectorsController,
  McpServersController,
  // The fixed paths before /api/license itself, as no path of it takes them.
  ReactivationController,
  TrialExtensionController,
  LicenseController,
  OrganizationsController,
  UsersController,
];

/** Every route of a controller: method, path with its parameters filled in, handler. */
function routesOf(controller: (typeof CONTROLLERS)[number]): Array<[string, string, string]> {
  const join = (...parts: string[]) => `/${parts.flatMap((p) => p.split('/')).filter(Boolean).join('/')}`;
  return Object.getOwnPropertyNames(controller.prototype).flatMap((name): Array<[string, string, string]> => {
    const handler = (controller.prototype as any)[name];
    const method = typeof handler === 'function' ? Reflect.getMetadata(METHOD_METADATA, handler) : undefined;
    if (method === undefined) return [];
    const path = join(Reflect.getMetadata(PATH_METADATA, controller), Reflect.getMetadata(PATH_METADATA, handler));
    return [[RequestMethod[method], path.replace(/:\w+/g, 'x1'), `${controller.name}.${name}`]];
  });
}
const reads = (controller: (typeof CONTROLLERS)[number]) => routesOf(controller).filter(([method]) => method === 'GET');

const DAY = 86_400_000;
const ENDED_TRIAL = { plan: 'trial', status: 'expired', expiresAt: new Date(Date.now() - DAY) };
const RUNNING = { plan: 'team', status: 'active', expiresAt: null };

const state = { cloud: true, current: null as unknown, last: null as unknown, open: null as unknown, fails: false };
const licences = {
  getCurrentLicense: jest.fn(async () => {
    if (state.fails) throw new Error('database down');
    return state.current;
  }),
  getLatestInactiveLicense: jest.fn(async () => state.last),
  getPaymentFailedLicense: jest.fn(async () => state.open),
};

const WRITES: Array<[string, string, string]> = [
  ['POST', '/api/connectors', 'ConnectorsController.create'],
  ['PUT', '/api/connectors/c1', 'ConnectorsController.update'],
  ['DELETE', '/api/connectors/c1', 'ConnectorsController.remove'],
  ['DELETE', '/api/connectors/c1/my-credential', 'ConnectorsController.deleteMyCredential'],
  ['PUT', '/api/connectors/c1/env-vars', 'ConnectorsController.updateEnvVars'],
  ['PATCH', '/api/connectors/c1/oauth-config', 'ConnectorsController.updateOAuthConfig'],
  ['POST', '/api/connectors/c1/oauth/authorize', 'ConnectorsController.initiateOAuth'],
  ['POST', '/api/connectors/import-all', 'ConnectorsController.importAll'],
  ['POST', '/api/connectors/c1/tools', 'ToolsController.create'],
  ['PUT', '/api/connectors/c1/tools/t1', 'ToolsController.update'],
  ['DELETE', '/api/connectors/c1/tools/t1', 'ToolsController.remove'],
  ['PATCH', '/api/connectors/c1/tools/t1/annotations', 'ToolsController.setAnnotations'],
  ['POST', '/api/connectors/c1/tools/t1/test', 'ToolsController.testTool'],
  ['PUT', '/api/mcp-servers/s1', 'McpServersController.update'],
  ['PUT', '/api/mcp-servers/s1/connectors', 'McpServersController.assignConnectors'],
];
const STAYS_OPEN: Array<[string, string, string]> = [
  ...reads(ConnectorsController),
  ...reads(ToolsController),
  ...reads(McpServersController),
  // Plans, checkout, billing portal, licence key.
  ...routesOf(LicenseController),
  ...routesOf(ReactivationController),
  ...routesOf(TrialExtensionController),
  ['DELETE', '/api/organizations/current', 'OrganizationsController.deleteCurrent'],
  ['DELETE', '/api/users/me', 'UsersController.deleteSelf'],
  ['DELETE', '/api/mcp-servers/s1', 'McpServersController.delete'],
];

describe('PlanEndedInterceptor over HTTP', () => {
  let app: INestApplication;
  let base: string;
  const reached: string[] = [];

  beforeAll(async () => {
    for (const controller of CONTROLLERS) {
      for (const [, , key] of routesOf(controller)) {
        const handler = key.split('.')[1];
        const original = (controller.prototype as any)[handler];
        const replaced = { [handler]: () => void reached.push(key) }[handler];
        // Keep the route, guard and name metadata of the real handler, without
        // its parameters: no body is read and no response object is taken over.
        for (const name of Reflect.getMetadataKeys(original)) {
          Reflect.defineMetadata(name, Reflect.getMetadata(name, original), replaced);
        }
        Reflect.deleteMetadata(ROUTE_ARGS_METADATA, controller, handler);
        Object.defineProperty(controller.prototype, handler, { value: replaced, configurable: true, writable: true });
      }
    }
    const module = await Test.createTestingModule({
      controllers: CONTROLLERS,
      providers: [
        {
          provide: LicenseGuardService,
          useFactory: () => new LicenseGuardService({} as any, licences as any, { isCloud: () => state.cloud } as any),
        },
        { provide: APP_INTERCEPTOR, useClass: PlanEndedInterceptor },
      ],
    })
      .useMocker(() => ({ get: () => 'k'.repeat(64) }))
      .overrideGuard(JwtOrManagementKeyGuard)
      .useValue({
        canActivate: (context: any) => {
          context.switchToHttp().getRequest().user = { sub: 'u1', role: 'ADMIN', organizationId: 'o1' };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    base = (await app.getUrl()).replace(/\/$/, '');
  });
  afterAll(() => app?.close());
  beforeEach(() => {
    Object.assign(state, { cloud: true, current: null, last: null, open: null, fails: false });
    jest.clearAllMocks();
    reached.length = 0;
  });

  const call = async (method: string, path: string) => {
    const res = await fetch(base + path, { method });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  it('knows the exports, the checkout and the licence key among the open routes', () => {
    const open = STAYS_OPEN.map(([method, path]) => `${method} ${path}`);
    for (const route of [
      'GET /api/connectors/export-all',
      'GET /api/connectors/x1/export',
      'POST /api/license/checkout-link',
      'POST /api/license/billing-portal',
      'PUT /api/license/key',
    ]) {
      expect(open).toContain(route);
    }
  });

  it.each(WRITES)('refuses %s %s once the trial has ended', async (method, path) => {
    state.last = ENDED_TRIAL;
    const { status, body } = await call(method, path);
    expect(status).toBe(403);
    expect(body).toEqual({ statusCode: 403, code: 'PLAN_ENDED', message: PLAN_ENDED_MESSAGE });
    expect(reached).toEqual([]);
  });

  it.each(STAYS_OPEN)('still answers %s %s, without looking at the plan', async (method, path, handler) => {
    state.last = ENDED_TRIAL;
    const { status } = await call(method, path);
    expect(status).toBeLessThan(300);
    expect(reached).toEqual([handler]);
    expect(licences.getCurrentLicense).not.toHaveBeenCalled();
  });

  it.each(WRITES)('lets %s %s through while a plan runs', async (method, path, handler) => {
    state.current = RUNNING;
    await call(method, path);
    expect(reached).toEqual([handler]);
  });

  it('lets a change through while the bank is still processing the payment', async () => {
    state.last = { plan: 'team', status: 'revoked', expiresAt: null };
    state.open = { ...RUNNING, status: 'revoked', billing: { status: 'past_due', paymentProcessing: true } };
    for (const [method, path] of WRITES) await call(method, path);
    expect(reached).toEqual(WRITES.map(([, , handler]) => handler));
  });

  it('refuses a change when the payment failed', async () => {
    state.last = { plan: 'team', status: 'revoked', expiresAt: null };
    state.open = { ...RUNNING, status: 'revoked', billing: { status: 'past_due' } };
    for (const [method, path] of WRITES) expect((await call(method, path)).status).toBe(403);
    expect(reached).toEqual([]);
  });

  it('never refuses on self-hosted', async () => {
    Object.assign(state, { cloud: false, last: ENDED_TRIAL });
    for (const [method, path] of WRITES) await call(method, path);
    expect(reached).toEqual(WRITES.map(([, , handler]) => handler));
    expect(licences.getCurrentLicense).not.toHaveBeenCalled();
  });

  it('fails the request when the plan cannot be read', async () => {
    state.fails = true;
    expect((await call('PUT', '/api/connectors/c1')).status).toBe(500);
  });
});
