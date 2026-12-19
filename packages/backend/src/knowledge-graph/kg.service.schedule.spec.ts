import { processGauges } from '../common/process-vitals';
import { KgService } from './kg.service';

/**
 * The automatic ingest after tool calls runs in the request process. On Cloud
 * it made about 40 % of all database statements and kept pool connections
 * while requests queued for them. These tests pin how it gives way.
 */
describe('KgService.scheduleObservationalIngest', () => {
  let waiting = 0;

  beforeEach(() => {
    waiting = 0;
    processGauges.reset();
    processGauges.register('dbPoolWaiting', () => waiting);
  });
  afterAll(() => processGauges.reset());

  function make(redis: any = { isConnected: false }) {
    const releases: Array<() => void> = [];
    const ingestOrganization = jest.fn(
      () => new Promise<any>((resolve) => releases.push(() => resolve({ invocations: 0, edges: 0 }))),
    );
    const svc = new KgService(
      {} as any,
      redis,
      {} as any,
      {} as any,
      { ingestOrganization } as any,
      {} as any,
    );
    return { svc, ingestOrganization, releases };
  }

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  it('runs once per workspace within the cooldown', async () => {
    const { svc, ingestOrganization } = make();
    await svc.scheduleObservationalIngest('org-1');
    await svc.scheduleObservationalIngest('org-1');
    expect(ingestOrganization).toHaveBeenCalledTimes(1);
  });

  it('skips while queries wait for a database connection, without starting the cooldown', async () => {
    const { svc, ingestOrganization } = make();
    waiting = 3;
    await svc.scheduleObservationalIngest('org-1');
    expect(ingestOrganization).not.toHaveBeenCalled();

    waiting = 0;
    await svc.scheduleObservationalIngest('org-1');
    expect(ingestOrganization).toHaveBeenCalledTimes(1);
  });

  it('runs at most two ingests at once and takes the next one when a slot frees', async () => {
    const { svc, ingestOrganization, releases } = make();
    await svc.scheduleObservationalIngest('org-1');
    await svc.scheduleObservationalIngest('org-2');
    await svc.scheduleObservationalIngest('org-3');
    expect(ingestOrganization.mock.calls.map((c: any[]) => c[0])).toEqual(['org-1', 'org-2']);

    releases[0]();
    await flush();
    await svc.scheduleObservationalIngest('org-3');
    expect(ingestOrganization).toHaveBeenLastCalledWith('org-3');
    expect(ingestOrganization).toHaveBeenCalledTimes(3);
  });

  it('frees the slot when the Redis cooldown says another call already ran it', async () => {
    const counts = new Map<string, number>();
    const redis = {
      isConnected: true,
      incr: jest.fn(async (key: string) => {
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return counts.get(key)!;
      }),
      expire: jest.fn(async () => 1),
    };
    const { svc, ingestOrganization } = make(redis);
    await svc.scheduleObservationalIngest('org-1'); // runs, holds slot 1
    await svc.scheduleObservationalIngest('org-1'); // cooldown: must not keep slot 2
    await svc.scheduleObservationalIngest('org-2'); // so this one still gets slot 2
    expect(ingestOrganization.mock.calls.map((c: any[]) => c[0])).toEqual(['org-1', 'org-2']);
  });

  it('frees the slot when the ingest fails', async () => {
    const ingestOrganization = jest.fn().mockRejectedValue(new Error('boom'));
    const svc = new KgService(
      {} as any,
      { isConnected: false } as any,
      {} as any,
      {} as any,
      { ingestOrganization } as any,
      {} as any,
    );
    for (const org of ['a', 'b', 'c', 'd']) {
      await svc.scheduleObservationalIngest(org);
      await flush();
    }
    expect(ingestOrganization).toHaveBeenCalledTimes(4);
  });
});
