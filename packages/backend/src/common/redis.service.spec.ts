import { EventEmitter } from 'events';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

// A stand-in for ioredis: an event emitter with a connect() the test controls.
const instances: FakeRedis[] = [];
class FakeRedis extends EventEmitter {
  status = 'wait';
  constructor(
    public url: string,
    public opts: unknown,
  ) {
    super();
    instances.push(this);
  }
  connect = jest.fn(async () => {
    throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
  });
}
jest.mock('ioredis', () => ({ __esModule: true, default: FakeRedis }));

import { processBus, ProcessMessage } from './process-bus';
import { RedisService } from './redis.service';

const config = (env: Record<string, string | undefined>) =>
  ({ get: (key: string) => env[key] }) as unknown as ConfigService;

describe('RedisService', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    instances.length = 0;
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('creates no client and connects nowhere when REDIS_URL is not set', async () => {
    const svc = new RedisService(config({}));
    await svc.onModuleInit();

    expect(instances).toHaveLength(0);
    expect(svc.isConfigured).toBe(false);
    expect(svc.isConnected).toBe(false);
    expect(await svc.get('k')).toBeNull();
    expect(await svc.incr('k')).toBe(0);
    await expect(svc.onModuleDestroy()).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('treats a blank REDIS_URL as not set', async () => {
    const svc = new RedisService(config({ REDIS_URL: '   ' }));
    await svc.onModuleInit();
    expect(instances).toHaveLength(0);
  });

  it('logs a repeated connection error once, and again after a recovery', async () => {
    const svc = new RedisService(config({ REDIS_URL: 'redis://redis:6379' }));
    await svc.onModuleInit();

    // The second connection only listens for changes made in other processes.
    expect(instances).toHaveLength(2);
    expect(instances[0].url).toBe('redis://redis:6379');
    expect(svc.isConfigured).toBe(true);
    warn.mockClear(); // the failed first connect() is reported on its own

    const refused = new Error('connect ECONNREFUSED 10.0.0.5:6379');
    for (let i = 0; i < 5; i++) instances[0].emit('error', refused);
    expect(warn).toHaveBeenCalledTimes(1);

    instances[0].emit('ready');
    instances[0].emit('error', refused);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  describe('changes made in other processes', () => {
    let heard: ProcessMessage[];
    let stop: () => void;
    let svc: RedisService;
    let subscriber: FakeRedis & { subscribe: jest.Mock };
    const settle = () => new Promise((r) => setImmediate(r));

    beforeEach(async () => {
      heard = [];
      stop = processBus.onMessage((m) => heard.push(m));
      svc = new RedisService(config({ REDIS_URL: 'redis://redis:6379' }));
      await svc.onModuleInit();
      subscriber = Object.assign(instances[1], {
        subscribe: jest.fn(async () => 1),
        disconnect: jest.fn(),
        status: 'ready',
      });
      warn.mockClear();
    });
    afterEach(async () => {
      stop();
      await svc.onModuleDestroy();
      jest.useRealTimers();
    });

    it('a first subscription missed nothing; one after a break may have', async () => {
      subscriber.emit('ready');
      await settle();
      expect(heard).toEqual([]);
      subscriber.emit('close');
      subscriber.emit('ready');
      await settle();
      expect(heard).toEqual([{ type: 'all' }]);
    });

    it('a first subscription that comes late may have missed something', async () => {
      subscriber.emit('close'); // Redis was away when the backend started
      subscriber.emit('ready');
      await settle();
      expect(heard).toEqual([{ type: 'all' }]);
    });

    it('a Redis that refuses pub/sub is asked again slowly and reported once', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate'] });
      subscriber.subscribe.mockRejectedValue(new Error('NOPERM'));
      subscriber.emit('ready');
      await settle();
      expect(subscriber.subscribe).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(30_000);
      await settle();
      expect(subscriber.subscribe).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(1);
      subscriber.subscribe.mockResolvedValue(1);
      jest.advanceTimersByTime(30_000);
      await settle();
      expect(heard).toEqual([{ type: 'all' }]);
    });
  });
});
