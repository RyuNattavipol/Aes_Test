import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import compression from 'compression';
import express from 'express';
import { config } from './config.js';
import { closePool, query, waitForDatabase } from './db.js';
import { runImport } from './import.js';
import { ensureSchema } from './migrate.js';
import routes from './routes/index.js';

const app = express();

app.disable('x-powered-by');
app.use(compression());
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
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

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

// In Docker the frontend is copied to /app/public; during local development
// it lives in ../frontend/public. PUBLIC_DIR can override both.
const publicDir = [
  process.env.PUBLIC_DIR,
  path.resolve(moduleDir, '../public'),
  path.resolve(moduleDir, '../../frontend/public'),
]
  .filter(Boolean)
  .find((dir) => fs.existsSync(path.join(dir, 'index.html')));

if (publicDir) {
  app.use(
    express.static(publicDir, {
      index: 'index.html',
      maxAge: '1h',
      setHeaders(res, filePath) {
        if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache');
      },
    }),
  );
} else {
  console.warn('[api] frontend assets not found — running in API-only mode');
}

// Chart.js is served from the installed package so the single app service
// does not depend on nginx or a CDN.
const chartFile = [
  path.resolve(moduleDir, '../node_modules/chart.js/dist/chart.umd.js'),
  path.resolve(moduleDir, '../../node_modules/chart.js/dist/chart.umd.js'),
].find((file) => fs.existsSync(file));

if (chartFile) {
  app.get('/vendor/chart.umd.js', (req, res) => {
    res.sendFile(chartFile, { maxAge: '7d' });
  });
} else {
  console.warn('[api] chart.js bundle not found — the UI chart will not render');
}

// API responses must not be cached; static files above keep their own headers.
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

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

function describeDbEnv() {
  const keys = [
    'MYSQL_URL',
    'DATABASE_URL',
    'DB_HOST',
    'MYSQLHOST',
    'DB_USER',
    'MYSQLUSER',
    'DB_NAME',
    'MYSQLDATABASE',
  ];
  return keys
    .map((key) => {
      const value = process.env[key];
      return `${key}=${value ? `set(${value.length})` : 'missing'}`;
    })
    .join(', ');
}

async function prepareDatabase() {
  console.log(`[api] db env: ${describeDbEnv()}`);
  console.log(
    `[api] MySQL target: ${config.db.host}:${config.db.port}/${config.db.database} (user ${config.db.user})`,
  );
  if (
    ['127.0.0.1', 'localhost', '::1'].includes(config.db.host) &&
    (process.env.RAILWAY_ENVIRONMENT_ID || process.env.RAILWAY_ENVIRONMENT_NAME)
  ) {
    console.error(
      '[api] DB host is localhost on Railway — set MYSQL_URL or DB_* variables referencing the MySQL service',
    );
  }

  await waitForDatabase();
  await ensureSchema();

  if (!config.seedOnStart) {
    console.log('[api] SEED_ON_START=false — skipping seed import');
    return;
  }

  const [row] = await query('SELECT COUNT(*) AS total FROM readings');
  if (Number(row?.total ?? 0) > 0) {
    console.log(`[api] database already has ${row.total} readings — skipping seed import`);
    return;
  }

  console.log(`[api] empty database — seeding from ${config.csvPath}`);
  try {
    await runImport();
  } catch (error) {
    // Keep the API available (with an empty state) instead of crash-looping.
    console.error('[api] seed import failed:', error.message);
  }
}

async function start() {
  await prepareDatabase();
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

