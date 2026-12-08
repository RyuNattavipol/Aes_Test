import { query } from '../db.js';
import { formatLocal, fromDbUtc, toDbUtc } from '../time.js';
import { parseOptionalDate } from './shared.js';

/** GET /alerts?device_id=&from=&to=&limit= */
export async function listAlerts(req, res) {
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
}
