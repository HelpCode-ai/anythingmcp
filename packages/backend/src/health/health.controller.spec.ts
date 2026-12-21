import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { TerminusModule } from '@nestjs/terminus';
import { HealthController } from './health.controller';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { UsersService } from '../users/users.service';
import { DeploymentService } from '../common/deployment.service';

describe('HealthController /health database check', () => {
  const queryRaw = jest.fn();
  let controller: HealthController;
  const savedTimeout = process.env.HEALTH_DB_TIMEOUT_MS;

  beforeEach(async () => {
    queryRaw.mockReset();
    delete process.env.HEALTH_DB_TIMEOUT_MS;
    const moduleRef = await Test.createTestingModule({
      imports: [TerminusModule.forRoot({ logger: false })],
      controllers: [HealthController],
      providers: [
        { provide: PrismaService, useValue: { $queryRaw: queryRaw } },
        { provide: RedisService, useValue: { isConnected: true, isConfigured: true } },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: UsersService, useValue: { count: async () => 1 } },
        { provide: DeploymentService, useValue: { isCloud: () => false, mode: 'self-hosted' } },
      ],
    }).compile();
    controller = moduleRef.get(HealthController);
  });

  afterEach(() => {
    jest.useRealTimers();
    if (savedTimeout === undefined) delete process.env.HEALTH_DB_TIMEOUT_MS;
    else process.env.HEALTH_DB_TIMEOUT_MS = savedTimeout;
  });

  async function responseOf(p: Promise<unknown>) {
    try {
      return { ok: true, body: await p };
    } catch (err) {
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      return { ok: false, body: (err as ServiceUnavailableException).getResponse() };
    }
  }

  it('answers 200 with the database up when SELECT 1 returns', async () => {
    queryRaw.mockResolvedValue([{ '?column?': 1 }]);

    const res = await responseOf(controller.check());

    expect(res.ok).toBe(true);
    expect(res.body).toMatchObject({ status: 'ok', info: { database: { status: 'up' } } });
  });

  it('answers 503 when the query fails, without the error text (unchanged)', async () => {
    queryRaw.mockRejectedValue(new Error('connect ECONNREFUSED postgres://user:secret@db'));

    const res = await responseOf(controller.check());

    expect(res.ok).toBe(false);
    expect(res.body).toMatchObject({ status: 'error', error: { database: { status: 'down' } } });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('answers 503 after the timeout when the query hangs', async () => {
    jest.useFakeTimers();
    queryRaw.mockReturnValue(new Promise(() => undefined));

    const pending = responseOf(controller.check());
    await jest.advanceTimersByTimeAsync(2999);
    let settled = false;
    void pending.then(() => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    const res = await pending;

    expect(res.ok).toBe(false);
    expect(res.body).toMatchObject({
      status: 'error',
      error: { database: { status: 'down', message: 'timeout' } },
    });
  });

  it('follows HEALTH_DB_TIMEOUT_MS', async () => {
    jest.useFakeTimers();
    process.env.HEALTH_DB_TIMEOUT_MS = '500';
    queryRaw.mockReturnValue(new Promise(() => undefined));

    const pending = responseOf(controller.check());
    await jest.advanceTimersByTimeAsync(500);
    const res = await pending;

    expect(res.ok).toBe(false);
  });

  it('answers 200 for a slow query that still finishes within the bound', async () => {
    jest.useFakeTimers();
    queryRaw.mockReturnValue(new Promise((resolve) => setTimeout(() => resolve([]), 2500)));

    const pending = responseOf(controller.check());
    await jest.advanceTimersByTimeAsync(2500);
    const res = await pending;

    expect(res.ok).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
  });
});
