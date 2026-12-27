import { config } from './config.js';
import { migrate, pool } from './db/pool.js';
import { redis, subscriber } from './redis.js';
import { buildApp } from './app.js';
import { ensureAdmin } from './modules/auth/routes.js';
import { startWorker } from './modules/dispatch/worker.js';
import { closeAllStreams } from './modules/tracking/routes.js';
import { rebuildCache } from './reconcile.js';

await migrate();
await ensureAdmin();
await rebuildCache();
const app = await buildApp();
const stopWorker = config.runWorker ? await startWorker() : async () => {};
const reconcile = setInterval(() => void rebuildCache().catch((e) => app.log.warn(e.message)), 60_000);
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`tomato-live listening on :${config.port} (worker ${config.runWorker ? 'on' : 'off'}, eval endpoints ${config.evalEndpoints ? 'on' : 'off'})`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    clearInterval(reconcile);
    closeAllStreams();
    await app.close();
    await stopWorker();
    await pool.end();
    redis.disconnect();
    subscriber.disconnect();
    process.exit(0);
  });
}
