/**
 * Worker-thread entry for OpenApiParser.parseSpec on large documents (see
 * openapi-parse-offthread.ts). Validating and dereferencing a spec with a
 * thousand operations is seconds of synchronous work; here it runs on its own
 * thread, so the backend keeps serving requests meanwhile.
 *
 * Receives the spec as workerData and posts back one message: the parsed
 * result, or the error message. Nothing is logged from this thread (the Nest
 * logger here would not be the app's Pino logger); the caller logs.
 */
import { Logger } from '@nestjs/common';
import { parentPort, workerData } from 'worker_threads';
import { OpenApiParser } from './openapi.parser';

Logger.overrideLogger(false);

new OpenApiParser()
  .parseSpecInProcess((workerData as { spec: string | Record<string, unknown> }).spec)
  .then(
    (result) => parentPort?.postMessage({ ok: true, result }),
    (err: unknown) =>
      parentPort?.postMessage({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      }),
  );
