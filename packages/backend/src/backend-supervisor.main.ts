import { join } from 'node:path';
import { BackendSupervisor, childSpecs } from './backend-supervisor';

const hangSec = Number(process.env.BACKEND_HANG_KILL_SEC || 60);
const supervisor = new BackendSupervisor(childSpecs(process.env, join(__dirname, 'main.js')), {
  hangMs: Number.isFinite(hangSec) && hangSec >= 0 ? hangSec * 1000 : 60_000,
});
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => supervisor.stop());
supervisor.start();
