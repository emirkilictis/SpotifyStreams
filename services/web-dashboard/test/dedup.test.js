'use strict';
// Unit tests for the canonical deduplication logic (services/spotify-scraper/dedup.js).
// Drives the real dedupCanonical() with a fake pg client: the SELECT returns
// canned song rows, and every "UPDATE songs SET canonical_id = $1 WHERE id = $2"
// is captured as an alias -> canonical assignment. No database needed.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { dedupCanonical } = require('../../spotify-scraper/dedup');

// Tüm canlı şarkıların son snapshot tarihi.
const TODAY = new Date('2026-06-13');
const FROZEN_DATE = new Date('2026-05-26');        // ~18 gün geride — herkes için frozen
const STALE_2D    = new Date('2026-06-11');        // 2 gün geride — default için frozen, SKZ override için değil
const STALE_5D    = new Date('2026-06-08');        // 5 gün geride — default + SKZ default için frozen, SKZ override için DEĞİL
const SKZ_ARTIST  = 'spotify:artist:2dIgFjalVxs4ThymZ67YCE';

function makeFakeClient(rows, manualMerges = []) {
  const assignments = {}; // aliasId -> canonicalId
  const client = {
    assignments,
    async query(text, params) {
      const t = String(text).replace(/\s+/g, ' ').trim();
      if (/SELECT MAX\(recorded_date\) AS max_d/i.test(t)) {
        return { rows: [{ max_d: TODAY }] };
      }
      if (/FROM manual_merges/i.test(t)) return { rows: manualMerges };
      // Named-artist seti DB'den okunur; testte boş dön ki dedup hardcoded
      // fallback set'e düşsün (fixture'daki named bucket'lar = SKZ/Gaga).
      if (/FROM tracked_artists/i.test(t)) return { rows: [] };
      // Chain-flatten step reads the live alias→canonical state, so reflect the
      // assignments made so far in this run (not the static input fixture).
      if (/SELECT id, canonical_id FROM songs WHERE canonical_id IS NOT NULL/i.test(t)) {
        return { rows: Object.entries(assignments).map(([id, canonical_id]) => ({ id, canonical_id })) };
      }
      if (/^SELECT/i.test(t)) return { rows };
      if (/UPDATE songs SET canonical_id = NULL/i.test(t)) return { rowCount: 0 };
      if (/UPDATE songs s SET canonical_id = v\.canon/i.test(t)) {
        params[0].forEach((id, i) => { assignments[id] = params[1][i]; });
        return { rowCount: params[0].length };
      }
      if (/UPDATE songs SET canonical_id = \$1 WHERE id = \$2/i.test(t)) {
        assignments[params[1]] = params[0];
        return { rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return client;
}

const D = (s) => new Date(s);
// Canlı linked kopya: sayaç drift toleransı içinde, snapshot bugünden.
const live = (streams) => ({ max_streams: streams, last_date: TODAY });
const frozen = (streams) => ({ max_streams: streams, last_date: FROZEN_DATE });

// Representative fixture covering each grouping rule. Distinct normalized
// titles keep the groups from interfering with one another.
const ROWS = [
  // "my love": linked kopya — sayaçlar drift içinde (%0.05) -> merge; older own wins.
  { id: 'aaa', title: 'My Love', duration_ms: 270000, is_featured: false, album_id: 'al1', primary_artist: 'art1', release_date: D('2006-09-11'), ...live(100_000_000) },
  { id: 'bbb', title: 'My Love (Single Version)', duration_ms: 271000, is_featured: false, album_id: 'al2', primary_artist: 'art1', release_date: D('2007-01-01'), ...live(100_050_000) },

  // "give it to me": same title, durations 22s apart -> must NOT merge.
  { id: 'ccc', title: 'Give It To Me', duration_ms: 234026, is_featured: true, album_id: 'al3', primary_artist: 'art1', release_date: D('2007-01-01'), ...live(200) },
  { id: 'ddd', title: 'Give It To Me', duration_ms: 212013, is_featured: true, album_id: 'al3', primary_artist: 'art1', release_date: D('2007-01-01'), ...live(200) },

  // "forever": own (is_featured=false) beats featured even though it's newer.
  { id: 'hhh', title: 'Forever', duration_ms: 200000, is_featured: true, album_id: 'al4', primary_artist: 'art1', release_date: D('2010-01-01'), ...live(300) },
  { id: 'iii', title: 'Forever', duration_ms: 200000, is_featured: false, album_id: 'al5', primary_artist: 'art1', release_date: D('2012-01-01'), ...live(300) },

  // "halo": a (Live) version must stay separate from the studio cut.
  { id: 'eee', title: 'Halo', duration_ms: 240000, is_featured: false, album_id: 'al6', primary_artist: 'art1', release_date: D('2008-01-01'), ...live(400) },
  { id: 'fff', title: 'Halo (Live)', duration_ms: 240000, is_featured: false, album_id: 'al7', primary_artist: 'art1', release_date: D('2009-01-01'), ...live(400) },

  // "miroh": bağımsız sayaçlı canlı re-recording (SKZ vakası) -> must NOT merge.
  { id: 'kkk', title: 'MIROH', duration_ms: 300000, is_featured: false, album_id: 'al8', primary_artist: 'art1', release_date: D('2019-01-01'), ...live(197_900_000) },
  { id: 'lll', title: 'MIROH', duration_ms: 300000, is_featured: false, album_id: 'al9', primary_artist: 'art1', release_date: D('2020-01-01'), ...live(56_300_000) },

  // "cry me a river": sayaçlar farklı AMA biri donmuş (FSLS standard vakası) -> merge.
  { id: 'mmm', title: 'Cry Me A River', duration_ms: 290000, is_featured: false, album_id: 'al10', primary_artist: 'art1', release_date: D('2002-01-01'), ...live(1_000_000_000) },
  { id: 'nnn', title: 'Cry Me A River', duration_ms: 290000, is_featured: false, album_id: 'al11', primary_artist: 'art1', release_date: D('2003-01-01'), ...frozen(900_000_000) },

  // "all over again": EXACT same playcount but 5.5s apart (>4s default tol) ->
  // must merge via the wider exact-match tolerance (JT "(Another Song)" case).
  { id: 'aoa1', title: 'All Over Again', duration_ms: 346000, is_featured: false, album_id: 'al20', primary_artist: 'art1', release_date: D('2006-01-01'), ...live(14_285_682) },
  { id: 'aoa2', title: 'All Over Again', duration_ms: 351500, is_featured: false, album_id: 'al21', primary_artist: 'art1', release_date: D('2006-01-02'), ...live(14_285_682) },

  // "spotlight": aynı title+duration ama FARKLI dashboard bucket'ları -> must NOT merge.
  { id: 'sk1', title: 'Spotlight', duration_ms: 210000, is_featured: false, album_id: 'al12', primary_artist: 'spotify:artist:2dIgFjalVxs4ThymZ67YCE', release_date: D('2018-01-01'), ...live(500) },
  { id: 'gg1', title: 'Spotlight', duration_ms: 210000, is_featured: false, album_id: 'al13', primary_artist: 'spotify:artist:1HY2Jd0NmPuamShAr6KMms', release_date: D('2019-01-01'), ...live(500) },

  // NEVER_MERGE id stays independent even with an identical sibling.
  { id: '6ToFxXRBtl5TJFEyIoYK3f', title: 'Mirrors', duration_ms: 300000, is_featured: false, album_id: 'al8', primary_artist: 'art1', release_date: D('2013-01-01'), ...live(700) },
  { id: 'jjj', title: 'Mirrors', duration_ms: 300000, is_featured: false, album_id: 'al9', primary_artist: 'art1', release_date: D('2013-01-01'), ...live(700) },

  // FORCE_CANONICAL: this id is always pinned to a specific canonical.
  { id: '2iWljCivLjWnLkwItPZdRV', title: 'Unique Force Track', duration_ms: 180000, is_featured: false, album_id: 'al10', primary_artist: 'art1', release_date: D('2007-01-01'), ...live(800) },

  // "goals": default artist, drift büyük (%7.7) AMA kopya 2 gün geride.
  // Default frozen eşiği 1 gün -> frozen -> merge (LISA FIFA WC vakası).
  { id: 'g1', title: 'Goals', duration_ms: 180000, is_featured: false, album_id: 'al14', primary_artist: 'art1', release_date: D('2026-01-01'), max_streams: 14_930_000, last_date: TODAY },
  { id: 'g2', title: 'Goals', duration_ms: 180000, is_featured: false, album_id: 'al15', primary_artist: 'art1', release_date: D('2026-01-02'), max_streams: 13_780_000, last_date: STALE_2D },

  // "domino": SKZ artist, drift büyük, kopya 5 gün geride.
  // SKZ frozen eşiği 7 gün -> frozen DEĞİL -> drift büyük olduğu için merge edilmez.
  // Eğer override yoksa default 1 gün eşiği frozen sayardı ve yanlışlıkla birleştirirdi.
  { id: 'dom1', title: 'Domino', duration_ms: 200000, is_featured: false, album_id: 'al16', primary_artist: SKZ_ARTIST, release_date: D('2018-01-01'), max_streams: 80_000_000, last_date: TODAY },
  { id: 'dom2', title: 'Domino', duration_ms: 200000, is_featured: false, album_id: 'al17', primary_artist: SKZ_ARTIST, release_date: D('2020-01-01'), max_streams: 40_000_000, last_date: STALE_5D },
];

test('dedupCanonical groups duplicates and picks the right canonical', async () => {
  const client = makeFakeClient(ROWS);
  const { canonicalCount, aliasCount } = await dedupCanonical(client);
  const a = client.assignments;

  // my love: older own track is canonical (linked pair, drift within tolerance)
  assert.equal(a['bbb'], 'aaa', 'single version should alias to the original');

  // forever: own beats featured regardless of release date
  assert.equal(a['hhh'], 'iii', 'featured copy should alias to the own version');

  // cry me a river: frozen copy merges into the live canonical
  assert.equal(a['nnn'], 'mmm', 'frozen copy should merge into canonical');

  // all over again: exact-playcount copies 5.5s apart merge via the wider tolerance
  assert.equal(a['aoa2'], 'aoa1', 'exact-playcount copy should merge past 4s tolerance');

  // 5 canonical groups (my love, forever, cry me a river, goals, all over again),
  // 5 aliases linked (force overrides are separate).
  assert.equal(canonicalCount, 5);
  assert.equal(aliasCount, 5);
});

test('dedupCanonical keeps different-duration same-title tracks separate', async () => {
  const client = makeFakeClient(ROWS);
  await dedupCanonical(client);
  const a = client.assignments;
  assert.equal(a['ccc'], undefined, '234026ms Give It To Me must not merge');
  assert.equal(a['ddd'], undefined, '212013ms Give It To Me must not merge');
});

test('dedupCanonical keeps independent-playcount live copies separate (re-recordings)', async () => {
  const client = makeFakeClient(ROWS);
  await dedupCanonical(client);
  const a = client.assignments;
  assert.equal(a['kkk'], undefined, 'MIROH original must stay canonical');
  assert.equal(a['lll'], undefined, 'MIROH re-recording must stay canonical');
});

test('dedupCanonical never merges across dashboard artist buckets', async () => {
  const client = makeFakeClient(ROWS);
  await dedupCanonical(client);
  const a = client.assignments;
  assert.equal(a['sk1'], undefined, 'Stray Kids Spotlight must not merge with Gaga');
  assert.equal(a['gg1'], undefined, 'Gaga Spotlight must not merge with Stray Kids');
});

test('dedupCanonical keeps (Live) versions separate from studio', async () => {
  const client = makeFakeClient(ROWS);
  await dedupCanonical(client);
  const a = client.assignments;
  assert.equal(a['eee'], undefined);
  assert.equal(a['fff'], undefined);
});

test('dedupCanonical respects NEVER_MERGE', async () => {
  const client = makeFakeClient(ROWS);
  await dedupCanonical(client);
  const a = client.assignments;
  assert.equal(a['6ToFxXRBtl5TJFEyIoYK3f'], undefined, 'never-merge id stays independent');
  assert.equal(a['jjj'], undefined, 'its sibling has nothing to merge into');
});

test('dedupCanonical merges a 2-day-stale copy under default frozen threshold (Lisa Goals)', async () => {
  const client = makeFakeClient(ROWS);
  await dedupCanonical(client);
  // g2 frozen (2 days back), default 1-day threshold -> merge
  assert.equal(client.assignments['g2'], 'g1', 'stale standard copy should merge under default frozen rule');
});

test('frozen copy chooses the count-aligned live head, not the first same-title row', async () => {
  // Regression: Christina's frozen 1.234B Say Something copy was returned after
  // an independent 124M version but before its real 1.236B linked head. The old
  // first-match loop attached it to 124M solely because it was frozen.
  const rows = [
    { id: 'say-low', title: 'Say Something', duration_ms: 229404, is_featured: true,
      album_id: 'low', primary_artist: 'art1', release_date: null, ...live(124_744_503) },
    { id: 'say-frozen', title: 'Say Something', duration_ms: 229400, is_featured: true,
      album_id: 'old-copy', primary_artist: 'art1', release_date: null, ...frozen(1_234_766_398) },
    { id: 'say-live', title: 'Say Something', duration_ms: 229400, is_featured: true,
      album_id: 'single', primary_artist: 'art1', release_date: D('2013-11-04'), ...live(1_236_660_130) },
  ];
  const client = makeFakeClient(rows);
  await dedupCanonical(client);
  assert.equal(client.assignments['say-frozen'], 'say-live', 'frozen copy must follow the nearest live counter');
  assert.equal(client.assignments['say-low'], undefined, 'independent low-count version stays a head');
});

test('a frozen copy AHEAD of the live counter is a different recording (Beyoncé XO)', async () => {
  // Regression: a compilation XO at 448.8M stopped being scraped and the frozen
  // fallback attached it to the live 343.8M XO. The family MAX then sat on the
  // frozen 448.8M and XO read 0 daily for three weeks.
  const rows = [
    { id: 'xo-live', title: 'XO', duration_ms: 215946, is_featured: false,
      album_id: 'beyonce', primary_artist: 'art1', release_date: D('2013-12-20'), ...live(343_777_994) },
    { id: 'xo-comp', title: 'XO', duration_ms: 213626, is_featured: true,
      album_id: 'compilation', primary_artist: 'art1', release_date: null, ...frozen(448_798_368) },
    // A frozen copy only slightly ahead (a Spotify removal on the live one)
    // is still the same recording.
    { id: 'tk-live', title: 'Toxic', duration_ms: 198800, is_featured: false,
      album_id: 'itz', primary_artist: 'art1', release_date: D('2003-11-12'), ...live(1_000_000_000) },
    { id: 'tk-frozen', title: 'Toxic', duration_ms: 198800, is_featured: false,
      album_id: 'best-of', primary_artist: 'art1', release_date: null, ...frozen(1_020_000_000) },
  ];
  const client = makeFakeClient(rows);
  await dedupCanonical(client);
  assert.equal(client.assignments['xo-comp'], undefined, 'frozen copy 30% ahead must stay apart');
  assert.equal(client.assignments['xo-live'], undefined, 'live XO stays its own head');
  assert.equal(client.assignments['tk-frozen'], 'tk-live', 'frozen copy 2% ahead is still the linked copy');
});

test('frozen-ahead guard measures against hand-merged live twins too (BTS Sonpub Remix)', async () => {
  // The frozen 2.867M copy is far ahead of its same-title head (1.6K) but
  // behind the Japanese-titled 2.873M copy an admin merged into that head.
  // Splitting it off would count the same recording twice.
  const rows = [
    { id: 'sb-head', title: 'Shingeki no Boudan - Sonpub Remix', duration_ms: 242466, is_featured: false,
      album_id: 'std', primary_artist: 'art1', release_date: D('2018-04-04'), ...live(1_623) },
    { id: 'sb-jp', title: '進撃の防弾(SONPUB REMIX)', duration_ms: 242466, is_featured: false,
      album_id: 'jp', primary_artist: 'art1', release_date: D('2018-04-04'), ...live(2_872_987) },
    { id: 'sb-frozen', title: 'Shingeki no Boudan - Sonpub Remix', duration_ms: 242466, is_featured: false,
      album_id: 'reissue', primary_artist: 'art1', release_date: D('2020-01-01'), ...frozen(2_867_560) },
  ];
  const client = makeFakeClient(rows, [{ alias_id: 'sb-jp', canonical_id: 'sb-head' }]);
  await dedupCanonical(client);
  assert.equal(client.assignments['sb-frozen'], 'sb-head', 'frozen copy behind the hand-merged twin stays merged');
});

test('dedupCanonical respects per-artist frozen threshold (Stray Kids re-recording protected)', async () => {
  const client = makeFakeClient(ROWS);
  await dedupCanonical(client);
  // dom2 only 5 days stale; SKZ override is 7 days -> NOT frozen; drift large -> stays separate
  assert.equal(client.assignments['dom2'], undefined, 'SKZ re-recording must stay independent under override');
  assert.equal(client.assignments['dom1'], undefined, 'SKZ original must stay independent under override');
});

test('dedupCanonical applies FORCE_CANONICAL overrides', async () => {
  const client = makeFakeClient(ROWS);
  await dedupCanonical(client);
  assert.equal(client.assignments['2iWljCivLjWnLkwItPZdRV'], '13X42np3KJr0o2LkK1MG76');
});

test('dedupCanonical handles an empty catalog without error', async () => {
  const client = makeFakeClient([]);
  const { canonicalCount, aliasCount } = await dedupCanonical(client);
  assert.equal(canonicalCount, 0);
  assert.equal(aliasCount, 0);
});

// --- Admin manual merge / split rules (migration 016) ----------------------
test('manual merge rule forces a link the deduper would not make (22s apart)', async () => {
  // ccc/ddd are 22s apart -> auto-dedup keeps them separate. An admin merge
  // rule must override that and alias ddd -> ccc.
  const client = makeFakeClient(ROWS, [{ alias_id: 'ddd', canonical_id: 'ccc' }]);
  await dedupCanonical(client);
  assert.equal(client.assignments['ddd'], 'ccc', 'manual merge should force the alias link');
});

test('manual split rule keeps an otherwise-merging pair separate', async () => {
  // aaa/bbb normally merge (bbb -> aaa). A split rule on bbb pins it independent.
  const client = makeFakeClient(ROWS, [{ alias_id: 'bbb', canonical_id: null }]);
  await dedupCanonical(client);
  assert.equal(client.assignments['bbb'], undefined, 'split rule must keep the song unmerged');
});

// ---- Pass 2: exact-stream-count auto-merge ----
// Helper for compact exact-count fixtures. Distinct (non-shared) words in a
// title default to bucket 'collab' (primary_artist not a named artist).
const exrow = (id, title, streams, dur, opts = {}) => ({
  id, title, duration_ms: dur, is_featured: opts.feat || false,
  album_id: opts.album || ('alb-' + id), primary_artist: opts.pa || 'collabArt',
  release_date: D(opts.date || '2015-01-01'), max_streams: streams, last_date: TODAY,
});

test('Pass 2 merges exact-same-count copies the title pass missed (different titles)', async () => {
  // Same recording, but "(Album Version)" vs "- Club Mix" normalize differently,
  // so the title pass never compares them. Identical 5,000,000 count + shared
  // words ("girl", "everything") → Pass 2 merges the club mix into the older one.
  const rows = [
    exrow('fg1', 'For The Girl Who Has Everything (Album Version)', 5_000_000, 200000, { date: '2000-01-01' }),
    exrow('fg2', 'For The Girl Who Has Everything - Club Mix',      5_000_000, 320000, { date: '2001-01-01' }),
  ];
  const client = makeFakeClient(rows);
  await dedupCanonical(client);
  assert.equal(client.assignments['fg2'], 'fg1', 'exact-count copy should merge into the older album version');
});

test('Pass 2 does NOT merge unrelated songs sharing only a coincidental count', async () => {
  const rows = [
    exrow('u1', 'Apple Orchard',  3_000_000, 200000),
    exrow('u2', 'Zephyr Highway', 3_000_000, 240000),
  ];
  const client = makeFakeClient(rows);
  await dedupCanonical(client);
  assert.equal(client.assignments['u1'], undefined, 'no shared title word → no merge');
  assert.equal(client.assignments['u2'], undefined, 'no shared title word → no merge');
});

test('Pass 2 does NOT merge below the stream floor (coincidence-safe)', async () => {
  const rows = [
    exrow('lf1', 'Sunlight Avenue (Album Version)', 500_000, 200000, { date: '2000-01-01' }),
    exrow('lf2', 'Sunlight Avenue - Club Mix',      500_000, 320000, { date: '2001-01-01' }),
  ];
  const client = makeFakeClient(rows);
  await dedupCanonical(client);
  assert.equal(client.assignments['lf2'], undefined, 'below the 1M floor must stay separate');
});

test('Pass 2 requires an EXACT count (off by one does not merge)', async () => {
  const rows = [
    exrow('e1', 'Moonrise Boulevard (Album Version)', 5_000_000, 200000, { date: '2000-01-01' }),
    exrow('e2', 'Moonrise Boulevard - Club Mix',      5_000_001, 320000, { date: '2001-01-01' }),
  ];
  const client = makeFakeClient(rows);
  await dedupCanonical(client);
  assert.equal(client.assignments['e2'], undefined, 'non-exact counts must not merge');
});

test('Pass 2 never merges across artist buckets', async () => {
  const rows = [
    exrow('xb1', 'Crystal Skyline', 4_000_000, 200000, { pa: 'collabArt' }),
    exrow('xb2', 'Crystal Skyline', 4_000_000, 320000, { pa: SKZ_ARTIST }),
  ];
  const client = makeFakeClient(rows);
  await dedupCanonical(client);
  assert.equal(client.assignments['xb1'], undefined, 'different buckets must not merge');
  assert.equal(client.assignments['xb2'], undefined, 'different buckets must not merge');
});

test('Pass 2 leaves manual-merge pairs alone (no canonical cycle)', async () => {
  // Two "End Of Time" copies with the EXACT same count that Pass 2 would merge
  // (≥1M, shared word, 28s apart so the title pass skips them). A manual rule
  // already links eot2→eot1. Pass 2 must NOT also merge them the other way, or
  // the two end up pointing at each other (cycle) and both vanish from the site.
  const rows = [
    exrow('eot1', 'End Of Time', 21_000_000, 182000, { date: '2011-01-01' }),
    exrow('eot2', 'End Of Time', 21_000_000, 210000, { date: '2012-01-01' }),
  ];
  const client = makeFakeClient(rows, [{ alias_id: 'eot2', canonical_id: 'eot1' }]);
  await dedupCanonical(client);
  assert.equal(client.assignments['eot2'], 'eot1', 'manual rule links eot2 → eot1');
  assert.equal(client.assignments['eot1'], undefined, 'eot1 stays the root canonical — no cycle');
});

test('chain-flatten resolves alias→alias→root to a single hop', async () => {
  // Title pass merges cx→cy (same title). A manual rule then re-roots cy→cz,
  // leaving cx→cy→cz. The final flatten pass must re-point cx straight to cz so
  // cy isn't a phantom canonical (counted in the tile but absent from the list).
  const rows = [
    exrow('cx', 'Flatten Test', 9_000_000, 200000, { date: '2003-01-01' }),
    exrow('cy', 'Flatten Test', 9_000_000, 200400, { date: '2000-01-01' }),
    exrow('cz', 'Flatten Root', 4_000_000, 240000, { date: '1999-01-01' }),
  ];
  const client = makeFakeClient(rows, [{ alias_id: 'cy', canonical_id: 'cz' }]);
  await dedupCanonical(client);
  assert.equal(client.assignments['cy'], 'cz', 'manual rule re-roots cy → cz');
  assert.equal(client.assignments['cx'], 'cz', 'chained alias cx must flatten to the root cz, not cy');
});

test('Pass 2 re-points an existing alias so no canonical chain forms', async () => {
  // Title pass: tg2→tg1 and tg4→tg3. Then Pass 2 links tg3 (with alias tg4) into
  // tg1 by exact count — tg4 must be re-pointed to tg1, not left pointing at tg3.
  const rows = [
    exrow('tg1', 'Thunder Road',              7_000_000, 200000, { date: '2000-01-01' }),
    exrow('tg2', 'Thunder Road',              7_000_000, 201000, { date: '2005-01-01' }),
    exrow('tg3', 'Thunder Road - Club Take',  7_000_000, 330000, { date: '2001-01-01' }),
    exrow('tg4', 'Thunder Road - Club Take',  7_000_000, 331000, { date: '2002-01-01' }),
  ];
  const client = makeFakeClient(rows);
  await dedupCanonical(client);
  assert.equal(client.assignments['tg2'], 'tg1', 'title-pass alias stays under tg1');
  assert.equal(client.assignments['tg3'], 'tg1', 'exact-count copy merges into tg1');
  assert.equal(client.assignments['tg4'], 'tg1', 're-pointed alias must point at tg1, not tg3 (no chain)');
});

test('drift pass picks the same head whatever order the rows arrive in', async () => {
  // Linked copies read the SAME count, and a title this short has no word the
  // exact pass can pair on, so the two reach the drift pass tied. The head used
  // to be whichever row Postgres returned first: two dedups minutes apart
  // crowned different copies and stranded the recording's cached rows under the
  // old head. Same year on both, so only the plain-title rule separates them.
  const plain = exrow('zz9', 'Ab Cd', 82_178_005, 209355, { date: '2018-08-22' });
  const variant = exrow('aa1', 'Ab Cd - Japanese Version', 82_178_005, 209493, { date: '2018-12-05' });
  for (const rows of [[plain, variant], [variant, plain]]) {
    const client = makeFakeClient(rows);
    await dedupCanonical(client);
    assert.equal(client.assignments['aa1'], 'zz9', 'the variant is the alias in either order');
    assert.equal(client.assignments['zz9'], undefined, 'the plain title stays the head in either order');
  }
});
