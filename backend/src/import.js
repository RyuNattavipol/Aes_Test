import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'csv-parse/sync';
import { config } from './config.js';
import { ensureSchema } from './migrate.js';
import { closePool, pool, query } from './db.js';
import { formatLocal, toDbUtc } from './time.js';
import { notifyNewAlerts, rebuildAlertsForDevice } from './alerts.js';

const VALID_STATUS = new Set(['OK', 'FAULT', 'ERROR', 'OFFLINE', 'UNKNOWN']);
const REQUIRED_COLUMNS = ['timestamp', 'device_id', 'power_w', 'energy_total_kwh', 'voltage_v', 'status'];
const INSERT_CHUNK = 250;

function readCsv(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`CSV file not found: ${filePath}`);
  }
  const text = fs.readFileSync(filePath, 'utf8');
  const records = parse(text, {
    columns: true,
    bom: true,
    trim: true,
    skip_empty_lines: true,
    info: true,
  });
  if (records.length === 0) {
    throw new Error('CSV file contains no data rows');
  }
  const columns = Object.keys(records[0].record);
  const missing = REQUIRED_COLUMNS.filter((column) => !columns.includes(column));
  if (missing.length > 0) {
    throw new Error(`CSV is missing required column(s): ${missing.join(', ')}`);
  }
  return records;
}

/**
 * Validates one CSV row and applies conservative cleaning:
 *   - negative / unreadable power -> NULL (kept out of charts), raw value retained
 *   - voltage outside 100-400 V -> NULL
 *   - unknown status -> UNKNOWN
 * Invalid identity (timestamp/device/energy) -> row skipped.
 */
function cleanRow(entry) {
  const { record, info } = entry;
  const line = info?.lines ?? null;
  const flags = [];
  const problems = [];

  const deviceId = String(record.device_id ?? '').trim();
  if (!deviceId) problems.push('missing device_id');

  const timestampText = String(record.timestamp ?? '').trim();
  const recordedAt = new Date(timestampText);
  if (!timestampText || Number.isNaN(recordedAt.getTime())) {
    problems.push('invalid timestamp');
  }

  const energy = Number(record.energy_total_kwh);
  if (!Number.isFinite(energy) || energy < 0) {
    problems.push('invalid energy_total_kwh');
  }

  const powerText = String(record.power_w ?? '').trim();
  const rawPower = powerText === '' ? null : Number(powerText);
  let power = Number.isFinite(rawPower) ? rawPower : null;
  if (rawPower === null) {
    flags.push('missing_power');
  } else if (!Number.isFinite(rawPower)) {
    flags.push('unreadable_power');
  } else if (rawPower < 0) {
    flags.push('negative_power');
    power = null;
  }

  const voltageText = String(record.voltage_v ?? '').trim();
  let voltage = voltageText === '' ? null : Number(voltageText);
  if (voltage === null) {
    flags.push('missing_voltage');
  } else if (!Number.isFinite(voltage)) {
    flags.push('unreadable_voltage');
    voltage = null;
  } else if (voltage <= 100 || voltage > 400) {
    flags.push('voltage_out_of_range');
    voltage = null;
  }

  let status = String(record.status ?? '').trim().toUpperCase();
  if (!VALID_STATUS.has(status)) {
    if (status !== '') flags.push('unknown_status');
    status = 'UNKNOWN';
  }

  if (problems.length > 0) {
    return { error: problems.join(', '), line };
  }

  return {
    line,
    row: {
      deviceId,
      recordedAt,
      dbTimestamp: toDbUtc(recordedAt),
      power,
      rawPower: Number.isFinite(rawPower) ? rawPower : null,
      energy,
      voltage,
      status,
      flags,
    },
  };
}

async function upsertDevices(deviceIds) {
  const rows = deviceIds.map((id) => [
    id,
    id.replace(/^INV-?/i, 'Inverter ').trim() || id,
  ]);
  await query(
    `INSERT INTO devices (device_id, display_name) VALUES ?
     ON DUPLICATE KEY UPDATE display_name = VALUES(display_name)`,
    [rows],
  );
}

