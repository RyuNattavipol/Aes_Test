import { query } from '../db.js';
import { formatLocal, fromDbUtc } from '../time.js';
import { round } from './shared.js';

/** GET /devices */
export async function listDevices(req, res) {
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
}
