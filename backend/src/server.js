import { app } from './app.js';
import { config } from './config.js';
import { closePool, waitForDatabase } from './db.js';

async function start() {
  await waitForDatabase();
  const server = app.listen(config.port, () => {
    console.log(
      `[api] listening on :${config.port} (timezone ${config.timezoneOffset}, sample interval ${config.sampleIntervalMinutes}m)`,
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[api] ${signal} received, shutting down`);
    server.close(async () => {
      await closePool().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

start().catch(async (error) => {
  console.error('[api] failed to start:', error.message);
  await closePool().catch(() => {});
  process.exit(1);
});