function chunk(array, size) {
  const chunks = [];
  for (let index = 0; index < array.length; index += size) {
    chunks.push(array.slice(index, index + size));
  }
  return chunks;
}

async function countExisting(byDevice) {
  let existing = 0;
  for (const [deviceId, rows] of byDevice) {
    const first = rows[0].row.dbTimestamp;
    const last = rows[rows.length - 1].row.dbTimestamp;
    const stored = await query(
      `SELECT recorded_at FROM readings WHERE device_id = ? AND recorded_at BETWEEN ? AND ?`,
      [deviceId, first, last],
    );
    const keys = new Set(rows.map((entry) => entry.row.dbTimestamp));
    for (const row of stored) {
      if (keys.has(row.recorded_at)) existing += 1;
    }
  }
  return existing;
}

async function upsertReadings(rows) {
  for (const batch of chunk(rows, INSERT_CHUNK)) {
    const values = batch.map((entry) => [
      entry.row.deviceId,
      entry.row.dbTimestamp,
      entry.row.power,
      entry.row.rawPower,
      entry.row.energy,
      entry.row.voltage,
      entry.row.status,
      entry.row.flags.join(','),
      config.csvPath,
      entry.line,
    ]);
    await pool.query(
      `INSERT INTO readings
         (device_id, recorded_at, power_w, power_raw_w, energy_total_kwh, voltage_v,
          status, quality_flags, source_file, source_line)
       VALUES ?
       ON DUPLICATE KEY UPDATE
         power_w = VALUES(power_w),
         power_raw_w = VALUES(power_raw_w),
         energy_total_kwh = VALUES(energy_total_kwh),
         voltage_v = VALUES(voltage_v),
         status = VALUES(status),
         quality_flags = VALUES(quality_flags),
         source_file = VALUES(source_file),
         source_line = VALUES(source_line)`,
      [values],
    );
  }
}

export function printSummary(stats) {  const pad = (label, value) => console.log(`  ${label.padEnd(22)} ${value}`);
  const line = '─'.repeat(64);
  console.log(`\n${line}\n  CSV import summary\n${line}`);
  pad('source file', stats.sourceFile);
  pad('rows parsed', stats.rowsParsed.toLocaleString('en-US'));
  pad('valid rows', stats.validRows.toLocaleString('en-US'));
  pad('unique samples', stats.uniqueSamples.toLocaleString('en-US'));
  pad('inserted', stats.inserted.toLocaleString('en-US'));
  pad('already in database', stats.existingInDb.toLocaleString('en-US'));
  pad('duplicates in file', stats.duplicatesInFile.toLocaleString('en-US'));
  pad('invalid rows skipped', stats.invalidRows.toLocaleString('en-US'));
  pad('new alert episodes', stats.newAlerts.toLocaleString('en-US'));
  pad('data gaps', stats.gaps.toLocaleString('en-US'));
  if (Object.keys(stats.qualityFixes).length > 0) {
    pad(
      'quality fixes',
      Object.entries(stats.qualityFixes)
        .map(([key, value]) => `${key}=${value}`)
        .join(', '),
    );
  }
  pad('duration', `${(stats.durationMs / 1000).toFixed(2)}s`);
  console.log(`${line}\n`);
}

