import { config } from './config.js';
import { pool, query } from './db.js';
import { formatLocal, fromDbUtc, toDbUtc } from './time.js';

const STATUS_SEVERITY = { OK: 0, UNKNOWN: 1, OFFLINE: 2, FAULT: 3, ERROR: 4 };

function worstStatus(a, b) {
  return (STATUS_SEVERITY[b] ?? 0) > (STATUS_SEVERITY[a] ?? 0) ? b : a;
}

function alertSeverity(status) {
  return status === 'ERROR' ? 'critical' : 'warning';
}

/**
 * Derives alert episodes from the stored readings:
 *   - device_status: consecutive non-OK samples (e.g. a FAULT run)
 *   - data_gap:      a hole wider than 3 sampling intervals
 *
 * Episodes are upserted against (device_id, kind, started_at), so re-importing
 * the same file produces no new alerts and no duplicates.
 */
export async function rebuildAlertsForDevice(deviceId) {
  const rows = await query(
    `SELECT recorded_at, status FROM readings WHERE device_id = ? ORDER BY recorded_at ASC`,
    [deviceId],
  );
  const interval = config.sampleIntervalMinutes;
  const episodes = [];
  let current = null;
  let previous = null;

  const flush = () => {
    if (!current) return;
    const durationMinutes = Math.round((current.lastAt - current.firstAt) / 60_000);
    episodes.push({
      kind: 'device_status',
      severity: alertSeverity(current.status),
      status: current.status,
      startedAt: current.firstAt,
      endedAt: current.lastAt,
      durationMinutes,
      sampleCount: current.samples,
      message: `${current.status} reported for ${durationMinutes} min (${current.samples} samples)`,
    });
    current = null;
  };

  for (const row of rows) {
    const at = fromDbUtc(row.recorded_at);

    if (previous) {
      const gapMinutes = (at - previous.at) / 60_000;
      if (gapMinutes > interval * 3) {
        flush();
        const missing = Math.max(1, Math.round(gapMinutes / interval) - 1);
        episodes.push({
          kind: 'data_gap',
          severity: 'warning',
          status: null,
          startedAt: new Date(previous.at.getTime() + interval * 60_000),
          endedAt: at,
          durationMinutes: Math.round(gapMinutes) - interval,
          sampleCount: missing,
          message: `Missing ${missing} sample(s): ${Math.round(gapMinutes) - interval} min without readings`,
        });
      }
    }

    if (row.status !== 'OK') {
      const isContiguous =
        current !== null && at.getTime() - current.lastAt.getTime() <= interval * 60_000 * 1.5;
      if (isContiguous) {
        current.lastAt = at;
        current.samples += 1;
        current.status = worstStatus(current.status, row.status);
      } else {
        flush();
        current = { status: row.status, firstAt: at, lastAt: at, samples: 1 };
      }
    } else {
      flush();
    }

    previous = { at, status: row.status };
  }
  flush();

  // Keep only episodes that still exist in the data (e.g. a re-import with a
  // filled gap should remove the stale gap alert).
  const keys = episodes.map((episode) => [episode.kind, toDbUtc(episode.startedAt)]);
  if (keys.length === 0) {
    await query('DELETE FROM alerts WHERE device_id = ?', [deviceId]);
  } else {
    const keep = keys.map(() => '(kind = ? AND started_at = ?)').join(' OR ');
    await query(
      `DELETE FROM alerts WHERE device_id = ? AND NOT (${keep})`,
      [deviceId, ...keys.flat()],
    );
  }

  const created = [];
  const existingRows = await query(
    `SELECT kind, started_at FROM alerts WHERE device_id = ?`,
    [deviceId],
  );
  const existing = new Set(
    existingRows.map((row) => `${row.kind}|${row.started_at}`),
  );

  for (const episode of episodes) {
    const startedAt = toDbUtc(episode.startedAt);
    await pool.query(
      `INSERT INTO alerts
         (device_id, kind, severity, status, started_at, ended_at, duration_minutes, sample_count, message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         severity = VALUES(severity),
         status = VALUES(status),
         ended_at = VALUES(ended_at),
         duration_minutes = VALUES(duration_minutes),
         sample_count = VALUES(sample_count),
         message = VALUES(message)`,
      [
        deviceId,
        episode.kind,
        episode.severity,
        episode.status,
        startedAt,
        toDbUtc(episode.endedAt),
        episode.durationMinutes,
        episode.sampleCount,
        episode.message,
      ],
    );
    // Detect new episodes from the pre-insert snapshot: MySQL reports
    // affectedRows=1 for an update when the client uses FOUND_ROWS.
    if (!existing.has(`${episode.kind}|${startedAt}`)) {
      created.push({
        device_id: deviceId,
        kind: episode.kind,
        severity: episode.severity,
        status: episode.status,
        started_at: formatLocal(episode.startedAt),
        ended_at: formatLocal(episode.endedAt),
        duration_minutes: episode.durationMinutes,
        message: episode.message,
      });
    }
  }

  return created;
}

/**
 * Optional bonus: POST new alert episodes to ALERT_WEBHOOK_URL
 * (Slack/Discord/LINE/any HTTP endpoint). Failures never break ingestion.
 */
export async function notifyNewAlerts(alerts) {
  if (!config.alertWebhookUrl || alerts.length === 0) return;
  try {
    const response = await fetch(config.alertWebhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'new_alerts', alerts }),
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      console.warn(`[alerts] webhook returned HTTP ${response.status}`);
    }
  } catch (error) {
    console.warn(`[alerts] webhook failed: ${error.message}`);
  }
}
