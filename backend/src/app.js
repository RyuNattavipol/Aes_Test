import express from 'express';
import { config } from './config.js';
import { ping, query } from './db.js';
import {
  formatLocal,
  fromDbUtc,
  localDay,
  offsetMinutes,
  offsetString,
  parseBoundary,
  toDbUtc,
} from './time.js';
import { HttpError, asyncHandler } from './http.js';

const app = express();
const api = express.Router();
const INTERVAL = config.sampleIntervalMinutes;
const TZ_OFFSET = offsetString(offsetMinutes());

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

const round = (value, digits = 2) => {
  if (value === null || value === undefined || value === '') return null;
  return Number(Number(value).toFixed(digits));
};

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

function parseOptionalDate(value) {
  if (value === undefined || value === '') return null;
  try {
    return parseBoundary(value);
  } catch (error) {
    throw new HttpError(400, error.message, 'INVALID_DATE');
  }
}

async function requireDevice(deviceId) {
  if (!deviceId) {
    throw new HttpError(400, '`device_id` query parameter is required', 'MISSING_DEVICE');
  }
  const rows = await query(
    'SELECT device_id, display_name FROM devices WHERE device_id = ?',
    [deviceId],
  );
  if (rows.length === 0) {
    throw new HttpError(404, `Unknown device "${deviceId}"`, 'DEVICE_NOT_FOUND');
  }
  return rows[0];
}

async function deviceBounds(deviceId) {
  const [row] = await query(
    `SELECT MIN(recorded_at) AS first_at, MAX(recorded_at) AS last_at
     FROM readings WHERE device_id = ?`,
    [deviceId],
  );
  return {
    from: row?.first_at ? fromDbUtc(row.first_at) : null,
    to: row?.last_at ? fromDbUtc(row.last_at) : null,
  };
}

