import express from 'express';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { closePool, waitForDatabase } from './db.js';
import routes from './routes/index.js';

const app = express();

app.disable('x-powered-by');
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});

app.use((req, res, next) => {
  const startedAt = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
    console.log(
      `[api] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${ms.toFixed(1)}ms)`,
    );
  });
  next();
});

// The same router is exposed at the root (as specified) and under /api for
// the nginx-proxied frontend.
app.use('/api', routes);
app.use('/', routes);

app.use((req, res) => {
  res.status(404).json({
    error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}` },
  });
});

// eslint-disable-next-line no-unused-vars
app.use((error, req, res, next) => {
  const status = error.status ?? 500;
  if (status >= 500) {
    console.error('[api] unhandled error:', error);
  }
  res.status(status).json({
    error: {
      code: error.code ?? 'INTERNAL_ERROR',
      message: status >= 500 ? 'Internal server error' : error.message,
    },
  });
});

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

// Keep the app importable for tests, but only listen when this file is the
// actual entrypoint (`node src/server.js`).
const isEntryPoint =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isEntryPoint) {
  start().catch(async (error) => {
    console.error('[api] failed to start:', error.message);
    await closePool().catch(() => {});
    process.exit(1);
  });
}

export { app };

