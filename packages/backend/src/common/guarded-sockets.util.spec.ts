import type { LookupAddress } from 'dns';
import type { AddressInfo, Server, Socket } from 'net';
import { withGuardedSockets } from './guarded-sockets.util';
import { setDbAllowedHostsProvider } from './ssrf.util';

// The module objects themselves, not import copies: what is replaced here is
// what the code under test and Node's own socket code call.
const dns = jest.requireActual<typeof import('dns')>('dns');
const net = jest.requireActual<typeof import('net')>('net');
const os = jest.requireActual<typeof import('os')>('os');

describe('withGuardedSockets', () => {
  let server: Server;
  let port: number;
  let accepted = 0;
  let lookup: jest.SpyInstance;

  const answer = (...addresses: LookupAddress[]) => lookup.mockResolvedValue(addresses);
  const settle = (socket: Socket) =>
    new Promise<string>((resolve) => {
      socket.once('connect', () => {
        socket.destroy();
        resolve(`connected ${socket.remoteAddress ?? ''}`.trim());
      });
      socket.once('error', (e) => {
        socket.destroy();
        resolve(e.message);
      });
    });

  beforeAll(async () => {
    server = net.createServer((s) => {
      accepted++;
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  beforeEach(() => {
    accepted = 0;
    process.env.SSRF_GUARD = 'enabled';
    lookup = jest.spyOn(dns.promises, 'lookup');
  });
  afterEach(() => {
    jest.restoreAllMocks();
    setDbAllowedHostsProvider(async () => []);
    delete process.env.SSRF_GUARD;
    delete process.env.SSRF_ALLOW_LOCALHOST;
    delete process.env.SSRF_ALLOWED_HOSTS;
  });

  /** Every way a client library opens a socket. */
  const forms: Array<[string, (host: string) => Socket]> = [
    ['net.connect(port, host)', (host) => net.connect(port, host)],
    ['net.connect(options)', (host) => net.connect({ port, host })],
    ['net.connect(options, callback)', (host) => net.connect({ port, host }, () => undefined)],
    ['new Socket().connect(port, host)', (host) => new net.Socket().connect(port, host)],
    ['new Socket().connect(options)', (host) => new net.Socket().connect({ port: String(port) as any, host })],
    ['without address family selection', (host) => net.connect({ port, host, autoSelectFamily: false })],
  ];

  it.each(forms)('refuses an internal address: %s', async (_name, open) => {
    expect(await withGuardedSockets(() => settle(open('127.0.0.1')))).toMatch(/SSRF guard: address '127\.0\.0\.1'/);
    answer({ address: '127.0.0.1', family: 4 });
    expect(await withGuardedSockets(() => settle(open('db.example.com')))).toMatch(/resolves to non-public address/);
    expect(accepted).toBe(0);
  });

  it.each(forms)('connects to an address the policy allows: %s', async (_name, open) => {
    process.env.SSRF_ALLOW_LOCALHOST = 'true';
    expect(await withGuardedSockets(() => settle(open('127.0.0.1')))).toMatch(/^connected/);
    answer({ address: '127.0.0.1', family: 4 });
    expect(await withGuardedSockets(() => settle(open('db.example.com')))).toMatch(/^connected/);
  });

  it('refuses a missing host (localhost) and a Unix socket', async () => {
    expect(await withGuardedSockets(() => settle(net.connect({ port })))).toMatch(/loopback/);
    expect(await withGuardedSockets(() => settle(net.connect(port)))).toMatch(/loopback/);
    expect(await withGuardedSockets(() => settle(net.connect('/var/run/docker.sock')))).toMatch(/Unix socket/);
    expect(await withGuardedSockets(() => settle(net.connect({ path: '/var/run/docker.sock' })))).toMatch(/Unix socket/);
  });

  it('covers a socket opened later by something the callback started', async () => {
    const later = await withGuardedSockets(async () => ({
      result: new Promise<string>((resolve) =>
        setTimeout(() => void settle(net.connect(port, '127.0.0.1')).then(resolve), 20),
      ),
    }));
    expect(await later.result).toMatch(/SSRF guard/);
  });

  it('leaves every other socket of the process alone, also while a guarded call runs', async () => {
    let open: () => void = () => undefined;
    const outside = new Promise<string>((resolve) => {
      open = () => void settle(net.connect(port, '127.0.0.1')).then(resolve);
    });
    const timer = setTimeout(open, 20);
    await withGuardedSockets(() => new Promise<void>((r) => setTimeout(r, 60)));
    expect(await outside).toMatch(/^connected/);
    clearTimeout(timer);
  });

  it('lets an allowlisted host through by name', async () => {
    process.env.SSRF_ALLOWED_HOSTS = 'db.internal';
    answer({ address: '127.0.0.1', family: 4 });
    expect(await withGuardedSockets(() => settle(net.connect(port, 'db.internal')))).toMatch(/^connected/);
  });

  it('reads the allowlist from our own database, on an internal address', async () => {
    setDbAllowedHostsProvider(async () => {
      if (!/^connected/.test(await settle(net.connect(port, '127.0.0.1')))) throw new Error('database unreachable');
      return ['db.internal'];
    });
    answer({ address: '127.0.0.1', family: 4 });
    expect(await withGuardedSockets(() => settle(net.connect(port, 'db.internal')))).toMatch(/^connected/);
  });

  describe('a host with IPv4 and IPv6 addresses', () => {
    const attempts = async () => {
      process.env.SSRF_ALLOW_LOCALHOST = 'true';
      answer({ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 });
      const socket = await withGuardedSockets(async () => ({ s: net.connect(port, 'db.example.com') }));
      const seen: string[] = [];
      socket.s.on('connectionAttempt', (ip: string) => seen.push(ip));
      expect(await settle(socket.s)).toMatch(/^connected/);
      return seen;
    };
    const iface = (address: string, family: 'IPv4' | 'IPv6') =>
      [{ address, family, internal: false }] as unknown as ReturnType<typeof os.networkInterfaces>[string];

    it('skips IPv6 on a machine without it, as Node does', async () => {
      jest.spyOn(os, 'networkInterfaces').mockReturnValue({ eth0: iface('172.18.0.5', 'IPv4') });
      expect(await attempts()).toEqual(['127.0.0.1']);
    });

    it('tries both where there is IPv6', async () => {
      jest.spyOn(os, 'networkInterfaces').mockReturnValue({ eth0: iface('2a01:4f8::1', 'IPv6') });
      expect(await attempts()).toEqual(['::1', '127.0.0.1']);
    });
  });
});
