/**
 * What this process is for, when one backend runs as several processes.
 *
 *   all  the default: one process does everything (self-hosted, development).
 *   web  dashboard, API, OAuth, webhooks, start-up jobs and periodic sweeps.
 *        It can still answer /mcp, so it stays a complete backend by itself.
 *   mcp  answers MCP traffic only. It never runs a start-up job or a sweep:
 *        those change shared data or send mail, and one process does them.
 *
 * backend-supervisor.main.ts starts the processes and sets AMCP_PROCESS_ROLE.
 * Nobody else needs to.
 */
export type ProcessRole = 'all' | 'web' | 'mcp';

export function processRole(env: NodeJS.ProcessEnv = process.env): ProcessRole {
  return env.AMCP_PROCESS_ROLE === 'mcp' || env.AMCP_PROCESS_ROLE === 'web' ? env.AMCP_PROCESS_ROLE : 'all';
}

/** False in an MCP worker: start-up jobs and sweeps belong to one process. */
export function runsBackgroundJobs(env: NodeJS.ProcessEnv = process.env): boolean {
  return processRole(env) !== 'mcp';
}

/** A short name for log lines: `web`, `mcp-1` …; undefined for a single process. */
export function processLabel(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return processRole(env) === 'all' ? undefined : env.AMCP_PROCESS_NAME || processRole(env);
}
