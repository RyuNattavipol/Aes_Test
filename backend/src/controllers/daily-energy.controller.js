import { query } from '../db.js';
import { config } from '../config.js';
import { HttpError } from '../http.js';
import { formatLocal, fromDbUtc, localDay } from '../time.js';
import {
  INTERVAL,
  TZ_OFFSET,
  deviceBounds,
  parseOptionalDate,
  requireDevice,
  round,
} from './shared.js';

/** GET /devices/:id/daily-energy?from=&to= */
export async function getDailyEnergy(req, res) {
  const device = await requireDevice(req.params.id);
  const bounds = await deviceBounds(device.device_id);
  if (!bounds.to) {
    res.json({ device_id: device.device_id, from: null, to: null, days: [], totals: null });
    return;
  }

  const requestedTo = parseOptionalDate(req.query.to);
  const requestedFrom = parseOptionalDate(req.query.from);
  const to = requestedTo ?? bounds.to;
  const from = requestedFrom ?? bounds.from;
  if (from > to) {
    throw new HttpError(400, '`from` must be earlier than `to`', 'INVALID_RANGE');
  }

  const rows = await query(
    `WITH series AS (
       SELECT recorded_at, energy_total_kwh, power_w, status,
              LAG(energy_total_kwh) OVER (
                PARTITION BY device_id ORDER BY recorded_at
              ) AS prev_energy
       FROM readings
       WHERE device_id = ?
     ), daily AS (
       SELECT DATE(CONVERT_TZ(recorded_at, '+00:00', ?)) AS day,
              ROUND(SUM(GREATEST(energy_total_kwh - prev_energy, 0)), 3) AS energy_kwh,
              ROUND(MAX(power_w), 0) AS peak_power_w,
              ROUND(AVG(power_w), 1) AS avg_power_w,
              COUNT(*) AS sample_count,
              SUM(status <> 'OK') AS abnormal_samples,
              SUM(prev_energy IS NOT NULL AND energy_total_kwh < prev_energy) AS counter_resets,
              MIN(recorded_at) AS first_reading_at,
              MAX(recorded_at) AS last_reading_at
       FROM series
       GROUP BY day
     )
     SELECT * FROM daily
     WHERE day BETWEEN ? AND ?
     ORDER BY day ASC`,
    [device.device_id, TZ_OFFSET, localDay(from), localDay(to)],
  );

  const intervalMs = INTERVAL * 60_000;
  const days = rows.map((row) => {
    const dayStart = new Date(`${row.day}T00:00:00${TZ_OFFSET}`);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
    const effectiveStart = Math.max(dayStart.getTime(), bounds.from.getTime());
    const effectiveEnd = Math.min(dayEnd.getTime(), bounds.to.getTime() + intervalMs);
    const expected = Math.max(0, Math.round((effectiveEnd - effectiveStart) / intervalMs));
    const samples = Number(row.sample_count);
    return {
      date: row.day,
      energy_kwh: round(row.energy_kwh, 3),
      peak_power_w: round(row.peak_power_w, 0),
      avg_power_w: round(row.avg_power_w, 1),
      sample_count: samples,
      expected_samples: expected,
      coverage_pct: expected > 0 ? round((samples / expected) * 100, 1) : null,
      abnormal_samples: Number(row.abnormal_samples),
      counter_resets: Number(row.counter_resets),
      first_reading_at: formatLocal(fromDbUtc(row.first_reading_at)),
      last_reading_at: formatLocal(fromDbUtc(row.last_reading_at)),
    };
  });

  const totalEnergy = days.reduce((sum, day) => sum + (day.energy_kwh ?? 0), 0);
  const peak = days.reduce(
    (max, day) => (day.peak_power_w !== null && day.peak_power_w > max ? day.peak_power_w : max),
    null,
  );

  res.json({
    device_id: device.device_id,
    from: formatLocal(from),
    to: formatLocal(to),
    timezone: { offset: TZ_OFFSET, label: config.timezoneLabel },
    interval_minutes: INTERVAL,
    days,
    totals: {
      energy_kwh: round(totalEnergy, 3),
      peak_power_w: peak,
      days: days.length,
      samples: days.reduce((sum, day) => sum + day.sample_count, 0),
    },
  });
}
