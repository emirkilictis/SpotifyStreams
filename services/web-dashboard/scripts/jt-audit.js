'use strict';
// node --env-file=../../.env scripts/jt-audit.js [--counts] [--manifest]
// Default is metadata only. Run --counts off peak or on a restored copy.
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const { databaseConfig } = require('../lib/database');
const jt = '31TPClRtHm23RisEBtV3X7';
// Include every hardcoded Spotify ID, even exclusions and other artists' pins.
// False positives cost space but an omitted edition cannot be recovered later.
const ids = [...new Set(['../server.js','../../spotify-scraper/scraper.js','../lib/dedup.js']
  .flatMap(file => fs.readFileSync(path.resolve(__dirname,file),'utf8').match(/\b[A-Za-z0-9]{22}\b/g) || []))];
const scope = `
WITH RECURSIVE
jt_albums AS (
 SELECT album_id FROM extra_scrape_albums WHERE artist_id IN ($1,'spotify:artist:'||$1)
 UNION SELECT album_id FROM album_profile_settings WHERE artist_id IN ($1,'spotify:artist:'||$1)
 UNION SELECT album_id FROM album_extra_tracks WHERE artist_id IN ($1,'spotify:artist:'||$1)
 UNION SELECT album_id FROM songs WHERE primary_artist IN ($1,'spotify:artist:'||$1)
 UNION SELECT unnest($2::text[])
),
pins AS (
 SELECT song_id FROM extra_artist_songs WHERE artist_id IN ($1,'spotify:artist:'||$1)
 UNION SELECT song_id FROM album_extra_tracks WHERE artist_id IN ($1,'spotify:artist:'||$1)
 UNION SELECT song_id FROM album_track_pins
 UNION SELECT song_id FROM album_hidden_tracks
 UNION SELECT song_id FROM hidden_songs
 UNION SELECT jsonb_array_elements(tracks)->>'id' FROM playlist_imports
   WHERE artist_id IN ($1,'spotify:artist:'||$1)
),
links AS (
 SELECT id AS src, canonical_id AS dst FROM songs WHERE canonical_id IS NOT NULL
 UNION ALL SELECT alias_id,canonical_id FROM manual_merges WHERE canonical_id IS NOT NULL
),
edges AS (SELECT src,dst FROM links UNION ALL SELECT dst,src FROM links),
seed AS MATERIALIZED (
 SELECT s.id,s.title,s.primary_artist,s.album_id,s.canonical_id,
 CASE
   WHEN s.primary_artist IN ($1,'spotify:artist:'||$1) THEN 'JT'
   WHEN s.id IN (SELECT song_id FROM pins) OR s.id=ANY($2) THEN 'pinned/hidden/static'
   WHEN s.album_id IN (SELECT album_id FROM jt_albums) THEN 'protected album'
   WHEN ta.artist_id IS NULL OR a.id IS NULL OR s.id !~ '^[A-Za-z0-9]{22}$'
     OR s.is_featured IS NOT FALSE OR s.is_solo IS NOT TRUE
     OR trim(s.title)='' OR concat_ws(' ',s.title,a.title) ~* 'timberlake|\\m(jt|feat|ft|featuring|with|remix)\\M| & '
     OR EXISTS (SELECT FROM extra_artist_songs e WHERE e.song_id=s.id)
     OR EXISTS (SELECT FROM manual_merges m WHERE m.alias_id=s.id AND m.canonical_id IS NULL)
     THEN 'uncertain'
 END AS reason
 FROM songs s LEFT JOIN albums a ON a.id=s.album_id
 LEFT JOIN tracked_artists ta ON s.primary_artist='spotify:artist:'||ta.artist_id
   AND ta.artist_id ~ '^[A-Za-z0-9]{22}$'
),
protected(id) AS (
 SELECT id FROM seed WHERE reason IS NOT NULL
 UNION SELECT e.dst FROM protected p JOIN edges e ON e.src=p.id
),
plan AS (
 SELECT seed.*, CASE WHEN p.id IS NULL THEN 'review' ELSE COALESCE(reason,'family') END AS decision
 FROM seed LEFT JOIN protected p USING(id)
)`;
const counts = scope + `,
per_song AS MATERIALIZED (
 SELECT song_id,count(*) AS n,min(recorded_date) AS first_day,max(recorded_date) AS last_day
 FROM stream_stats GROUP BY song_id
)
SELECT coalesce(decision,'orphan: keep') AS action,count(*) AS songs,
 sum(coalesce(n,0))::bigint AS snapshots,min(first_day) AS oldest,max(last_day) AS newest
FROM plan FULL JOIN per_song ON song_id=id GROUP BY 1 ORDER BY 1`;
async function run() {
  const db = new Client({...databaseConfig(),connectionTimeoutMillis:8000});
  try {
    await db.connect();
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await db.query("SET LOCAL statement_timeout='30s'");
    await db.query("SET LOCAL lock_timeout='1s'");
    await db.query('SET LOCAL max_parallel_workers_per_gather=0');
    const [size] = (await db.query(`SELECT pg_database_size(current_database())::float8 AS total,
      pg_total_relation_size('public.stream_stats')::float8 AS raw,
      coalesce(pg_total_relation_size(to_regclass('public.chart_daily_streams')),0)::float8 AS cache,
      blks_read,blks_hit,temp_bytes,stats_reset FROM pg_stat_database WHERE datname=current_database()`)).rows;
    console.log('Bytes and cumulative counters (not disk capacity or IOPS)',size);
    console.table((await db.query(`SELECT artist_id,count(*),min(recorded_date),max(recorded_date)
      FROM artist_stats WHERE artist_id IN ($1,'spotify:artist:'||$1) OR artist_name ILIKE '%timberlake%'
      GROUP BY artist_id`,[jt])).rows);
    if (process.argv.includes('--counts')) {
      const rows = (await db.query(counts,[jt,ids])).rows;
      console.table(rows);
      const total = rows.reduce((n,r)=>n+Number(r.snapshots),0);
      const review = Number(rows.find(r=>r.action==='review')?.snapshots || 0);
      if (!total || !rows.some(r=>r.action==='JT' && Number(r.snapshots)>0)) throw Error('JT missing');
      const saved = size.cache + size.raw * review / total;
      console.log('Proportional estimate ONLY after cache retirement and compact rebuild (bytes)',
        {saved,remaining:size.total-saved,freedByAudit:0});
    }
    if (process.argv.includes('--manifest')) {
      const result = await db.query(scope+' SELECT * FROM plan ORDER BY decision,id',[jt,ids]);
      for (const row of result.rows) console.log(JSON.stringify(row));
    }
    await db.query('ROLLBACK');
  } finally { await db.end(); }
}
if (require.main===module) run().catch(e=>{console.error(e.code,e.message);process.exitCode=1;});
module.exports={scope,counts,jt,ids};
