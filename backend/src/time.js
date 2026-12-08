import { config } from './config.js';

const ZONE_RE = /(?:[zZ]|[+-]\d{2}:?\d{2})$/;
const OFFSET_RE = /^([+-])(\d{2}):?(\d{2})$/;

export function parseOffsetMinutes(offset) {
  const match = OFFSET_RE.exec(String(offset).trim());
  if (!match) {
    throw new Error(`Invalid UTC offset "${offset}", expected e.g. "+07:00"`);
  }
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3]));
}

const OFFSET_MINUTES = parseOffsetMinutes(config.timezoneOffset);

export function offsetMinutes() {
  return OFFSET_MINUTES;
}

/** "+07:00" / "-05:00" for SQL CONVERT_TZ and API output. */
export function offsetString(minutes = OFFSET_MINUTES) {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/** ISO-8601 with offset, e.g. "2026-12-01T06:05:00+07:00". */
export function formatLocal(date, minutes = OFFSET_MINUTES) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  const shifted = new Date(date.getTime() + minutes * 60_000);
  return `${shifted.toISOString().slice(0, 19)}${offsetString(minutes)}`;
}

/** "2026-12-01 06:05:00.000" (UTC) for MySQL DATETIME(3). */
export function toDbUtc(date) {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

/** Parses a MySQL DATETIME string that we stored as UTC. */
export function fromDbUtc(value) {
  if (value instanceof Date) return value;
  return new Date(`${String(value).replace(' ', 'T')}Z`);
}

/**
 * Parses an API boundary. Values without an offset are interpreted in the
 * application timezone, which is what the browser's <input type="datetime-local">
 * produces.
 */
export function parseBoundary(value, minutes = OFFSET_MINUTES) {
  const raw = String(value).trim();
  // Accept a plain date as local midnight, which is convenient for curl.
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00` : raw;
  const candidate = ZONE_RE.test(normalized) ? normalized : `${normalized}${offsetString(minutes)}`;
  const date = new Date(candidate);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid date "${value}"`);
  }
  return date;
}

export function localDay(date, minutes = OFFSET_MINUTES) {
  return formatLocal(date, minutes).slice(0, 10);
}
