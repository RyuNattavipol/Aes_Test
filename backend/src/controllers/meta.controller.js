import { config } from '../config.js';
import { query } from '../db.js';
import { formatLocal, fromDbUtc } from '../time.js';
import { INTERVAL, TZ_OFFSET } from './shared.js';

/** GET /meta */
export async function getMeta(req, res) {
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
}
