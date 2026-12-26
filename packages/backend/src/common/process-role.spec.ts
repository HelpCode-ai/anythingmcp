import { processLabel, processRole, runsBackgroundJobs } from './process-role';

describe('process role', () => {
  it.each([
    [{}, 'all', true, undefined],
    [{ AMCP_PROCESS_ROLE: 'nonsense' }, 'all', true, undefined],
    [{ AMCP_PROCESS_ROLE: 'web', AMCP_PROCESS_NAME: 'web' }, 'web', true, 'web'],
    [{ AMCP_PROCESS_ROLE: 'mcp', AMCP_PROCESS_NAME: 'mcp-2' }, 'mcp', false, 'mcp-2'],
  ])('%j', (env, role, jobs, label) => {
    expect([processRole(env), runsBackgroundJobs(env), processLabel(env)]).toEqual([role, jobs, label]);
  });
});
