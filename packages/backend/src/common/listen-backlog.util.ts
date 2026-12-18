import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';

/**
 * Length of the queue of accepted TCP connections the main HTTP server keeps
 * waiting for Node to pick up (the `backlog` of `listen(2)`).
 *
 * Node's default is 511. That is too short for the moment a release stops
 * the old colour: the long-lived MCP streams still open on it (about 620 on
 * Cloud) are cut together, and their clients all reconnect to the new colour
 * within the same second. On 2026-12-09 17:44 UTC the queue overflowed
 * (ListenOverflows 658 in the backend's network namespace), the kernel
 * dropped the extra SYNs, and Caddy answered 32 POST /mcp with 502 after its
 * 3-second dial timeout although the backend itself was idle and healthy.
 *
 * The kernel caps the value at net.core.somaxconn (4096 in the Cloud
 * containers, and the default on current Linux), so asking for more would
 * change nothing.
 */
export const LISTEN_BACKLOG = 4096;

/**
 * `app.listen(port)` with a longer accept queue. Host and everything else
 * stay as before: Nest hands extra arguments to `http.Server#listen`, whose
 * `(port, backlog)` form keeps the default host (all interfaces). Nest's own
 * types only describe `(port, hostname)`, hence the narrow cast.
 */
export function listenWithBacklog(
  app: INestApplication,
  port: number | string,
  backlog: number = LISTEN_BACKLOG,
): Promise<Server> {
  const listen = app as unknown as {
    listen(port: number | string, backlog: number): Promise<Server>;
  };
  return listen.listen(port, backlog);
}
