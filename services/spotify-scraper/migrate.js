const { databaseConfig } = require('../web-dashboard/lib/database');
require('dotenv').config({ path: '../../.env' });
const fs   = require('fs');
const path = require('path');
const { Pool } = require('pg');

const pool = new Pool({ ...databaseConfig() });

async function migrate() {
  const dir   = path.join(__dirname, 'migrations');
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
  const client = await pool.connect();
  try {
    for (const f of files) {
      // Historical DDL is retained for restore tests only. Never recreate the retired copy.
      if (f === '029_chart_daily_streams.sql') continue;
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      console.log(`[migrate] Applying ${f}...`);
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('COMMIT');
    }
    console.log('[migrate] All migrations applied.');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

migrate().catch(err => { console.error('[migrate] FAILED:', err.message); process.exit(1); });
