import { ProcessBus, ProcessMessage, PROCESS_BUS_CHANNEL } from './process-bus';

function pair() {
  const buses: ProcessBus[] = [new ProcessBus(), new ProcessBus()];
  const heard: ProcessMessage[][] = [[], []];
  const publish = jest.fn(async (_channel: string, raw: string) => {
    for (const b of buses) b.receive(raw); // Redis sends to every subscriber, the sender included
  });
  buses.forEach((b, i) => {
    b.connect({ publish });
    b.onMessage((m) => heard[i].push(m));
  });
  return { buses, heard, publish };
}

describe('ProcessBus', () => {
  it('tells the other processes, not the sender', () => {
    const { buses, heard, publish } = pair();
    buses[0].publish({ type: 'connector', connectorId: 'c1', organizationId: 'o1' });
    expect(publish.mock.calls[0][0]).toBe(PROCESS_BUS_CHANNEL);
    expect(heard).toEqual([[], [{ type: 'connector', connectorId: 'c1', organizationId: 'o1' }]]);
  });

  it('after a message that could not be sent, tells the others to read everything again', async () => {
    const { buses, heard, publish } = pair();
    publish.mockRejectedValueOnce(new Error('away'));
    buses[0].publish({ type: 'connector', connectorId: 'c1' });
    await new Promise((r) => setImmediate(r));
    expect(heard[1]).toEqual([]);
    buses[0].recovered();
    buses[0].recovered(); // once is enough
    expect(heard[1]).toEqual([{ type: 'all' }]);
  });

  it('a gap in the subscription tells this process to read everything again', () => {
    const { buses, heard } = pair();
    buses[1].gap();
    expect(heard).toEqual([[], [{ type: 'all' }]]);
  });

  it('does nothing without Redis, and survives bad input and a failing listener', () => {
    const bus = new ProcessBus();
    const heard: ProcessMessage[] = [];
    bus.onMessage(() => {
      throw new Error('listener');
    });
    const stop = bus.onMessage((m) => heard.push(m));
    bus.publish({ type: 'all' });
    bus.receive('not json');
    bus.receive('null');
    bus.receive('{}');
    expect(heard).toEqual([]);
    bus.gap();
    expect(heard).toEqual([{ type: 'all' }]);
    stop();
    bus.gap();
    expect(heard).toHaveLength(1);
  });
});
