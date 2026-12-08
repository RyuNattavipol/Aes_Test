const DEFAULTS = {
  port: 3000,
  dbHost: '127.0.0.1',
  dbPort: 3306,
  dbUser: 'solar',
  dbPassword: 'solarpass',
  dbName: 'solar',
  tzOffset: '+07:00',
  tzLabel: 'Asia/Bangkok',
  csvPath: '/data/sample_meter_data.csv',
  sampleIntervalMinutes: 5,
};

function num(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function pick(...values) {
  return values.find((value) => value !== undefined && value !== null && value !== '');
}

/** Supports Railway-style MYSQL_URL / DATABASE_URL in addition to DB_* vars. */
function parseDatabaseUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'mysql:' && url.protocol !== 'mariadb:') return null;
    return {
      host: url.hostname || null,
      port: url.port ? Number(url.port) : null,
      user: url.username ? decodeURIComponent(url.username) : null,
      password: url.password ? decodeURIComponent(url.password) : null,
      database: url.pathname ? decodeURIComponent(url.pathname.replace(/^\//, '')) : null,
    };
  } catch {
    return null;
  }
}

const rawDbUrl = process.env.MYSQL_URL ?? process.env.DATABASE_URL;
const urlDb = parseDatabaseUrl(rawDbUrl);

if (rawDbUrl && !urlDb) {
  const hint = rawDbUrl.startsWith('${{')
    ? ' — looks like an unresolved Railway reference'
    : rawDbUrl.startsWith('"') || rawDbUrl.startsWith("'")
      ? ' — remove the surrounding quotes'
      : '';
  console.warn(
    `[api] database URL is set but invalid (length ${rawDbUrl.length})${hint}; expected mysql://user:pass@host:port/database`,
  );
}

export const config = {
  port: num(process.env.PORT, DEFAULTS.port),
  db: {
    host: pick(process.env.DB_HOST, process.env.MYSQLHOST, urlDb?.host, DEFAULTS.dbHost),
    port: num(pick(process.env.DB_PORT, process.env.MYSQLPORT, urlDb?.port), DEFAULTS.dbPort),
    user: pick(process.env.DB_USER, process.env.MYSQLUSER, urlDb?.user, DEFAULTS.dbUser),
    password: pick(
      process.env.DB_PASSWORD,
      process.env.MYSQLPASSWORD,
      urlDb?.password,
      DEFAULTS.dbPassword,
    ),
    database: pick(
      process.env.DB_NAME,
      process.env.MYSQLDATABASE,
      urlDb?.database,
      DEFAULTS.dbName,
    ),
  },
  timezoneOffset: process.env.APP_TZ_OFFSET ?? DEFAULTS.tzOffset,
  timezoneLabel: process.env.APP_TZ_LABEL ?? DEFAULTS.tzLabel,
  csvPath: process.env.CSV_PATH ?? DEFAULTS.csvPath,
  sampleIntervalMinutes: num(process.env.SAMPLE_INTERVAL_MINUTES, DEFAULTS.sampleIntervalMinutes),
  alertWebhookUrl: process.env.ALERT_WEBHOOK_URL?.trim() || null,
  // Seed the bundled CSV when the database has no readings yet. Set to
  // "false" on a deployment that receives data from another pipeline.
  seedOnStart: String(process.env.SEED_ON_START ?? 'true').toLowerCase() !== 'false',
};
