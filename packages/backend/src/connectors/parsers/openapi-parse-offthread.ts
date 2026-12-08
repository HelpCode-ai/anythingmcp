import { existsSync } from 'fs';
import { join } from 'path';
import { Worker } from 'worker_threads';
import type { ParsedSpec } from './openapi.parser';

/**
 * Large OpenAPI documents are parsed on a worker thread.
 *
 * swagger-parser validates and dereferences synchronously: for a spec with
 * about 1,300 operations that is several seconds during which the whole
 * backend, every workspace's MCP traffic included, waits. Small specs stay on
 * the main thread, where they cost a few milliseconds and no thread start.
 */

/** A spec given as text (JSON or YAML) at least this long goes to a worker. */
export const OFF_THREAD_MIN_CHARS = 256 * 1024;
/** A spec given as an object with at least this many operations goes to a worker. */
export const OFF_THREAD_MIN_OPERATIONS = 100;
/** At most this many specs are parsed at the same time; further imports wait. */
const MAX_CONCURRENT = 2;
/** A parse that runs longer is stopped. */
export const PARSE_TIMEOUT_MS = 120_000;
/** Heap cap of one worker, so an oversized spec fails alone instead of taking memory from the server. */
const WORKER_MAX_OLD_GENERATION_MB = 1024;

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'];

export function shouldParseOffThread(spec: unknown): boolean {
  if (typeof spec === 'string') return spec.length >= OFF_THREAD_MIN_CHARS;
  if (!spec || typeof spec !== 'object') return false;
  const paths = (spec as { paths?: unknown }).paths;
  if (!paths || typeof paths !== 'object') return false;
  let operations = 0;
  for (const item of Object.values(paths as Record<string, unknown>)) {
    if (!item || typeof item !== 'object') continue;
    for (const method of HTTP_METHODS) {
      if ((item as Record<string, unknown>)[method]) operations++;
    }
    if (operations >= OFF_THREAD_MIN_OPERATIONS) return true;
  }
  return false;
}

let running = 0;
const waiting: Array<() => void> = [];

async function acquire(): Promise<void> {
  if (running < MAX_CONCURRENT) {
    running++;
    return;
  }
  // The slot is handed over by release(), so `running` stays counted.
  await new Promise<void>((resolve) => waiting.push(resolve));
}

function release(): void {
  const next = waiting.shift();
  if (next) next();
  else running--;
}

function startWorker(spec: string | Record<string, unknown>): Worker {
  const options = {
    workerData: { spec },
    resourceLimits: { maxOldGenerationSizeMb: WORKER_MAX_OLD_GENERATION_MB },
  };
  // Built server (dist/): the compiled worker sits next to this file.
  const compiled = join(__dirname, 'openapi-parse.worker.js');
  if (existsSync(compiled)) return new Worker(compiled, options);
  // Running from the TypeScript sources (Jest, ts-node): a worker thread does
  // not inherit the parent's TypeScript loader, so it registers its own.
  const source = join(__dirname, 'openapi-parse.worker.ts');
  return new Worker(
    `require('ts-node').register({ transpileOnly: true }); require(${JSON.stringify(source)});`,
    { ...options, eval: true },
  );
}

/** Same result and error messages as OpenApiParser.parseSpecInProcess, computed on a worker thread. */
export async function parseSpecOffThread(
  spec: string | Record<string, unknown>,
): Promise<ParsedSpec> {
  await acquire();
  try {
    return await new Promise<ParsedSpec>((resolve, reject) => {
      const worker = startWorker(spec);
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
        void worker.terminate();
      };
      const timer = setTimeout(
        () =>
          finish(() =>
            reject(
              new Error(
                `Reading this OpenAPI document took longer than ${PARSE_TIMEOUT_MS / 1000} s and was stopped. ` +
                  'Import a smaller part of the spec (for example one tag or one service at a time).',
              ),
            ),
          ),
        PARSE_TIMEOUT_MS,
      );
      worker.once('message', (msg: { ok: boolean; result?: ParsedSpec; message?: string }) =>
        finish(() => (msg.ok ? resolve(msg.result as ParsedSpec) : reject(new Error(msg.message)))),
      );
      worker.once('error', (err: Error & { code?: string }) =>
        finish(() =>
          reject(
            err.code === 'ERR_WORKER_OUT_OF_MEMORY'
              ? new Error(
                  `This OpenAPI document needs more than ${WORKER_MAX_OLD_GENERATION_MB} MB of memory to read. ` +
                    'Import a smaller part of the spec (for example one tag or one service at a time).',
                )
              : err,
          ),
        ),
      );
      worker.once('exit', (code) =>
        finish(() => reject(new Error(`The OpenAPI parser stopped unexpectedly (exit code ${code}).`))),
      );
    });
  } finally {
    release();
  }
}
