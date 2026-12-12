import { Controller, Get, INestApplication, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { AddressInfo } from 'node:net';
import { LISTEN_BACKLOG, listenWithBacklog } from './listen-backlog.util';

@Controller()
class PingController {
  @Get('ping')
  ping() {
    return 'pong';
  }
}

@Module({ controllers: [PingController] })
class PingModule {}

describe('listenWithBacklog', () => {
  let app: INestApplication;

  beforeEach(async () => {
    app = await NestFactory.create(PingModule, { logger: false });
  });

  afterEach(async () => {
    await app.close();
  });

  it('asks the HTTP server for the longer accept queue', async () => {
    const server = app.getHttpServer();
    const spy = jest.spyOn(server, 'listen');

    await listenWithBacklog(app, 0);

    expect(spy).toHaveBeenCalledTimes(1);
    const [port, backlog, callback] = spy.mock.calls[0] as unknown[];
    expect(port).toBe(0);
    expect(backlog).toBe(LISTEN_BACKLOG);
    // No host argument: the server keeps listening on all interfaces.
    expect(typeof callback).toBe('function');
  });

  it('still listens on all interfaces and serves requests', async () => {
    const server = await listenWithBacklog(app, 0);
    const { address, port } = server.address() as AddressInfo;

    expect(['::', '0.0.0.0']).toContain(address);
    const res = await fetch(`http://127.0.0.1:${port}/ping`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('pong');
  });

  it('keeps the queue within the Linux somaxconn default', () => {
    expect(LISTEN_BACKLOG).toBeGreaterThan(511);
    expect(LISTEN_BACKLOG).toBeLessThanOrEqual(4096);
  });
});
