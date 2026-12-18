import { databasePoolSettings, PrismaService } from './prisma.service';

describe('PrismaService.tenantTx', () => {
  it('sets app.current_org transaction-locally, then runs the callback', async () => {
    const svc = new PrismaService();
    const setConfigCalls: unknown[][] = [];
    const fakeTx = {
      $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
        setConfigCalls.push([strings.join('?'), ...values]);
        return Promise.resolve(1);
      },
    };
    // Don't hit a real DB: run the callback against the fake tx.
    jest
      .spyOn(svc as any, '$transaction')
      .mockImplementation((cb: any) => cb(fakeTx));

    const result = await svc.tenantTx('org-123', async (tx) => {
      expect(tx).toBe(fakeTx);
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(setConfigCalls).toHaveLength(1);
    const [sql, orgValue] = setConfigCalls[0];
    expect(sql).toContain("set_config('app.current_org'");
    expect(sql).toContain('true'); // is_local = transaction-scoped
    expect(orgValue).toBe('org-123');
  });

  it('rejects an empty organizationId (fail closed)', async () => {
    const svc = new PrismaService();
    const tx = jest.spyOn(svc as any, '$transaction');
    await expect(svc.tenantTx('', async () => 'x')).rejects.toThrow(/organizationId/);
    expect(tx).not.toHaveBeenCalled();
  });
});

describe('databasePoolSettings', () => {
  it('defaults to 20 connections and a 5 s wait for one', () => {
    expect(databasePoolSettings({})).toEqual({ max: 20, maxWaitMs: 5000 });
  });

  it('reads DATABASE_POOL_MAX and DATABASE_POOL_MAX_WAIT_MS', () => {
    expect(
      databasePoolSettings({ DATABASE_POOL_MAX: '30', DATABASE_POOL_MAX_WAIT_MS: '8000' }),
    ).toEqual({ max: 30, maxWaitMs: 8000 });
  });

  it('ignores values that are not positive integers', () => {
    for (const bad of ['0', '-5', 'abc', '2.5', '']) {
      expect(
        databasePoolSettings({ DATABASE_POOL_MAX: bad, DATABASE_POOL_MAX_WAIT_MS: bad }),
      ).toEqual({ max: 20, maxWaitMs: 5000 });
    }
  });
});
