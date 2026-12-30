import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import { processBus } from '../../common/process-bus';
import { LoginTokenAuthConfig, LoginTokenService } from './login-token.service';

jest.mock('axios');

/**
 * Two backend processes serve one connector (backend-supervisor.ts). Each has
 * its own LoginTokenService; the stored token in the database is shared. An
 * API that keeps one session per account ends the older one at each login, so
 * the processes must not log each other out in turns.
 */
describe('LoginTokenService in two processes', () => {
  const auth: LoginTokenAuthConfig = {
    loginUrl: 'https://api.example.com/login',
    username: 'u',
    password: 'p',
    loginBody: { user: '${username}', password: '${password}' },
    tokenJsonPath: 'token',
    tokenTTLSeconds: 3600,
  } as LoginTokenAuthConfig;
  let logins: number;
  let clock: number;
  let now: jest.SpyInstance;
  let row: any;
  let prisma: any;
  const start = () =>
    new LoginTokenService(prisma, { get: () => 'test-encryption-key-32-chars-ok!' } as unknown as ConfigService);

  beforeEach(() => {
    logins = 0;
    row = null;
    clock = Date.now();
    now = jest.spyOn(Date, 'now').mockImplementation(() => (clock += 1000));
    prisma = {
      connectorAuthCache: {
        findUnique: jest.fn(async () => row),
        // Prisma stamps updatedAt from the clock; take the mocked one, so two
        // logins never share a millisecond (new Date() would read the real
        // clock, and the newer row could look as old as the one it replaced).
        upsert: jest.fn(
          async ({ create, update }: any) => (row = { ...create, ...row, ...update, updatedAt: new Date(Date.now()) }),
        ),
        deleteMany: jest.fn(async () => (row = null)),
      },
    };
    (axios as unknown as jest.Mock).mockImplementation(async () => ({ data: { token: `t${++logins}` } }));
  });
  afterEach(() => now.mockRestore());

  it('takes the newer token another process stored instead of logging in again', async () => {
    const [a, b] = [start(), start()];
    expect((await a.getToken(auth, 'c')).token).toBe('t1');
    expect((await b.getToken(auth, 'c')).token).toBe('t1');
    expect((await a.forceRelogin(auth, 'c')).token).toBe('t2'); // t1 was refused
    expect((await b.forceRelogin(auth, 'c')).token).toBe('t2'); // refused there too
    expect(logins).toBe(2);
    // Refused itself, the stored token is no help: log in.
    expect((await b.forceRelogin(auth, 'c')).token).toBe('t3');
  });

  it('drops its token when another process replaced the credentials', async () => {
    const b = start();
    await b.getToken(auth, 'c');
    row = null; // forget() in the other process
    const from = (message: unknown) => processBus.receive(JSON.stringify({ from: 'other', message }));
    from({ type: 'credentials', key: 'someone-else' });
    expect((await b.getToken(auth, 'c')).token).toBe('t1');
    from({ type: 'credentials', key: 'c' });
    expect((await b.getToken(auth, 'c')).token).toBe('t2');
  });

  it('forget() tells the others only after the stored token is gone', async () => {
    const a = start();
    await a.getToken(auth, 'c');
    const seen: unknown[] = [];
    processBus.connect({ publish: async (_c, raw) => seen.push([JSON.parse(raw).message, row]) });
    await a.forget('c');
    processBus.connect(null);
    expect(seen).toEqual([[{ type: 'credentials', key: 'c' }, null]]);
  });
});
