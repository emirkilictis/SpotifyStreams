'use strict';

const { Client } = require('pg');
const { databaseConfig } = require('../lib/database');
const { scope, jt, ids } = require('./jt-audit');

const triggerBytes = 450_000_000;
const targetBytes = 400_000_000;
const sizeSQL = `SELECT pg_database_size(current_database()) AS total,
  pg_total_relation_size('public.stream_stats') AS history,
  COALESCE(pg_total_relation_size(to_regclass('public.chart_daily_streams')),0) AS retired`;

async function compact(db, { apply = false, retireCharts = false } = {}) {
  const { rows: [initial] } = await db.query(sizeSQL);
  if (Number(initial.total) < triggerBytes && !retireCharts) {
    return { bytes: Number(initial.total), action: 'below threshold' };
  }
  await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
  try {
    await db.query("SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '900s'; SET LOCAL max_parallel_workers_per_gather = 0; SET LOCAL work_mem = '32MB'");
    if (apply) {
      const { rows: [scraper] } = await db.query(
        "SELECT status, updated_at FROM scraper_status WHERE id=1");
      if (scraper?.status && scraper.status !== 'idle'
          && Date.now() - new Date(scraper.updated_at).getTime() < 60 * 60 * 1000) {
        await db.query('ROLLBACK');
        return { bytes: Number(initial.total), action: 'deferred while scraper is active' };
      }
      // Freeze the classification and observations while replacing table contents.
      await db.query(`LOCK TABLE public.songs, public.albums, public.tracked_artists,
        public.extra_scrape_albums, public.extra_artist_songs, public.album_extra_tracks,
        public.album_profile_settings, public.album_track_pins, public.album_hidden_tracks,
        public.hidden_songs, public.manual_merges, public.playlist_imports IN SHARE MODE`);
      await db.query('LOCK TABLE public.stream_stats IN ACCESS EXCLUSIVE MODE');
    }
    const { rows: [size] } = await db.query(sizeSQL);
    if (Number(size.total) < triggerBytes && !retireCharts) {
      await db.query('ROLLBACK');
      return { bytes: Number(size.total), action: 'below threshold' };
    }
    await db.query(`CREATE TEMP TABLE retention_candidates ON COMMIT DROP AS
      ${scope} SELECT id FROM plan WHERE decision='review'`, [jt, ids]);
    await db.query('CREATE UNIQUE INDEX ON retention_candidates (id)');
    await db.query('ANALYZE retention_candidates');
    await db.query(`CREATE TEMP TABLE removable ON COMMIT DROP AS
      WITH ranked AS (
        SELECT ss.id, ss.song_id, ss.recorded_date, ss.baseline_only,
          row_number() OVER (PARTITION BY ss.song_id ORDER BY ss.recorded_date DESC, ss.id DESC) AS recent_rank,
          row_number() OVER (PARTITION BY ss.song_id ORDER BY ss.recorded_date, ss.id) AS first_rank,
          row_number() OVER (PARTITION BY ss.song_id ORDER BY ss.stream_count DESC, ss.recorded_date DESC, ss.id DESC) AS peak_rank,
          row_number() OVER (PARTITION BY ss.song_id, ss.recorded_date >= CURRENT_DATE - 35
            ORDER BY ss.recorded_date DESC, ss.id DESC) AS boundary_rank
        FROM public.stream_stats ss JOIN retention_candidates p ON p.id=ss.song_id
      )
      SELECT id, recorded_date FROM ranked
      WHERE recorded_date < CURRENT_DATE - 35 AND recent_rank > 8
        AND first_rank > 2 AND peak_rank > 1 AND boundary_rank > 1 AND NOT baseline_only`);

    const { rows: [counts] } = await db.query(`SELECT
      (SELECT count(*) FROM public.stream_stats) AS total,
      (SELECT count(*) FROM removable) AS removable`);
    const history = Number(size.history);
    const overhead = Number(size.total) - history - (retireCharts ? Number(size.retired) : 0);
    const estimatedBytesPerRow = history / Math.max(1, Number(counts.total));
    const excess = Math.max(0, overhead + history - targetBytes);
    const remove = Math.min(Number(counts.removable), Math.ceil(excess / estimatedBytesPerRow));

    if (!apply || (!remove && !retireCharts)) {
      await db.query('ROLLBACK');
      return { bytes: Number(size.total), eligible: Number(counts.removable), remove,
        estimatedBytes: Math.round(overhead + history - remove * estimatedBytesPerRow) };
    }

    if (remove) {
      await db.query(`CREATE TEMP TABLE kept (LIKE public.stream_stats) ON COMMIT DROP`);
      await db.query(`INSERT INTO kept
        SELECT ss.* FROM public.stream_stats ss LEFT JOIN
          (SELECT id FROM removable ORDER BY recorded_date, id LIMIT $1) cut USING(id)
        WHERE cut.id IS NULL ORDER BY ss.id`, [remove]);
      const { rows: [check] } = await db.query('SELECT count(*) AS count FROM kept');
      if (Number(check.count) !== Number(counts.total) - remove) throw Error('Unexpected retained row count');
      await db.query('TRUNCATE public.stream_stats CONTINUE IDENTITY');
      const result = await db.query('INSERT INTO public.stream_stats SELECT * FROM kept ORDER BY id');
      if (result.rowCount !== Number(check.count)) throw Error('Incomplete rebuild');
      const { rows: [proof] } = await db.query(`SELECT EXISTS (
        SELECT FROM public.stream_stats ss FULL JOIN kept k USING(id)
        WHERE ROW(ss.*) IS DISTINCT FROM ROW(k.*)) AS mismatch`);
      if (proof.mismatch) throw Error('Rebuilt history differs from retained observations');
    }
    if (retireCharts) await db.query('DROP MATERIALIZED VIEW IF EXISTS public.chart_daily_streams');
    await db.query('COMMIT');
    return { removed: remove, ...(await db.query(sizeSQL)).rows[0] };
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    if (error.code === '55P03' && apply) {
      return { bytes: Number(initial.total), action: 'deferred because database is busy' };
    }
    throw error;
  }
}

module.exports = { compact };
if (require.main === module) {
  const db = new Client({ ...databaseConfig(), connectionTimeoutMillis: 8000 });
  (async () => {
    await db.connect();
    try {
      console.log(await compact(db, {
        apply: process.argv.includes('--apply'),
        retireCharts: process.argv.includes('--retire-charts'),
      }));
    } finally {
      await db.end();
    }
  })().catch(error => { console.error(error.code, error.message); process.exitCode = 1; });
}
