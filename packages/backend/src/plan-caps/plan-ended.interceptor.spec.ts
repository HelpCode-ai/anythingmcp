// ESM-only, and only needed to run SSO flows.
jest.mock('openid-client', () => ({}));

import { INestApplication } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { JwtOrManagementKeyGuard } from '../auth/jwt-or-management-key.guard';
import { ConnectorsController } from '../connectors/connectors.controller';
import { ToolsController } from '../connectors/tools.controller';
import { LicenseGuardService, PLAN_ENDED_MESSAGE } from '../license/license-guard.service';
import { PlanEndedInterceptor } from './plan-ended.interceptor';

/**
 * The real controllers and the real licence check behind HTTP, with the
 * interceptor registered the way PlanCapsModule does it. Handlers are replaced,
 * so a request that gets through answers `{ reached: <handler> }`.
 */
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
  ['POST', '/api/connectors', 'create'],
  ['PUT', '/api/connectors/c1', 'update'],
  ['PUT', '/api/connectors/c1/env-vars', 'updateEnvVars'],
  ['PATCH', '/api/connectors/c1/oauth-config', 'updateOAuthConfig'],
  ['POST', '/api/connectors/c1/oauth/authorize', 'initiateOAuth'],
  ['POST', '/api/connectors/import-all', 'importAll'],
  ['POST', '/api/connectors/c1/tools', 'create'],
  ['PUT', '/api/connectors/c1/tools/t1', 'update'],
  ['PATCH', '/api/connectors/c1/tools/t1/annotations', 'setAnnotations'],
  ['POST', '/api/connectors/c1/tools/t1/test', 'testTool'],
];
const STAYS_OPEN: Array<[string, string, string]> = [
  ['GET', '/api/connectors', 'list'],
  ['GET', '/api/connectors/c1', 'findOne'],
  ['GET', '/api/connectors/export-all', 'exportAll'],
  ['GET', '/api/connectors/c1/export', 'exportOne'],
  ['GET', '/api/connectors/c1/tools', 'list'],
  ['DELETE', '/api/connectors/c1', 'remove'],
  ['DELETE', '/api/connectors/c1/tools/t1', 'remove'],
];

describe('PlanEndedInterceptor over HTTP', () => {
  let app: INestApplication;
  let base: string;

  beforeAll(async () => {
    for (const controller of [ConnectorsController, ToolsController]) {
      for (const [, , handler] of [...WRITES, ...STAYS_OPEN]) {
        if (!(handler in controller.prototype)) continue;
        const original = (controller.prototype as any)[handler];
        const replaced = { [handler]: () => ({ reached: handler }) }[handler];
        // Keep the route, guard and name metadata of the real handler; no
        // parameters, so no body is validated.
        for (const key of Reflect.getMetadataKeys(original)) {
          Reflect.defineMetadata(key, Reflect.getMetadata(key, original), replaced);
        }
        Object.defineProperty(controller.prototype, handler, { value: replaced, configurable: true, writable: true });
      }
    }
    const module = await Test.createTestingModule({
      controllers: [ToolsController, ConnectorsController],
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
  });

  const call = async (method: string, path: string) => {
    const res = await fetch(base + path, { method });
    return { status: res.status, body: await res.json() };
  };

  it.each(WRITES)('refuses %s %s once the trial has ended', async (method, path) => {
    state.last = ENDED_TRIAL;
    const { status, body } = await call(method, path);
    expect(status).toBe(403);
    expect(body).toEqual({ statusCode: 403, code: 'PLAN_ENDED', message: PLAN_ENDED_MESSAGE });
  });

  it.each(STAYS_OPEN)('still answers %s %s, without looking at the plan', async (method, path, handler) => {
    state.last = ENDED_TRIAL;
    const { status, body } = await call(method, path);
    expect(status).toBe(200);
    expect(body).toEqual({ reached: handler });
    expect(licences.getCurrentLicense).not.toHaveBeenCalled();
  });

  it.each(WRITES)('lets %s %s through while a plan runs', async (method, path, handler) => {
    state.current = RUNNING;
    expect((await call(method, path)).body).toEqual({ reached: handler });
  });

  it('lets a change through while the bank is still processing the payment', async () => {
    state.last = { plan: 'team', status: 'revoked', expiresAt: null };
    state.open = { ...RUNNING, status: 'revoked', billing: { status: 'past_due', paymentProcessing: true } };
    expect((await call('PUT', '/api/connectors/c1')).body).toEqual({ reached: 'update' });
  });

  it('refuses a change when the payment failed', async () => {
    state.last = { plan: 'team', status: 'revoked', expiresAt: null };
    state.open = { ...RUNNING, status: 'revoked', billing: { status: 'past_due' } };
    expect((await call('PUT', '/api/connectors/c1')).status).toBe(403);
  });

  it('never refuses on self-hosted', async () => {
    Object.assign(state, { cloud: false, last: ENDED_TRIAL });
    expect((await call('PUT', '/api/connectors/c1')).body).toEqual({ reached: 'update' });
    expect(licences.getCurrentLicense).not.toHaveBeenCalled();
  });

  it('fails the request when the plan cannot be read', async () => {
    state.fails = true;
    expect((await call('PUT', '/api/connectors/c1')).status).toBe(500);
  });
});