async function resolveRange(deviceId, queryParams) {
  const bounds = await deviceBounds(deviceId);
  if (!bounds.to) return null;

  const requestedTo = parseOptionalDate(queryParams.to);
  const requestedFrom = parseOptionalDate(queryParams.from);
  const to = requestedTo ?? bounds.to;
  const from = requestedFrom ?? new Date(to.getTime() - 24 * 60 * 60 * 1000);

  if (from > to) {
    throw new HttpError(400, '`from` must be earlier than `to`', 'INVALID_RANGE');
  }
  return { from, to, bounds };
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

const AUTO_BUCKETS = [300, 900, 1800, 3600, 7200, 21600, 86400];

function chooseBucket(requested, rawCount, rangeSeconds) {
  if (requested && requested !== 'auto' && requested !== 'raw') {
    const match = /^(\d+)\s*([smh])?$/i.exec(String(requested));
    if (!match) {
      throw new HttpError(400, '`bucket` must look like 300, "5m", "1h" or "auto"', 'INVALID_BUCKET');
    }
    const seconds = Number(match[1]) * (match[2]?.toLowerCase() === 'h' ? 3600 : match[2]?.toLowerCase() === 'm' ? 60 : 1);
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

api.get(
  '/health',
  asyncHandler(async (req, res) => {
    await ping();
    res.json({
      status: 'ok',
      timezone: { offset: TZ_OFFSET, label: config.timezoneLabel },
      sample_interval_minutes: INTERVAL,
    });
  }),
);

api.get(
  '/devices',
  asyncHandler(async (req, res) => {
    const rows = await query(
      `SELECT d.device_id,
              d.display_name,
              agg.first_at,
              agg.last_at,
              agg.samples,
              last_r.status AS last_status,
              last_r.power_w AS last_power_w,
              last_r.energy_total_kwh AS last_energy_kwh,
              first_r.energy_total_kwh AS first_energy_kwh,
              (SELECT COUNT(*) FROM alerts a WHERE a.device_id = d.device_id) AS alert_episodes
       FROM devices d
       LEFT JOIN (
         SELECT device_id, MIN(recorded_at) AS first_at, MAX(recorded_at) AS last_at, COUNT(*) AS samples
         FROM readings GROUP BY device_id
       ) agg ON agg.device_id = d.device_id
       LEFT JOIN readings last_r
         ON last_r.device_id = d.device_id AND last_r.recorded_at = agg.last_at
       LEFT JOIN readings first_r
         ON first_r.device_id = d.device_id AND first_r.recorded_at = agg.first_at
       ORDER BY d.device_id`,
    );

    res.json(
      rows.map((row) => ({
        device_id: row.device_id,
        display_name: row.display_name ?? row.device_id,
        first_reading_at: row.first_at ? formatLocal(fromDbUtc(row.first_at)) : null,
        last_reading_at: row.last_at ? formatLocal(fromDbUtc(row.last_at)) : null,
        last_status: row.last_status,
        last_power_w: round(row.last_power_w, 1),
        sample_count: Number(row.samples ?? 0),
        observed_energy_kwh:
          row.last_energy_kwh === null || row.first_energy_kwh === null
            ? null
            : round(Number(row.last_energy_kwh) - Number(row.first_energy_kwh), 3),
        meter_energy_kwh: round(row.last_energy_kwh, 3),
        alert_episodes: Number(row.alert_episodes ?? 0),
      })),
    );
  }),
);

api.get(
  '/readings',
  asyncHandler(async (req, res) => {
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
  }),
);

api.get(
  '/devices/:id/daily-energy',
  asyncHandler(async (req, res) => {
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
      const expected = Math.max(
        0,
        Math.round((effectiveEnd - effectiveStart) / intervalMs),
      );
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
  }),
);

api.get(
  '/alerts',
  asyncHandler(async (req, res) => {
    const conditions = [];
    const params = [];
    if (req.query.device_id) {
      conditions.push('device_id = ?');
      params.push(req.query.device_id);
    }
    const from = parseOptionalDate(req.query.from);
    const to = parseOptionalDate(req.query.to);
    if (from) {
      conditions.push('ended_at >= ?');
      params.push(toDbUtc(from));
    }
    if (to) {
      conditions.push('started_at <= ?');
      params.push(toDbUtc(to));
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);

    const rows = await query(
      `SELECT device_id, kind, severity, status, started_at, ended_at,
              duration_minutes, sample_count, message
       FROM alerts
       ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY started_at DESC, device_id ASC
       LIMIT ${limit}`,
      params,
    );

    res.json({
      count: rows.length,
      alerts: rows.map((row) => ({
        device_id: row.device_id,
        kind: row.kind,
        severity: row.severity,
        status: row.status,
        started_at: formatLocal(fromDbUtc(row.started_at)),
        ended_at: formatLocal(fromDbUtc(row.ended_at)),
        duration_minutes: Number(row.duration_minutes),
        sample_count: Number(row.sample_count),
        message: row.message,
      })),
    });
  }),
);

api.get(
  '/meta',
  asyncHandler(async (req, res) => {
    const deviceRows = await query(
      `SELECT device_id, MIN(recorded_at) AS first_at, MAX(recorded_at) AS last_at, COUNT(*) AS samples
       FROM readings GROUP BY device_id ORDER BY device_id`,
    );
    const [issueRow] = await query(
      `SELECT COUNT(*) AS total,
              SUM(status <> 'OK') AS abnormal,
              SUM(quality_flags LIKE '%negative_power%') AS negative_power,
              SUM(quality_flags LIKE '%voltage_out_of_range%') AS bad_voltage,
              SUM(quality_flags LIKE '%unknown_status%') AS unknown_status
       FROM readings`,
    );
    const alertRows = await query(
      `SELECT kind, COUNT(*) AS episodes FROM alerts GROUP BY kind`,
    );
    const [lastImport] = await query(
      `SELECT id, source_file, rows_parsed, inserted, duplicates_in_file, existing_in_db,
              invalid_rows, finished_at, duration_ms, summary, status, error_message
       FROM import_runs ORDER BY id DESC LIMIT 1`,
    );

    let expected = 0;
    for (const row of deviceRows) {
      if (!row.first_at || !row.last_at) continue;
      const minutes = (fromDbUtc(row.last_at) - fromDbUtc(row.first_at)) / 60_000;
      expected += Math.round(minutes / INTERVAL) + 1;
    }
    const samples = Number(issueRow?.total ?? 0);
    const episodes = Object.fromEntries(
      alertRows.map((row) => [row.kind, Number(row.episodes)]),
    );

    res.json({
      timezone: { offset: TZ_OFFSET, label: config.timezoneLabel },
      sample_interval_minutes: INTERVAL,
      dataset: {
        devices: deviceRows.length,
        readings: samples,
        from: deviceRows[0]?.first_at ? formatLocal(fromDbUtc(deviceRows[0].first_at)) : null,
        to: deviceRows[0]?.last_at ? formatLocal(fromDbUtc(deviceRows[0].last_at)) : null,
      },
      expected_samples: expected,
      missing_samples: Math.max(0, expected - samples),
      issues: {
        duplicate_rows: Number(lastImport?.duplicates_in_file ?? 0),
        negative_power_samples: Number(issueRow?.negative_power ?? 0),
        abnormal_status_samples: Number(issueRow?.abnormal ?? 0),
        bad_voltage_samples: Number(issueRow?.bad_voltage ?? 0),
        data_gap_episodes: episodes.data_gap ?? 0,
        device_status_episodes: episodes.device_status ?? 0,
      },
      last_import: lastImport
        ? {
            id: lastImport.id,
            source_file: lastImport.source_file,
            rows_parsed: Number(lastImport.rows_parsed),
            inserted: Number(lastImport.inserted),
            duplicates_in_file: Number(lastImport.duplicates_in_file),
            invalid_rows: Number(lastImport.invalid_rows),
            finished_at: formatLocal(fromDbUtc(lastImport.finished_at)),
            duration_ms: Number(lastImport.duration_ms),
            status: lastImport.status,
            summary:
              typeof lastImport.summary === 'string'
                ? JSON.parse(lastImport.summary)
                : lastImport.summary,
          }
        : null,
    });
  }),
);

app.use('/api', api);
app.use('/', api);

app.use((req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: `No route for ${req.method} ${req.path}` } });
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

export { app };
