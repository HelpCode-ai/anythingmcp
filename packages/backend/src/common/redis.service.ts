import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { PROCESS_BUS_CHANNEL, processBus } from './process-bus';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;
  /** A connection in subscribe mode can do nothing else, hence its own. */
  private subscriber: Redis | null = null;
  private lastError: string | null = null;

  constructor(private readonly configService: ConfigService) {}

  async onModuleInit() {
    // Redis is optional. Without REDIS_URL there is nothing to connect to:
    // falling back to localhost:6379 made ioredis retry forever on every
    // default self-hosted install and log a warning every two seconds.
    const url = this.configService.get<string>('REDIS_URL')?.trim();
    if (!url) {
      this.logger.log('REDIS_URL is not set: caching and rate-limit counters stay in memory.');
      return;
    }

    this.client = new Redis(url, {
      maxRetriesPerRequest: 3,
      lazyConnect: true,
    });

    // Log a connection error once, not on every retry; say so when it recovers.
    this.client.on('error', (err) => {
      if (err.message === this.lastError) return;
      this.lastError = err.message;
      this.logger.warn(`Redis connection error: ${err.message}`);
    });
    this.client.on('ready', () => {
      if (this.lastError) this.logger.log('Redis connection restored');
      this.lastError = null;
      processBus.recovered();
    });

    try {
      await this.client.connect();
      this.logger.log('Redis connected');
    } catch (err: any) {
      this.logger.warn(`Redis not available: ${err.message}. Caching disabled until it is.`);
    }
    this.connectProcessBus(url);
  }

  /**
   * Changes made in other backend processes (see process-bus.ts). Never
   * awaited: ioredis keeps reconnecting on its own, and a server without
   * Redis starts as it always did.
   */
  private connectProcessBus(url: string): void {
    const client = this.client!;
    processBus.connect({
      publish: (channel, message) =>
        this.isConnected ? client.publish(channel, message) : Promise.reject(new Error('Redis is not connected')),
    });
    const subscriber = new Redis(url, { lazyConnect: true, autoResubscribe: false, maxRetriesPerRequest: null });
    this.subscriber = subscriber;
    subscriber.on('error', () => undefined); // the main client logs the same failure
    subscriber.on('message', (_channel, message) => processBus.receive(message));
    // Messages may have passed by since what is held in memory was read.
    let missed = false;
    let refused = false;
    subscriber.on('close', () => (missed = true));
    const subscribe = () => {
      subscriber.subscribe(PROCESS_BUS_CHANNEL).then(
        () => {
          if (missed) processBus.gap();
          missed = refused = false;
        },
        (err: Error) => {
          missed = true;
          // The connection broke (`ready` subscribes again), or this Redis
          // does not allow pub/sub: say so once and keep asking, slowly.
          if (subscriber.status !== 'ready') return;
          if (!refused) this.logger.warn(`Changes made in other processes are not received: ${err.message}`);
          refused = true;
          setTimeout(() => subscriber.status === 'ready' && subscribe(), 30_000).unref();
        },
      );
    };
    subscriber.on('ready', subscribe);
    subscriber.connect().catch(() => undefined);
  }

  async onModuleDestroy() {
    if (this.subscriber) {
      processBus.connect(null);
      this.subscriber.disconnect();
    }
    if (this.client?.status === 'ready') {
      await this.client.quit();
    }
  }

  /** REDIS_URL is set; the connection may still be down. */
  get isConfigured(): boolean {
    return this.client !== null;
  }

  get isConnected(): boolean {
    return this.client?.status === 'ready';
  }

  async get(key: string): Promise<string | null> {
    if (!this.isConnected) return null;
    return this.client!.get(key);
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (!this.isConnected) return;
    if (ttlSeconds) {
      await this.client!.set(key, value, 'EX', ttlSeconds);
    } else {
      await this.client!.set(key, value);
    }
  }

  async del(key: string): Promise<void> {
    if (!this.isConnected) return;
    await this.client!.del(key);
  }

  async incr(key: string): Promise<number> {
    if (!this.isConnected) return 0;
    return this.client!.incr(key);
  }

  async expire(key: string, ttlSeconds: number): Promise<void> {
    if (!this.isConnected) return;
    await this.client!.expire(key, ttlSeconds);
  }

  async ttl(key: string): Promise<number> {
    if (!this.isConnected) return -1;
    return this.client!.ttl(key);
  }

  getClient(): Redis | null {
    return this.client;
  }
}
