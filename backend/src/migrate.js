import fs from 'node:fs';
import mysql from 'mysql2/promise';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { closePool, waitForDatabase } from './db.js';

const schemaPath = fileURLToPath(new URL('../db/schema.sql', import.meta.url));

export async function ensureSchema() {
  await waitForDatabase();
  const sql = fs.readFileSync(schemaPath, 'utf8');
  const connection = await mysql.createConnection({
    ...config.db,
    timezone: 'Z',
    allowPublicKeyRetrieval: true,
    multipleStatements: true,
  });
  try {
    await connection.query(sql);
  } finally {
    await connection.end();
  }
}

const isEntryPoint = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntryPoint) {
  ensureSchema()
    .then(() => console.log('[migrate] schema is up to date'))
    .then(closePool)
    .catch(async (error) => {
      console.error('[migrate] failed:', error.message);
      await closePool().catch(() => {});
      process.exit(1);
    });
}
