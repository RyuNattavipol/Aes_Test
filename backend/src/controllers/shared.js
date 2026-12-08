import { config } from '../config.js';
import { query } from '../db.js';
import { HttpError } from '../http.js';
import { offsetMinutes, offsetString, parseBoundary, fromDbUtc } from '../time.js';

export const INTERVAL = config.sampleIntervalMinutes;
export const TZ_OFFSET = offsetString(offsetMinutes());

export const round = (value, digits = 2) => {
  if (value === null || value === undefined || value === '') return null;
  return Number(Number(value).toFixed(digits));
};

export function parseOptionalDate(value) {
  if (value === undefined || value === '') return null;
  try {
    return parseBoundary(value);
  } catch (error) {
    throw new HttpError(400, error.message, 'INVALID_DATE');
  }
}

export async function requireDevice(deviceId) {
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

export async function deviceBounds(deviceId) {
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

export async function resolveRange(deviceId, queryParams) {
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
