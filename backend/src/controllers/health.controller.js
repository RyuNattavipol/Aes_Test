import { config } from '../config.js';
import { ping } from '../db.js';
import { INTERVAL, TZ_OFFSET } from './shared.js';

/** GET /health */
export async function getHealth(req, res) {
  await ping();
  res.json({
    status: 'ok',
    timezone: { offset: TZ_OFFSET, label: config.timezoneLabel },
    sample_interval_minutes: INTERVAL,
  });
}
