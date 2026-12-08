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

export const config = {
  port: num(process.env.PORT, DEFAULTS.port),
  db: {
    host: process.env.DB_HOST ?? DEFAULTS.dbHost,
    port: num(process.env.DB_PORT, DEFAULTS.dbPort),
    user: process.env.DB_USER ?? DEFAULTS.dbUser,
    password: process.env.DB_PASSWORD ?? DEFAULTS.dbPassword,
    database: process.env.DB_NAME ?? DEFAULTS.dbName,
  },
  timezoneOffset: process.env.APP_TZ_OFFSET ?? DEFAULTS.tzOffset,
  timezoneLabel: process.env.APP_TZ_LABEL ?? DEFAULTS.tzLabel,
  csvPath: process.env.CSV_PATH ?? DEFAULTS.csvPath,
  sampleIntervalMinutes: num(process.env.SAMPLE_INTERVAL_MINUTES, DEFAULTS.sampleIntervalMinutes),
  alertWebhookUrl: process.env.ALERT_WEBHOOK_URL?.trim() || null,
};
