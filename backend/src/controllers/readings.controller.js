import { query } from '../db.js';
import { HttpError } from '../http.js';
import {
  formatLocal,
  fromDbUtc,
  offsetMinutes,
  toDbUtc,
} from '../time.js';
import {
  INTERVAL,
  requireDevice,
  resolveRange,
  round,
} from './shared.js';

const AUTO_BUCKETS = [300, 900, 1800, 3600, 7200, 21600, 86400];

function mapReading(row) {
  return {
    t: formatLocal(fromDbUtc(row.recorded_at)),
    power_w: round(row.power_w, 1),
    power_raw_w: round(row.power_raw_w, 1),
    energy_kwh: round(row.energy_total_kwh, 3),
    voltage_v: round(row.voltage_v, 1),
    status: row.status,
    quality_flags: row.quality_flags ? row.quality_flags.split(',').filter(Boolean) : [],
  };
}

function findGaps(points) {
  const gaps = [];
  for (let index = 1; index < points.length; index += 1) {
    const previous = Date.parse(points[index - 1].t);
    const current = Date.parse(points[index].t);
    const minutes = (current - previous) / 60_000;
    if (minutes > INTERVAL * 1.5) {
      gaps.push({
        from: points[index - 1].t,
        to: points[index].t,
        minutes: Math.round(minutes),
        missing_samples: Math.max(0, Math.round(minutes / INTERVAL) - 1),
      });
    }
  }
  return gaps;
}

function chooseBucket(requested, rawCount, rangeSeconds) {
  if (requested && requested !== 'auto' && requested !== 'raw') {
    const match = /^(\d+)\s*([smh])?$/i.exec(String(requested));
    if (!match) {
      throw new HttpError(400, '`bucket` must look like 300, "5m", "1h" or "auto"', 'INVALID_BUCKET');
    }
    const unit = match[2]?.toLowerCase();
    const seconds = Number(match[1]) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
    if (seconds < 60 || seconds > 86_400) {
      throw new HttpError(400, '`bucket` must be between 60s and 24h', 'INVALID_BUCKET');
    }
    return seconds;
  }
  if (requested === 'raw') return null;
  if (rawCount <= 2000) return null;
  const target = rangeSeconds / 1500;
  return AUTO_BUCKETS.find((bucket) => bucket >= target) ?? AUTO_BUCKETS[AUTO_BUCKETS.length - 1];
}

async function energySummary(deviceId, from, to) {
  const [aggregate] = await query(
    `SELECT COUNT(*) AS samples,
            MAX(power_w) AS peak_power_w,
            MIN(power_w) AS min_power_w,
            AVG(voltage_v) AS avg_voltage_v,
            MIN(voltage_v) AS min_voltage_v,
            MAX(voltage_v) AS max_voltage_v,
            SUM(status <> 'OK') AS abnormal_samples
     FROM readings
     WHERE device_id = ? AND recorded_at >= ? AND recorded_at <= ?`,
    [deviceId, toDbUtc(from), toDbUtc(to)],
  );
  const [last] = await query(
    `SELECT recorded_at, energy_total_kwh FROM readings
     WHERE device_id = ? AND recorded_at <= ?
     ORDER BY recorded_at DESC LIMIT 1`,
    [deviceId, toDbUtc(to)],
  );
  const [baseline] = await query(
    `SELECT recorded_at, energy_total_kwh FROM readings
     WHERE device_id = ? AND recorded_at < ?
     ORDER BY recorded_at DESC LIMIT 1`,
    [deviceId, toDbUtc(from)],
  );
  const [first] = await query(
    `SELECT energy_total_kwh FROM readings
     WHERE device_id = ? AND recorded_at >= ?
     ORDER BY recorded_at ASC LIMIT 1`,
    [deviceId, toDbUtc(from)],
  );

  let energy = null;
  if (last) {
    if (baseline) {
      // Right-labelled meter: the sample includes the interval that just ended.
      energy = Number(last.energy_total_kwh) - Number(baseline.energy_total_kwh);
    } else if (first) {
      energy = Number(last.energy_total_kwh) - Number(first.energy_total_kwh);
    }
  }

  return {
    samples: Number(aggregate?.samples ?? 0),
    energy_kwh: energy === null ? null : round(Math.max(energy, 0), 3),
    energy_source: baseline ? 'meter_delta' : 'meter_delta_partial',
    baseline_at: baseline ? formatLocal(fromDbUtc(baseline.recorded_at)) : null,
    peak_power_w: round(aggregate?.peak_power_w, 1),
    min_power_w: round(aggregate?.min_power_w, 1),
    avg_voltage_v: round(aggregate?.avg_voltage_v, 1),
    min_voltage_v: round(aggregate?.min_voltage_v, 1),
    max_voltage_v: round(aggregate?.max_voltage_v, 1),
    abnormal_samples: Number(aggregate?.abnormal_samples ?? 0),
  };
}

