'use strict';
// Run off peak with PostgreSQL server + client binaries on PATH, and a private
// directory outside the repository on an encrypted disk. Only public is backed up.
// node --env-file=../../.env scripts/jt-backup.js /absolute/private/directory
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { databaseConfig } = require('../lib/database');
const { counts, jt, ids } = require('./jt-audit');
const exec = promisify(execFile);
const env = { PATH: process.env.PATH, LANG: 'C' };
const local = (bin,args) => exec(bin,args,{env});
const quoteIdentifier = value => '"' + value.replace(/"/g, '""') + '"';
async function publicTables(client) {
  const { rows } = await client.query(`
    SELECT tablename FROM pg_catalog.pg_tables
    WHERE schemaname = 'public'
    ORDER BY tablename`);
  return rows.map(row => row.tablename);
}
async function fingerprint(client) {
  const results = {};
  for (const table of await publicTables(client)) {
    // Order-independent. Two independent 64-bit sums avoid a large string_agg/sort.
    results[table] = (await client.query(`SELECT count(*) AS rows,
      sum(hashtextextended(to_jsonb(t)::text, 1)) AS h1,
      sum(hashtextextended(to_jsonb(t)::text, 2)) AS h2 FROM public.${quoteIdentifier(table)} t`)).rows[0];
  }
  return results;
}
async function main() {
  process.umask(0o077);
  const parent = fs.realpathSync(process.argv[2]);
  const root = fs.realpathSync(path.resolve(__dirname,'../../..'));
  if (parent===root || parent.startsWith(root+path.sep)) throw Error('Backup must be outside repository');
  const config = databaseConfig();
  const url = new URL(config.connectionString);
  if (!url.hostname.endsWith('.pooler.supabase.com') || (url.port && url.port!=='5432')) {
    throw Error('Use Supabase session pooler on 5432');
  }
  const source = new Client({...config,connectionTimeoutMillis:8000});
  let target, cluster, started=false;
  try {
    await source.connect();
    await source.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await source.query("SET LOCAL TIME ZONE 'UTC'; SET LOCAL statement_timeout='120s'; SET LOCAL max_parallel_workers_per_gather=0");
    const version = Number((await source.query('SHOW server_version_num')).rows[0].server_version_num);
    const { rows: [sourceSizes] } = await source.query(`SELECT
      pg_database_size(current_database()) AS database_bytes,
      pg_total_relation_size('public.stream_stats') AS stream_stats_bytes,
      COALESCE(pg_total_relation_size(to_regclass('public.chart_daily_streams')),0) AS cache_bytes`);
    for (const bin of ['postgres','pg_ctl','pg_dump','pg_restore','initdb']) {
      const {stdout} = await local(bin,['--version']);
      if (!stdout.includes(' '+Math.floor(version/10000)+'.')) throw Error('Need matching PostgreSQL major version');
    }
    const out = fs.mkdtempSync(path.join(parent,'spotify-private-'));
    const archive = path.join(out,'public.dump');
    console.log('Unverified until verified.json exists',out);
    const snapshot = (await source.query('SELECT pg_export_snapshot() AS id')).rows[0].id;
    // Preserve ownership and grants in the archive for subsequent recovery.
    // Ignore them only in the isolated restore.
    await exec('pg_dump',['-Fc','--schema=public',
      '--lock-wait-timeout=3s','--snapshot='+snapshot,'-f',archive],{env:{...env,
      PGUSER:decodeURIComponent(url.username),PGPASSWORD:decodeURIComponent(url.password),
      PGHOST:url.hostname,PGPORT:'5432',PGDATABASE:decodeURIComponent(url.pathname.slice(1)),
      PGSSLMODE:'verify-full',PGSSLROOTCERT:path.resolve(__dirname,'../certs/supabase-prod-ca-2021.crt')}});
    const expected = await fingerprint(source);
    await source.query('ROLLBACK');
    cluster=fs.mkdtempSync(path.join(os.tmpdir(),'jt-pg-'));
    const data=path.join(cluster,'data');
    await local('initdb',['-D',data,'-U','jt_restore','--auth-local=trust','--auth-host=reject','-E','UTF8','--no-locale']);
    await local('pg_ctl',['-D',data,'-l',path.join(cluster,'postgres.log'),'-o',`-h '' -k '${cluster}'`,'-w','start']);
    started=true;
    await local('pg_restore',['--exit-on-error','--no-owner','--no-privileges','-h',cluster,'-U','jt_restore','-d','postgres',archive]);
    target=new Client({host:cluster,user:'jt_restore',database:'postgres',ssl:false});
    await target.connect();
    await target.query("SET TIME ZONE 'UTC'");
    assert.deepEqual(await fingerprint(target),expected);
    const report=(await target.query(counts,[jt,ids])).rows;
    assert(report.some(row=>row.action==='JT' && Number(row.snapshots)>0));
    const sha=createHash('sha256');
    for await (const bytes of fs.createReadStream(archive)) sha.update(bytes);
    const checksum = sha.digest('hex');
    console.table(report);
    const rehearsal = await require('./jt-rehearsal').rehearse(target);
    // Relation sizes include their indexes. Apply the measured scratch-table
    // rebuild to the live size without double-counting the original indexes.
    rehearsal.projected_live_bytes = Number(sourceSizes.database_bytes)
      - Number(sourceSizes.stream_stats_bytes) - Number(sourceSizes.cache_bytes)
      + Number(rehearsal.rebuilt_bytes);
    rehearsal.projected_live_below_500_decimal_mb = rehearsal.projected_live_bytes < 500_000_000;
    fs.writeFileSync(path.join(out,'rehearsal.json'),JSON.stringify(rehearsal,null,2));
    fs.writeFileSync(path.join(out,'verified.json'),JSON.stringify({sha256:checksum,expected,report,sourceSizes},null,2));
    console.log('Restored copy only',rehearsal);
    if (!rehearsal.below_500_decimal_mb || !rehearsal.projected_live_below_500_decimal_mb) {
      throw Error('Backup verified, but compact size estimate is not below 500 MB; do not clean production');
    }
  } finally {
    await source.end();
    if (target) await target.end();
    if (started) await local('pg_ctl',['-D',path.join(cluster,'data'),'-w','stop']);
    if (cluster) fs.rmSync(cluster,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e.code || 'Backup failed',e.message.split('\n')[0]);process.exitCode=1;});