async function executeImport() {
  const startedAt = new Date();
  const stats = {
    sourceFile: config.csvPath,
    rowsParsed: 0,
    validRows: 0,
    uniqueSamples: 0,
    inserted: 0,
    existingInDb: 0,
    duplicatesInFile: 0,
    invalidRows: 0,
    newAlerts: 0,
    gaps: 0,
    qualityFixes: {},
    invalidSamples: [],
    duplicateSamples: [],
    durationMs: 0,
  };

  await ensureSchema();
  const entries = readCsv(config.csvPath);
  stats.rowsParsed = entries.length;

  const unique = new Map();
  for (const entry of entries) {
    const cleaned = cleanRow(entry);
    if (cleaned.error) {
      stats.invalidRows += 1;
      if (stats.invalidSamples.length < 5) {
        stats.invalidSamples.push({ line: cleaned.line, reason: cleaned.error });
      }
      continue;
    }
    stats.validRows += 1;
    for (const flag of cleaned.row.flags) {
      stats.qualityFixes[flag] = (stats.qualityFixes[flag] ?? 0) + 1;
    }
    const key = `${cleaned.row.deviceId}|${cleaned.row.dbTimestamp}`;
    if (unique.has(key)) {
      stats.duplicatesInFile += 1;
      if (stats.duplicateSamples.length < 5) {
        stats.duplicateSamples.push({
          device_id: cleaned.row.deviceId,
          timestamp: formatLocal(cleaned.row.recordedAt),
          line: cleaned.line,
        });
      }
    }
    // Last occurrence wins; the natural key makes the DB write idempotent.
    unique.set(key, cleaned);
  }

  const rows = [...unique.values()];
  stats.uniqueSamples = rows.length;

  const byDevice = new Map();
  for (const entry of rows) {
    if (!byDevice.has(entry.row.deviceId)) byDevice.set(entry.row.deviceId, []);
    byDevice.get(entry.row.deviceId).push(entry);
  }
  for (const deviceRows of byDevice.values()) {
    deviceRows.sort((a, b) => a.row.recordedAt - b.row.recordedAt);
  }

  await upsertDevices([...byDevice.keys()]);
  stats.existingInDb = await countExisting(byDevice);
  stats.inserted = stats.uniqueSamples - stats.existingInDb;
  await upsertReadings(rows);

  const newAlerts = [];
  for (const deviceId of byDevice.keys()) {
    const created = await rebuildAlertsForDevice(deviceId);
    newAlerts.push(...created);
  }
  stats.newAlerts = newAlerts.length;

  const gapRows = await query(
    `SELECT COUNT(*) AS gaps FROM alerts WHERE kind = 'data_gap'`,
  );
  stats.gaps = Number(gapRows[0]?.gaps ?? 0);

  const finishedAt = new Date();
  stats.durationMs = finishedAt - startedAt;

  await query(
    `INSERT INTO import_runs
       (source_file, rows_parsed, unique_samples, inserted, duplicates_in_file,
        existing_in_db, invalid_rows, started_at, finished_at, duration_ms, summary, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'success')`,
    [
      config.csvPath,
      stats.rowsParsed,
      stats.uniqueSamples,
      stats.inserted,
      stats.duplicatesInFile,
      stats.existingInDb,
      stats.invalidRows,
      toDbUtc(startedAt),
      toDbUtc(finishedAt),
      stats.durationMs,
      JSON.stringify({
        quality_fixes: stats.qualityFixes,
        invalid_samples: stats.invalidSamples,
        duplicate_samples: stats.duplicateSamples,
      }),
    ],
  );

  printSummary(stats);
  await notifyNewAlerts(newAlerts);
  return stats;
}

/**
 * Import the configured CSV into MySQL. Safe to call from the server when the
 * database is empty, and re-entrant thanks to the readings natural key.
 */
export async function runImport() {
  try {
    return await executeImport();
  } catch (error) {
    try {
      const now = new Date();
      await query(
        `INSERT INTO import_runs
           (source_file, started_at, finished_at, status, error_message)
         VALUES (?, ?, ?, 'failed', ?)`,
        [config.csvPath, toDbUtc(now), toDbUtc(now), error.message],
      );
    } catch {
      // Database may be unreachable; the console error is enough.
    }
    throw error;
  }
}

const isEntryPoint =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

if (isEntryPoint) {
  runImport()
    .then(async () => {
      await closePool();
      process.exit(0);
    })
    .catch(async (error) => {
      console.error('[import] failed:', error.message);
      await closePool().catch(() => {});
      process.exit(1);
    });
}
