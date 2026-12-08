import mysql from 'mysql2/promise';
import { config } from './config.js';

export const pool = mysql.createPool({
  ...config.db,
  // MySQL 8.4 defaults to caching_sha2_password. The containers talk over the
  // private Compose network, so allowing public-key retrieval is acceptable.
  allowPublicKeyRetrieval: true,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  charset: 'utf8mb4',
  // We store UTC DATETIMEs. Returning them as strings and parsing explicitly
  // avoids any driver/server timezone surprises.
  timezone: 'Z',
  dateStrings: true,
  supportBigNumbers: true,
  bigNumberStrings: false,
});

export async function query(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

export async function ping() {
  await pool.query('SELECT 1');
  return true;
}

export async function waitForDatabase({ attempts = 40, delayMs = 2000, log = console } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await ping();
      return;
    } catch (error) {
      if (attempt === attempts) throw error;
      if (attempt === 1 || attempt % 5 === 0) {
        log.warn(`[db] waiting for MySQL (${attempt}/${attempts}): ${error.message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export async function closePool() {
  await pool.end();
}