/** GET /readings?device_id=&from=&to=&bucket= */
export async function listReadings(req, res) {
  const device = await requireDevice(req.query.device_id);
  const range = await resolveRange(device.device_id, req.query);
  if (!range) {
    res.json({
      device_id: device.device_id,
      from: null,
      to: null,
      bucket_seconds: null,
      count: 0,
      gaps: [],
      summary: null,
      readings: [],
    });
    return;
  }

  const rangeSeconds = (range.to - range.from) / 1000;
  const [countRow] = await query(
    `SELECT COUNT(*) AS total FROM readings
     WHERE device_id = ? AND recorded_at >= ? AND recorded_at <= ?`,
    [device.device_id, toDbUtc(range.from), toDbUtc(range.to)],
  );
  const rawCount = Number(countRow?.total ?? 0);
  const bucketSeconds = chooseBucket(req.query.bucket, rawCount, rangeSeconds);

  let points;
  if (bucketSeconds) {
    const offsetSeconds = offsetMinutes() * 60;
    const rows = await query(
      `SELECT MIN(recorded_at) AS recorded_at,
              ROUND(AVG(power_w), 1) AS power_w,
              ROUND(MAX(power_w), 1) AS peak_power_w,
              ROUND(MAX(energy_total_kwh), 3) AS energy_total_kwh,
              ROUND(AVG(voltage_v), 1) AS voltage_v,
              COUNT(*) AS samples,
              SUBSTRING_INDEX(
                GROUP_CONCAT(status ORDER BY FIELD(status, 'ERROR', 'FAULT', 'OFFLINE', 'UNKNOWN', 'OK') SEPARATOR ','),
                ',', 1
              ) AS status
       FROM readings
       WHERE device_id = ? AND recorded_at >= ? AND recorded_at <= ?
       GROUP BY FLOOR((UNIX_TIMESTAMP(recorded_at) + ?) / ?)
       ORDER BY recorded_at ASC`,
      [device.device_id, toDbUtc(range.from), toDbUtc(range.to), offsetSeconds, bucketSeconds],
    );
    points = rows.map((row) => ({
      t: formatLocal(fromDbUtc(row.recorded_at)),
      power_w: round(row.power_w, 1),
      peak_power_w: round(row.peak_power_w, 1),
      energy_kwh: round(row.energy_total_kwh, 3),
      voltage_v: round(row.voltage_v, 1),
      status: row.status,
      samples: Number(row.samples),
      quality_flags: [],
    }));
  } else {
    const rows = await query(
      `SELECT recorded_at, power_w, power_raw_w, energy_total_kwh, voltage_v, status, quality_flags
       FROM readings
       WHERE device_id = ? AND recorded_at >= ? AND recorded_at <= ?
       ORDER BY recorded_at ASC`,
      [device.device_id, toDbUtc(range.from), toDbUtc(range.to)],
    );
    points = rows.map(mapReading);
  }

  res.json({
    device_id: device.device_id,
    from: formatLocal(range.from),
    to: formatLocal(range.to),
    bucket_seconds: bucketSeconds,
    count: points.length,
    gaps: bucketSeconds ? [] : findGaps(points),
    summary: await energySummary(device.device_id, range.from, range.to),
    readings: points,
  });
}
