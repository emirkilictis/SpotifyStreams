'use strict';
// Run against the explicitly isolated restore, never the production connection.
// Rebuild stream_stats and retire the chart cache in a transaction, then roll
// the entire experiment back. Never infer actual production disk reclamation
// from an estimate on this scratch cluster.
const assert = require('node:assert/strict');
const {scope, jt, ids} = require('./jt-audit');

async function rehearse(db) {
  const { rows: [connection] } = await db.query(
    `SELECT inet_server_addr() IS NULL AS local_socket,
      current_user = 'jt_restore' AND current_database() = 'postgres' AS expected_target`);
  assert(connection.local_socket && connection.expected_target,
    'Rehearsal requires the isolated jt_restore PostgreSQL cluster');
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try {
    await db.query("SET LOCAL lock_timeout='2s'");
    await db.query("SET LOCAL statement_timeout='180s'");
    await db.query("SET LOCAL search_path=pg_temp,public");
    await db.query(`CREATE TEMP TABLE decisions ON COMMIT DROP AS
      ${scope} SELECT id,decision FROM plan`,[jt,ids]);
    const {rows:[check]} = await db.query(`
      SELECT count(*) FILTER (WHERE decision='JT') AS direct,
        count(*) FILTER (WHERE decision='review') AS candidates,
        count(*) FILTER (WHERE decision IS NULL) AS missing
      FROM public.stream_stats ss LEFT JOIN decisions d ON ss.song_id=d.id`);
    assert(Number(check.direct)>0 && Number(check.candidates)>0 && Number(check.missing)===0,
      'No JT history, no candidates or unclassified history');
    // Copy the same columns and index definitions. Preserve IDs, timestamps and baseline flags.
    await db.query('CREATE TEMP TABLE compact (LIKE public.stream_stats INCLUDING INDEXES) ON COMMIT DROP');
    await db.query(`INSERT INTO compact SELECT ss.* FROM public.stream_stats ss
      JOIN decisions d ON d.id=ss.song_id WHERE d.decision<>'review' ORDER BY ss.id`);
    const {rows:[comparison]} = await db.query(`
      SELECT count(*) AS mismatches FROM public.stream_stats ss
      FULL JOIN compact c USING(id)
      LEFT JOIN decisions d ON d.id=ss.song_id
      WHERE ss.id IS NULL OR CASE WHEN d.decision='review' THEN c.id IS NOT NULL
        ELSE c.id IS NULL OR ROW(ss.*) IS DISTINCT FROM ROW(c.*) END`);
    assert.equal(Number(comparison.mismatches),0);
    const {rows:[sizes]} = await db.query(`
      SELECT pg_total_relation_size('pg_temp.compact') AS compact_bytes,
       pg_total_relation_size('public.stream_stats') AS original_bytes,
       count(*) AS kept FROM compact`);
    const {rows:[before]} = await db.query(`SELECT
      pg_database_size(current_database()) AS scratch_bytes,
      COALESCE(pg_total_relation_size(to_regclass('public.chart_daily_streams')),0) AS cache_bytes`);
    // Explicitly prove that no database view depends on the retired cache.
    // Never use CASCADE: a dependency must abort the rehearsal instead.
    await db.query('DROP MATERIALIZED VIEW IF EXISTS public.chart_daily_streams');
    // Keep the original table identity, foreign keys, RLS, and existing views.
    // No CASCADE. A foreign-key dependency that disallows TRUNCATE aborts the trial.
    await db.query('TRUNCATE public.stream_stats CONTINUE IDENTITY');
    await db.query('INSERT INTO public.stream_stats SELECT * FROM compact ORDER BY id');
    const { rows: [rebuilt] } = await db.query(`
      SELECT pg_total_relation_size('public.stream_stats') AS rebuilt_bytes,
        (SELECT count(*) FROM public.stream_stats ss FULL JOIN compact c USING(id)
          WHERE ss.id IS NULL OR c.id IS NULL OR ROW(ss.*) IS DISTINCT FROM ROW(c.*))
          AS rebuilt_mismatches`);
    assert.equal(Number(rebuilt.rebuilt_mismatches), 0);
    // The temporary copy is included in scratch_bytes. PostgreSQL can retain
    // old relation files until COMMIT, so do not use pg_database_size directly
    // after TRUNCATE as the predicted compact size.
    const projected_scratch_bytes = Number(before.scratch_bytes)
      - Number(sizes.compact_bytes) - Number(sizes.original_bytes)
      - Number(before.cache_bytes) + Number(rebuilt.rebuilt_bytes);
    return {...check,...comparison,...sizes,...before,...rebuilt,
      projected_scratch_bytes,
      below_500_decimal_mb: projected_scratch_bytes < 500_000_000};
  } finally {
    await db.query('ROLLBACK');
  }
}
module.exports={rehearse};
