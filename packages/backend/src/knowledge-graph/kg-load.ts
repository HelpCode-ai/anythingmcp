import { processGauges } from '../common/process-vitals';

/**
 * True while queries wait for a database connection. The knowledge graph's
 * background ingest checks this and steps back, so it never competes with
 * user requests for the pool.
 */
export function dbPoolUnderPressure(): boolean {
  return processGauges.value('dbPoolWaiting') > 0;
}

/** A positive integer from the environment, or the fallback. */
export function positiveIntEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}
