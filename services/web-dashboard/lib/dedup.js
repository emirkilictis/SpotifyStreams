/**
 * Canonical song deduplication.
 *
 * Aynı şarkının farklı release'lerini gruplar:
 *   - Normalize edilmiş title eşleşirse
 *   - Duration ±4000ms toleransla aynıysa
 *   - VE aynı linked kayıtsa: playcount'lar drift toleransı içinde eşitse
 *     (Spotify linked kopyalarda aynı sayacı gösterir; aynı saat içinde farklı
 *     albümlerden scrape edilince binde birkaç oynar — birebir eşitlik İSTEME)
 *     YA DA kopyalardan biri donmuşsa (2+ gündür snapshot yok = delisted/hidden,
 *     sayacı geride kalmış linked kopya — FSLS standard vakası).
 *   - Bağımsız sayaçlı canlı kopyalar (re-recording'ler, örn. SKZ compilation
 *     versiyonları) MERGE EDİLMEZ — kworb gibi ikisi de ayrı sayılır.
 *   - Farklı dashboard artist bucket'ları ASLA merge edilmez.
 *
 * Canonical seçimi (öncelik sırası):
 *   1) Own (is_featured=false) > Featured
 *   2) Eski release_date > Yeni (orijinal albüm tercih)
 *   3) Track ID lexicographic (deterministic)
 */

const DURATION_TOLERANCE_MS = 4000;
// Wider tolerance applied only when two same-title copies have the EXACT same
// playcount (a near-certain linked-copy signal). Catches metadata-noise duration
// gaps (~4-10s) while still keeping genuinely different cuts (e.g. a 22s radio
// edit) apart.
const EXACT_MATCH_DURATION_TOLERANCE_MS = 12000;

// Linked kopya sayaç drift toleransı: aynı kayıt, scrape zamanı farkından
// kaynaklı sapma. Saatlik gain en büyük şarkıda bile %0.05'i geçmez; %0.5
// hem drift'i rahat kapsar hem de gerçek re-recording'leri (%10+) ayırır.
const LINKED_COUNT_TOLERANCE = 0.005;

// The drift pass (Pass 3) uses its own, far tighter tolerance. 0.5% is the right
// number when a matching TITLE already argues the two are one recording; Pass 3
// has no such argument, so it must not accept anything but genuine
// scrape-timing drift. Celine's linked copy sat 0.032% apart; two independent
// recordings whose curves happen to cross land inside 0.05% for at most a day.
const DRIFT_PASS_TOLERANCE = 0.0005;

// Default frozen eşiği: bir kopyanın last snapshot'ı global max'ten 1+ tam gün
// gerideyse donmuş sayılır (delisted/hidden/standart edition gibi linked-ama-
// scrape-edilmeyen kopyalar). 1 gün, Spotify'ın bir günlük gecikmesini tolere
// eder ve hâlâ FIFA WC Goals tipi 2 günlük gap'leri yakalar.
const DEFAULT_FROZEN_AFTER_MS = 24 * 60 * 60 * 1000;

// How far a frozen copy may sit ABOVE the live counter and still be taken for
// the same linked recording (see the frozen-ahead guard in Pass 1).
const FROZEN_AHEAD_TOLERANCE = 0.10;

// Per-artist override'lar: bağımsız sayaçlı canlı kopyaları olan sanatçılar
// için frozen eşiğini yukarı çek — re-recording'ler tek günlük başarısız bir
// scrape yüzünden yanlışlıkla orijinaliyle birleştirilmesin.
const ARTIST_FROZEN_AFTER_MS = {
  // Stray Kids: SKZ2020 ve diğer compilation'larda bağımsız sayaçlı çoklu
  // re-recording var — bunlar her gün canlı scrape ediliyor. 7 gün eşiği bir
  // hafta üst üste scrape kaçırılsa bile re-recording'leri korur.
  'spotify:artist:2dIgFjalVxs4ThymZ67YCE': 7 * 24 * 60 * 60 * 1000,
};
const frozenThresholdFor = (pa) => ARTIST_FROZEN_AFTER_MS[pa] ?? DEFAULT_FROZEN_AFTER_MS;

// JT, catch-all bucket'tır ("adlı hiçbir sanatçıya ait olmayan her şey").
// Named-artist setinden DIŞLANIR ki diğer 'collab' parçalarıyla aynı havuzda
// merge edebilsin. server.js'teki JT_ARTIST_ID ile aynı olmalı.
const JT_ARTIST_ID = '31TPClRtHm23RisEBtV3X7';

// Dashboard artist bucket'ları. KAYNAK = tracked_artists tablosu (server.js
// allArtistsCache ile aynı). Aşağıdaki liste yalnızca tablo okunamazsa devreye
// giren FALLBACK'tir; gerçek set runtime'da `loadNamedArtists()` ile DB'den
// yüklenir. Böylece panelden eklenen yeni sanatçı (Britney gibi) otomatik kendi
// bucket'ını alır ve catch-all'a sızıp aşırı-merge olmaz.
// Farklı bucket'lardaki şarkılar asla merge edilmez — jenerik isimli
// (Intro, Forever...) şarkıların sanatçılar arası yapışmasını önler.
const NAMED_ARTISTS_FALLBACK = new Set([
  'spotify:artist:5L1lO4eRHmJ7a0Q6csE5cT', // LISA
  'spotify:artist:1HY2Jd0NmPuamShAr6KMms', // Lady Gaga
  'spotify:artist:6qqNVTkY8uBg9cP3Jd7DAH', // Billie Eilish
  'spotify:artist:66CXWjxzNUsdJxJ2JdwvnR', // Ariana Grande
  'spotify:artist:6Ff53KvcvAj5U7Z1vojB5o', // *NSYNC
  'spotify:artist:3p3U04w2DaiBzuYMZnYr00', // JC Chasez
  'spotify:artist:3LHYvj5ZejV1NLqncEObSJ', // Vaelis
  'spotify:artist:2dIgFjalVxs4ThymZ67YCE', // Stray Kids
  'spotify:artist:4UIOuc84ExWojcUzFGtb8W', // Felix
  'spotify:artist:2W8yFh0Ga6Yf3jiayVxwkE', // Dove Cameron
  'spotify:artist:4qwGe91Bz9K2T8jXTZ815W', // Janet Jackson
]);

// tracked_artists'ten named-artist setini yükle (JT hariç). Tablo yoksa
// fallback'e düşer — davranış birebir eski hardcoded liste gibi olur.
async function loadNamedArtists(client) {
  try {
    const { rows } = await client.query(
      `SELECT artist_id FROM tracked_artists WHERE artist_id <> $1`,
      [JT_ARTIST_ID]
    );
    if (rows.length) {
      const set = new Set(rows.map(r => `spotify:artist:${r.artist_id}`));
      // Fallback'teki sanatçıları da union'la — tablo eksikse bile korunsunlar.
      for (const uri of NAMED_ARTISTS_FALLBACK) set.add(uri);
      return set;
    }
  } catch (e) {
    console.warn('[dedup] tracked_artists okunamadı, fallback named-artist seti:', e.code || e.message);
  }
  return new Set(NAMED_ARTISTS_FALLBACK);
}

// Adlı sanatçı değilse JT/collab havuzu — kendi içinde merge serbest.
const bucketOfWith = (namedArtists, pa) => (namedArtists.has(pa) ? pa : 'collab');

// Track IDs that must always remain independent — never merge into another canonical
const NEVER_MERGE = new Set([
  '6ToFxXRBtl5TJFEyIoYK3f', // Mirrors - Radio Edit (own streams, not a duplicate)
  '3VLiciQpebHm9Tbz3xNqKf', // Mirrors (Live) (own streams, not a duplicate)
  '1JmPASoql4lnXimD5ICqRP', // Not a Bad Thing (Short/Radio Edit version)
]);

// Force specific track IDs to be aliases of a given canonical (applied after main dedup)
const FORCE_CANONICAL = {
  '5oUnVKzkdNTaLtn4EnJjEP': '6ToFxXRBtl5TJFEyIoYK3f', // Mirrors - Radio Edit copy → main Radio Edit
  '6Ffur3eTvi1KhHwu7b9TQd': '6ToFxXRBtl5TJFEyIoYK3f', // Mirrors - Radio Edit copy → main Radio Edit
  '2iWljCivLjWnLkwItPZdRV': '13X42np3KJr0o2LkK1MG76', // My Love (Single Version) → My Love (Main Version)
  '24CBAWq81pQNTftNAxVLYk': '0Gasl1wiqhENYa8RskLpPw', // (Another Song) All Over Again FSLS standard → deluxe
  '2odDiXqmvqGNKzHUoEGTHB': '3hdGyxmW0eNskNwTwmXOIQ', // LISA Goals (FIFA WC 2026 standard, frozen) → Opening Ceremony Edition canonical
  '5GP8vMD6WaOffDeJfbit0m': '6ic8OlLUNEATToEFU3xmaH', // Gimme More ("Kimme More" Remix) (feat. Lil' Kim) → Gimme More (original)

  // NOTE: an earlier fix here force-pointed Cardi B's "ErrTime" Ultimate
  // Edition/Snow Mix remix copies (1QonoQ0, 712SSg, 6CbbaIF) onto the
  // standalone-remix canonicals, on the assumption Spotify linked them there.
  // Raw stream_stats proved that wrong: 1QonoQ0/712SSg are byte-identical to
  // the SOLO track's daily count, and 6CbbaIF is byte-identical to the
  // "ErrTime (feat. Jeezy & Latto)" cluster's count — not to the standalone
  // remixes at all. Forcing them the wrong way merged two genuinely different
  // recordings (the real standalone Jeezy remix, ~1.17M, and the Jeezy&Latto
  // cluster, ~4.24M) into one canonical, hiding the real remix entirely.
  // Pass 1's exact-linked-count check already clusters all six copies
  // correctly on the actual data with no override needed, so the entries were
  // removed rather than corrected to a different hardcoded target.
  // (Re-verified 2026-07-10 against live stream_stats: 1QonoQ0/712SSg=18.87M
  // match ErrTime original 05eNOCd=18.87M, NOT standalone Latto 5Cansk=14.75M;
  // 6CbbaIF=4.26M matches Jeezy&Latto cluster 2NvQGd=4.26M, NOT standalone
  // Jeezy 1dtdgZ=1.18M. Gemini's re-add reverted for the second time.)

  // Christina Aguilera "Moves Like Jagger": the "- Radio Edit" copy (1qIX, on a
  // junk comp) is the SAME linked recording as the "Studio Recording From The
  // Voice Performance" cluster (identical 2,190,350,928 play count). Admin merges
  // folded the Studio copies together but left the Radio Edit as its own head, so
  // the 2.19B recording was counted TWICE. Re-point it onto the Studio head; the
  // chain-flatten step then collapses the whole group (incl. the admin-rule 2-cycle)
  // onto one root, so it counts once. Drops Christina's bucket ~15.5B → ~11.1B
  // (kworb 10.97B). The 5 silent Studio dupes already fold here automatically.
  '1qIX1lGLyeCb2kxrb1ftRf': '1YsMJDSKkkyHcEvs52GXAe',
};

/**
 * Title normalization — versionsuz/featuresız ham hali.
 *  - lowercase
 *  - "(feat ...)" / "(with ...)" / "(featuring ...)" çıkar
 *  - "[Explicit]" / "[Clean]" çıkar
 *  - "(Remastered)" / "(20th Anniversary)" / "(Deluxe)" çıkar
 *  - punctuation normalize, whitespace collapse
 */
function normalizeTitle(title) {
  if (!title) return '';
  let t = title.toLowerCase();

  // Keep duet version of Until the End of Time separate from the solo version
  if (t.includes('until the end of time') && t.includes('beyoncé')) {
    return 'until the end of time duet';
  }

  t = t.replace(/\s*[\(\[][^\)\]]*(?:feat|featuring|with|ft\.?|ne-yo|bebe|spears|minaj|timberlake|lisa|gaga|eilish|grande|nsync|chasez|vaelis|stray|felix|dove|janet)\.?[^\)\]]*[\)\]]/gi, '');
  t = t.replace(/\s*[\(\[][^\)\]]*(?:remaster|remix|mix|version|edition|edit|anniversary|deluxe|bonus|instrumental|clean|explicit|live|acoustic|radio|extended|interlude|new\s+version|original|from)[^\)\]]*[\)\]]/gi, '');
  t = t.replace(/\s*-\s*(?:remaster|remix|version|edition|edit|anniversary|deluxe|bonus|instrumental|clean|explicit|live|acoustic|radio|extended|new\s+version|original|album\s+version|from).*$/gi, '');
  t = t.replace(/\b(?:interlude|explicit|clean|deluxe|remastered|remaster|album version)\b/gi, '');
  t = t.replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  return t;
}

// Exact-stream-count auto-merge (Pass 2 in dedupCanonical) only fires above this
// floor. Spotify shows an identical play count, to the single stream, only for
// LINKED copies of one recording — so an exact match inside one artist bucket is
// a near-certain "same recording" signal. The ONE failure mode is coincidence at
// tiny counts (two unrelated B-sides both at, say, 200 streams — see the
// "Give It To Me" test fixture). A high floor removes that: two genuinely
// different songs essentially never share an exact integer count this large.
const EXACT_MERGE_FLOOR = 1_000_000;

// Words that survive normalizeTitle but carry no identity (so they don't count
// as a shared "this is the same song" token in the exact-count pass).
const TITLE_STOPWORDS = new Set([
  'version', 'remix', 'edit', 'mix', 'live', 'feat', 'with', 'from', 'original',
  'remaster', 'remastered', 'deluxe', 'radio', 'single', 'album', 'part',
  'club', 'extended', 'instrumental', 'acoustic',
]);

// True if two titles share a meaningful word (≥4 chars, not a stopword). Pairs
// the exact-count signal with a sanity check so two unrelated songs that happen
// to collide on a play count are still never glued together.
// The song's own name: every bracketed group dropped, then only the part before
// the first " - " suffix kept. "My Heart Will Go On - Love Theme from Titanic"
// and "My Heart Will Go On (Dialogue Mix) - includes Titanic film dialogue" both
// reduce to "my heart will go on".
//
// This is the guard the DRIFT pass needs and the exact pass does not. A shared
// significant word is enough when two counts match to the single stream, but at
// a 0.5% tolerance it lets two different songs off the same soundtrack collide:
// "Bound To You - Burlesque Original Motion Picture Soundtrack" and "Express -
// Burlesque …" share four words and landed 0.06% apart. Their names do not
// match, so the base test throws them out.
function baseTitleKey(title) {
  return String(title || '').toLowerCase()
    .replace(/\s*[\(\[][^)\]]*[\)\]]/g, ' ')
    .split(/\s+[-\u2013\u2014]\s+/)[0]
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function shareSignificantToken(a, b) {
  const toks = (t) => new Set(
    normalizeTitle(t).split(' ').filter(w => w.length >= 4 && !TITLE_STOPWORDS.has(w))
  );
  const setB = toks(b);
  for (const w of toks(a)) if (setB.has(w)) return true;
  return false;
}

/**
 * Album scoring — eski ve own daha iyi.
 */
// Keep these copies as the canonical of their cluster (same +500M as the
// hardcoded overrides in scoreCanonical). Their album is what the dashboard
// labels a song with, and without a hint the tie between same-year copies falls
// to the smaller track id.
//
// Adding "The 20/20 Experience - The Complete Experience" (2013, like the
// Deluxe and 2 of 2) on 2026-09-14 did exactly that: its copies had smaller ids
// and took over 13 JT songs, so Mirrors, Suit & Tie, TKO, Not a Bad Thing, ...
// read "The Complete Experience" everywhere, and Tunnel Vision its single.
// manual_merges rules could not pull them back — the title pass still crowned
// the compilation copy, the rule then pointed the other way, and the 2-cycle
// was broken by smallest id. Making manual targets win the title pass fixes
// that too, but it re-roots 88 other clusters across 12 artists whose existing
// rules currently lose, so it is a separate decision.
const PREFERRED_CANONICAL_IDS = new Set([
  '4rHZZAmHpZrA3iH5zx8frV', // Mirrors — The 20/20 Experience (Deluxe Version)
  '6vt0I1cw1YmAIKDJvHVIM5', // Suit & Tie (feat. JAY-Z) — Deluxe
  '7I7EnQnVJH1uSJ0cSQKPuu', // Don't Hold the Wall — Deluxe
  '7z0JDE4w67HXt5lEWsU2Hj', // Strawberry Bubblegum — Deluxe
  '7xxEK0MQvkME1LSS2cIW7R', // Spaceship Coupe — Deluxe
  '4CfYxSs4Dr8KWORCmN3hom', // That Girl — Deluxe
  '79MOydAvZYm8nyyzd6fiVi', // Tunnel Vision — Deluxe (not the single)
  '6mMXHtmyjORXfbZk87csDk', // Gimme What I Don't Know (I Want) — 2 of 2 (Deluxe)
  '4FcvYEVtmB0UuIPbdzwqsH', // Cabaret (feat. Drake) — 2 of 2 (Deluxe)
  '5mIqtDBiw3rqMxsJc4UVM6', // TKO — 2 of 2 (Deluxe)
  '3jthkYuDqzNeybhSlJ6a91', // Only When I Walk Away — 2 of 2 (Deluxe)
  '7sFV6eCWpWPjazh5nyLwka', // You Got It On — 2 of 2 (Deluxe)
  '3nB82yGjtbQFSU0JLAwLRH', // Not a Bad Thing — 2 of 2 (Deluxe)
]);

function scoreCanonical(song) {
  let score = 0;
  if (!song.is_featured) score += 1_000_000_000;
  if (song.release_date) {
    // Local getter: pg hands a DATE back as LOCAL midnight, so toISOString()
    // reads 2010-01-01 as 2009 on any machine east of UTC. A dedup run from an
    // Istanbul laptop then picked different heads from the same data than the
    // UTC runners did (121 families). Identical on UTC, correct everywhere.
    const year = song.release_date.getFullYear();
    score += (3000 - year) * 100_000;
  }
  // Hardcoded overrides to force specific track IDs to be canonical
  if (song.id === '71BEy8FVmk4BCQ2TGhLlvm') {
    score += 500000000; // Force Love Train correct ID
  }
  if (song.id === '4NH5VZpm6y2Erde00suNUa') {
    score += 500000000; // Force What Goes Around main version ID
  }
  if (PREFERRED_CANONICAL_IDS.has(song.id)) {
    score += 500000000;
  }
  return score;
}

// One UPDATE for thousands of rows instead of one per row. Dedup used to issue a
// separate round trip per alias — 3,800+ of them, each ~46ms to a hosted
// Postgres, which is most of the ten minutes the step took and it grew with the
// catalogue. The passes decide everything in memory anyway; this just writes
// their verdict in one go.
async function applyCanonicalAssignments(client, assign) {
  if (!assign.size) return 0;
  const ids = [...assign.keys()];
  const canons = ids.map((id) => assign.get(id));
  const r = await client.query(
    `UPDATE songs s SET canonical_id = v.canon
     FROM (SELECT UNNEST($1::text[]) AS id, UNNEST($2::text[]) AS canon) v
     WHERE s.id = v.id AND s.canonical_id IS DISTINCT FROM v.canon`,
    [ids, canons]
  );
  return r.rowCount;
}

async function dedupCanonical(client) {
  console.log('[dedup] Canonical eşleştirme başlıyor...');

  // Named-artist seti = tracked_artists (JT hariç). Panelden eklenen sanatçılar
  // (Britney gibi) burada kendi bucket'larını alır → catch-all'a sızıp aşırı
  // merge olmazlar.
  const namedArtists = await loadNamedArtists(client);

  const maxDateRes = await client.query(`SELECT MAX(recorded_date) AS max_d FROM stream_stats`);
  const maxDate = maxDateRes.rows[0]?.max_d ? new Date(maxDateRes.rows[0].max_d).getTime() : 0;

  const { rows } = await client.query(`
    SELECT s.id, s.title, s.duration_ms, s.is_featured, s.album_id, s.primary_artist,
           a.release_date,
           COALESCE((SELECT MAX(stream_count) FROM stream_stats WHERE song_id = s.id), 0)::bigint AS max_streams,
           (SELECT MAX(recorded_date) FROM stream_stats WHERE song_id = s.id) AS last_date
    FROM songs s
    LEFT JOIN albums a ON a.id = s.album_id
    WHERE s.duration_ms IS NOT NULL
  `);

  // Normalize key → song[]
  const groups = new Map();
  for (const r of rows) {
    const key = normalizeTitle(r.title);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  let canonicalCount  = 0;
  let aliasCount      = 0;
  let resetCount      = 0;

  // Track the title-pass result so Pass 2 (exact-count) can skip already-merged
  // aliases and re-point a merged canonical's own aliases (never build a chain).
  const isAlias  = new Set();   // ids merged under some canonical
  const aliasesOf = new Map();  // canonicalId -> [aliasId, …]
  // aliasId -> canonicalId, collected by all three passes and written once. A
  // later pass overwriting an earlier one's verdict for the same id is the same
  // last-write-wins the per-row UPDATEs gave.
  const assign = new Map();

  // Önce tüm canonical_id'leri sıfırla
  const reset = await client.query(`UPDATE songs SET canonical_id = NULL WHERE canonical_id IS NOT NULL`);
  resetCount = reset.rowCount;

  // Admin paneli kuralları (migration 016). Merge kuralı alias→canonical bağını
  // nightly reset'ten sonra tekrar uygular; split kuralı bir track'i bağımsız
  // sabitler (NEVER_MERGE gibi). Tablo yoksa sessizce atla.
  const manualMerge = {};        // aliasId -> canonicalId
  const manualSplit = new Set(); // bağımsız kalacak id'ler
  try {
    const mm = await client.query(`SELECT alias_id, canonical_id FROM manual_merges`);
    for (const row of mm.rows) {
      if (row.canonical_id) manualMerge[row.alias_id] = row.canonical_id;
      else manualSplit.add(row.alias_id);
    }
  } catch (e) {
    console.warn('[dedup] manual_merges tablosu yok/okunamadı:', e.code || e.message);
  }

  // Ids claimed by a manual rule as the ALIAS side, plus explicit splits. Pass 2
  // must not touch these: the rules are applied last and set their own
  // direction, so if Pass 2 merged such a row the other way first, the two would
  // end up pointing at each other (a canonical_id cycle) — both then drop out of
  // the dashboard, since neither is a NULL-canonical representative anymore.
  const manualAliasIds = new Set([
    ...Object.keys(manualMerge),
    ...manualSplit,
  ]);
  // The TARGETS of manual rules are a different case, and treating them like the
  // aliases was a bug worth spelling out: one hand-merge used to freeze that
  // recording out of automatic merging forever, so every later copy Spotify
  // published had to be merged by hand too. Celine's "My Heart Will Go On" ran
  // to thirteen copies at the identical play count and still sat as two separate
  // heads, double-counting 724,698,403 streams on her total.
  //
  // A manual target may therefore ABSORB copies — it just may never be absorbed
  // itself, which is the half that would close a cycle.
  const manualCanonicalIds = new Set(Object.values(manualMerge));

function shouldKeepSeparate(title) {
  const lower = title.toLowerCase();
  return lower.includes('live') ||
         lower.includes('instrumental') ||
         lower.includes('remix') ||
         lower.includes('acoustic') ||
         lower.includes('performance') ||
         lower.includes('acapella') ||
         lower.includes('karaoke') ||
         lower.includes('tribute');
}

  const isFrozen = (d, pa) => {
    if (maxDate === 0) return false;
    if (!d) return true;
    const ms = frozenThresholdFor(pa);
    return new Date(d).getTime() < maxDate - ms;
  };

  // The live counter a frozen copy is measured against (frozen-ahead guard):
  // the cluster's live members AND the live copies an admin rule ties to them.
  // A recording's live twin can sit under another title — BTS's frozen
  // "Shingeki no Boudan - Sonpub Remix" is behind the Japanese-titled copy
  // merged into its head by hand, not behind the 1.6K head itself — and
  // splitting it there would count the same 2.87M twice.
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const rulePartners = new Map();
  for (const [alias, canon] of Object.entries(manualMerge)) {
    if (!rulePartners.has(alias)) rulePartners.set(alias, []);
    if (!rulePartners.has(canon)) rulePartners.set(canon, []);
    rulePartners.get(alias).push(canon);
    rulePartners.get(canon).push(alias);
  }
  const liveCount = (r) => (r && !isFrozen(r.last_date, r.primary_artist) ? Number(r.max_streams) || 0 : 0);
  const clusterLiveMax = (cluster) => {
    let best = 0;
    for (const m of cluster) {
      best = Math.max(best, liveCount(m));
      for (const pid of rulePartners.get(m.id) || []) best = Math.max(best, liveCount(rowById.get(pid)));
    }
    return best;
  };

  for (const [key, items] of groups) {
    if (items.length < 2) continue;

    // Live heads must exist before frozen copies are placed. Previously the DB's
    // undefined row order decided the result: if a frozen copy appeared before
    // its real live counterpart, it attached to the first same-title head even
    // when that head's counter was 10x smaller. Christina's 1.234B "Say
    // Something" copy consequently landed under an independent 124M head while
    // the matching 1.236B live head came later. Billie, Dua and Celine showed the
    // same pattern. Live-first makes every plausible destination available;
    // highest-count first is only a deterministic tie-break.
    const orderedItems = [...items].sort((a, b) => {
      const af = isFrozen(a.last_date, a.primary_artist) ? 1 : 0;
      const bf = isFrozen(b.last_date, b.primary_artist) ? 1 : 0;
      if (af !== bf) return af - bf;
      const streamDiff = (Number(b.max_streams) || 0) - (Number(a.max_streams) || 0);
      return streamDiff || a.id.localeCompare(b.id);
    });

    // Duration cluster'ları içinde grupla. Compare every eligible cluster and
    // pick the strongest match; never let "first row returned by Postgres" make
    // a permanent canonical decision.
    const clusters = [];
    for (const item of orderedItems) {
      // Skip tracks that must remain independent
      if (NEVER_MERGE.has(item.id) || manualSplit.has(item.id)) continue;
      let best = null;
      for (const cluster of clusters) {
        const ref = cluster[0];

        // Farklı dashboard bucket'larındaki şarkılar asla birleşmez
        if (bucketOfWith(namedArtists, item.primary_artist) !== bucketOfWith(namedArtists, ref.primary_artist)) continue;

        // Prevent merging different versions (live, instrumental, etc.) for all artists
        const isRefSpecial = shouldKeepSeparate(ref.title);
        const isItemSpecial = shouldKeepSeparate(item.title);
        if (isRefSpecial !== isItemSpecial) continue;
        if (isRefSpecial && isItemSpecial) {
          const refTitleLower = ref.title.toLowerCase();
          const itemTitleLower = item.title.toLowerCase();
          if (refTitleLower.includes('live') !== itemTitleLower.includes('live')) continue;
          if (refTitleLower.includes('instrumental') !== itemTitleLower.includes('instrumental')) continue;
          if (refTitleLower.includes('remix') !== itemTitleLower.includes('remix')) continue;
          if (refTitleLower.includes('acoustic') !== itemTitleLower.includes('acoustic')) continue;
          if (refTitleLower.includes('performance') !== itemTitleLower.includes('performance')) continue;
        }

        const a = Number(item.max_streams) || 0;
        const b = Number(ref.max_streams) || 0;

        // EXACT same non-zero playcount = almost certainly the same linked
        // recording (Spotify only shows identical counts, to the single stream,
        // for linked copies). In that case widen the duration tolerance so a few
        // seconds of metadata noise (remaster length / edition tagging) doesn't
        // split them — this is what split JT's "(Another Song) All Over Again"
        // (4.0s spread) and Felix's "ReawakeR". We still cap it (12s) so genuinely
        // different cuts that merely share a count stay apart (e.g. a 22s-shorter
        // radio edit of "Give It To Me").
        const exactSameStreams = a > 0 && a === b;
        const durTol = exactSameStreams ? EXACT_MATCH_DURATION_TOLERANCE_MS : DURATION_TOLERANCE_MS;
        if (Math.abs(item.duration_ms - ref.duration_ms) > durTol) continue;

        // Linked kopya mı? Sayaçlar drift toleransı içinde eşitse aynı kayıttır.
        // Henüz hiç snapshot'ı olmayan yeni kopya da merge edilir (eski fallback).
        const sameLinkedCount = a === 0 || b === 0 ||
          Math.abs(a - b) <= Math.max(a, b) * LINKED_COUNT_TOLERANCE;

        // Donmuş kopya: artist-bazlı eşik kadar süredir snapshot yok
        // (delisted/hidden) — sayacı geride kalmış linked kopya, yine merge.
        // SKZ gibi bağımsız sayaçlı re-recording'i olan sanatçılarda eşik
        // yüksek, böylece tek günlük başarısız scrape'te re-recording'ler
        // yanlışlıkla orijinal ile birleştirilmez.
        const itemFrozen = isFrozen(item.last_date, item.primary_artist);
        const refFrozen = isFrozen(ref.last_date, ref.primary_artist);
        const eitherFrozen = itemFrozen || refFrozen;

        if (!sameLinkedCount && !eitherFrozen) continue;

        // A frozen linked copy stopped counting, so it can only be BEHIND the
        // live one. A frozen copy AHEAD of the live counter is a different
        // recording, and merging it is worse than leaving it apart: the family
        // MAX then sits on the frozen number and the live song reads 0 daily
        // for as long as the copy stays frozen. Beyoncé's XO did exactly that —
        // a compilation copy at 448.8M (frozen 2026-11-08) swallowed the real
        // 343.8M XO. Celine, Pet Shop Boys and Cardi had the same shape.
        // 10%, not the 0.5% drift tolerance: a confirmed Spotify removal can
        // leave a live copy a little under a frozen one, and is shaved
        // family-wide anyway (reconcileStreamDrops). The live side is the
        // whole cluster plus its hand-merged twins (clusterLiveMax).
        if (!sameLinkedCount && itemFrozen) {
          const live = clusterLiveMax(cluster);
          if (live > 0 && a > live * (1 + FROZEN_AHEAD_TOLERANCE)) continue;
        }

        // A live/count-aligned match always beats the broad frozen fallback.
        // Inside the same class, the closest counter is the safest linked copy.
        const quality = sameLinkedCount ? 0 : 1;
        const drift = Math.abs(a - b) / Math.max(a, b, 1);
        if (!best || quality < best.quality ||
            (quality === best.quality && drift < best.drift)) {
          best = { cluster, quality, drift };
        }
      }
      if (best) best.cluster.push(item);
      else clusters.push([item]);
    }

    for (const cluster of clusters) {
      if (cluster.length < 2) continue;

      // En iyi skoru kazanan canonical
      cluster.sort((a, b) => {
        const sa = scoreCanonical(a), sb = scoreCanonical(b);
        if (sa !== sb) return sb - sa;
        return a.id.localeCompare(b.id);
      });

      const canonical = cluster[0];
      canonicalCount++;
      for (let i = 1; i < cluster.length; i++) {
        assign.set(cluster[i].id, canonical.id);
        aliasCount++;
        isAlias.add(cluster[i].id);
        if (!aliasesOf.has(canonical.id)) aliasesOf.set(canonical.id, []);
        aliasesOf.get(canonical.id).push(cluster[i].id);
      }
    }
  }

  // ===== Pass 2: exact-stream-count auto-merge =====
  // The title pass above can only cluster copies whose titles normalize to the
  // same key. Real catalogs defeat that constantly — "… - Club Mix" vs
  // "… (Album Version)", an artist-name-prefixed title, oddly tagged remixes —
  // so linked copies of ONE recording end up in different groups and never get
  // compared. This is exactly the "same stream count" duplicates the admin had
  // to merge by hand. Here we auto-apply that signal: group every still-unmerged
  // representative by (bucket, exact play count) and merge the ones that also
  // share a significant title word. Guards: EXACT_MERGE_FLOOR (no coincidental
  // low-count collisions) and shareSignificantToken (no unrelated songs glued by
  // a coincidental count). FORCE_CANONICAL + manual rules below still override.
  const exactGroups = new Map(); // `${bucket}|${streams}` -> rows
  for (const r of rows) {
    if (isAlias.has(r.id) || NEVER_MERGE.has(r.id) || manualAliasIds.has(r.id)) continue;
    const s = Number(r.max_streams) || 0;
    if (s < EXACT_MERGE_FLOOR) continue;
    const key = `${bucketOfWith(namedArtists, r.primary_artist)}|${s}`;
    if (!exactGroups.has(key)) exactGroups.set(key, []);
    exactGroups.get(key).push(r);
  }
  let exactCount = 0;
  const variantRe = /\b(?:remix|instrumental|a\s*cappella|acappella|mix|version|remaster(?:ed)?|edit|live|acoustic|karaoke)\b/i;
  // Which of two copies of one recording should be the head. A total order (it
  // ends on the id), so the answer never depends on the order rows arrive in.
  const byHeadPreference = (a, b) => {
    // A manual target always wins the canonical slot: the admin already said
    // which copy this recording lives on, and merging the other way would
    // fight the rule that gets applied at the end of this run.
    const ma = manualCanonicalIds.has(a.id) ? 1 : 0, mb = manualCanonicalIds.has(b.id) ? 1 : 0;
    if (ma !== mb) return mb - ma;
    const sa = scoreCanonical(a), sb = scoreCanonical(b);
    if (sa !== sb) return sb - sa;
    // Tiebreak: keep the "plain" title (no remix/instrumental/… tag) as the
    // canonical so the dashboard shows the main version, not a variant.
    const va = variantRe.test(a.title) ? 1 : 0, vb = variantRe.test(b.title) ? 1 : 0;
    if (va !== vb) return va - vb;
    return a.id.localeCompare(b.id);
  };
  for (const group of exactGroups.values()) {
    if (group.length < 2) continue;
    group.sort(byHeadPreference);
    const canonical = group[0];
    for (let i = 1; i < group.length; i++) {
      const m = group[i];
      // Never demote a manual target (that is the half that closes a cycle).
      if (manualCanonicalIds.has(m.id)) continue;
      if (!shareSignificantToken(canonical.title, m.title)) continue;
      // Re-point m AND anything already merged under m, so no 2-level chains form.
      for (const id of [m.id, ...(aliasesOf.get(m.id) || [])]) {
        assign.set(id, canonical.id);
        isAlias.add(id);
        exactCount++;
      }
    }
  }
  aliasCount += exactCount;

  // ===== Pass 3: drift-tolerant linked-copy merge =====
  // Two copies of one recording do not always read the same integer. They are
  // scraped minutes apart, from different albums, so the counts drift a little:
  // Celine's "(Dialogue Mix)" copy sat 229,942 streams (0.03%) below the head it
  // belonged to, which the exact pass cannot see and the title pass never
  // compared because the titles normalise differently.
  //
  // Same signal, same tolerance the title pass already trusts for linked copies
  // (LINKED_COUNT_TOLERANCE), with two extra guards because equality is no
  // longer doing the proving: the song NAMES must match (baseTitleKey), and the
  // version tags must agree — a sped-up cut whose count happens to drift near
  // its original stays its own song, which is the whole remixes-are-real rule.
  //
  // And one more, learned from thinking about what this pass could get wrong:
  // an original and its own re-recording ("Better Than Revenge" vs "… (Taylor's
  // Version)") share a base name, run to nearly the same length, and carry no
  // word from the variant list — the ONLY thing keeping them apart is the count
  // gap, and a re-recording's curve crosses the original's sooner or later. So
  // the match has to hold on the PREVIOUS snapshot day as well: linked copies
  // track each other every single day, two curves merely crossing do not.
  const driftHeads = new Map(); // bucket -> rows
  for (const r of rows) {
    if (isAlias.has(r.id) || NEVER_MERGE.has(r.id) || manualAliasIds.has(r.id)) continue;
    if ((Number(r.max_streams) || 0) < EXACT_MERGE_FLOOR) continue;
    const b = bucketOfWith(namedArtists, r.primary_artist);
    if (!driftHeads.has(b)) driftHeads.set(b, []);
    driftHeads.get(b).push(r);
  }
  // Second-newest snapshot per candidate, for the previous-day check above.
  const driftIds = [...driftHeads.values()].flat().map((r) => r.id);
  const prevDay = new Map();
  if (driftIds.length) {
    const { rows: prevRows } = await client.query(
      `SELECT song_id, stream_count FROM (
         SELECT song_id, stream_count,
                ROW_NUMBER() OVER (PARTITION BY song_id ORDER BY recorded_date DESC) AS rn
         FROM stream_stats WHERE song_id = ANY($1)
       ) z WHERE rn = 2`,
      [driftIds]
    );
    for (const r of prevRows) prevDay.set(r.song_id, Number(r.stream_count));
  }

  let driftCount = 0;
  for (const list of driftHeads.values()) {
    // The earlier of two matching rows becomes the head, and linked copies read
    // the SAME count — so among equals the order must be decided here, not by
    // whatever order Postgres returned the rows in. It used to be: two dedups
    // minutes apart on the same data crowned different copies ("DDU-DU DDU-DU"
    // vs its Japanese Version, "It's a Sin" 2018 vs 2001 Remaster — titles too
    // short for the exact pass to pair, so they reach this one tied), and every
    // flip stranded that recording's rows in chart_daily_streams under the old
    // head until the next refresh.
    list.sort((a, b) => (Number(b.max_streams) - Number(a.max_streams)) || byHeadPreference(a, b));
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (isAlias.has(a.id)) continue;
      const av = Number(a.max_streams);
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        const bv = Number(b.max_streams);
        if (av - bv > av * DRIFT_PASS_TOLERANCE) break;   // sorted: nothing closer follows
        if (isAlias.has(b.id) || manualCanonicalIds.has(b.id)) continue;
        if (Math.abs(a.duration_ms - b.duration_ms) > EXACT_MATCH_DURATION_TOLERANCE_MS) continue;
        const key = baseTitleKey(a.title);
        if (!key || key !== baseTitleKey(b.title)) continue;
        if (shouldKeepSeparate(a.title) !== shouldKeepSeparate(b.title)) continue;
        const at = a.title.toLowerCase(), bt = b.title.toLowerCase();
        if (['live', 'instrumental', 'remix', 'acoustic', 'performance', 'sped', 'slowed']
          .some((w) => at.includes(w) !== bt.includes(w))) continue;
        // Yesterday has to agree. A copy we have only one snapshot for is
        // exempt — that is a newly discovered linked copy, the common case.
        const pa = prevDay.get(a.id), pb = prevDay.get(b.id);
        if (pa != null && pb != null && Math.abs(pa - pb) > Math.max(pa, pb) * DRIFT_PASS_TOLERANCE) continue;
        for (const id of [b.id, ...(aliasesOf.get(b.id) || [])]) {
          assign.set(id, a.id);
          isAlias.add(id);
          driftCount++;
        }
      }
    }
  }
  aliasCount += driftCount;
  if (driftCount) console.log(`[dedup] drift-tolerant pass merged ${driftCount} copy/copies`);

  // Everything the three passes decided, in one statement.
  await applyCanonicalAssignments(client, assign);

  // Apply forced canonical overrides
  await applyCanonicalAssignments(client, new Map(Object.entries(FORCE_CANONICAL)));

  // Apply admin manual merge rules last (override the deduper + FORCE_CANONICAL).
  const manualPairs = new Map(
    Object.entries(manualMerge).filter(([trackId, canonId]) => trackId !== canonId)
  );
  const manualCount = await applyCanonicalAssignments(client, manualPairs);

  // Flatten canonical chains so every alias points STRAIGHT at a root, AND break
  // any canonical_id cycle (A→B→…→A). A manual rule or FORCE_CANONICAL can re-root
  // a canonical the title pass already merged into (X→Y, then Y→Z), leaving X→Y→Z;
  // the view resolves only one level, so the intermediate Y becomes a phantom
  // canonical — counted in the stat total but absent from the representative list.
  //
  // A pure 2-cycle (A→B, B→A) is worse: neither member is a NULL root, so the old
  // walk returned the cycle itself (root === canon) and left both pointing at each
  // other. Both then count in the stat total → the recording is double-counted.
  // This is exactly what tripled Christina's "Moves Like Jagger" (Radio Edit head
  // + a 0Hqe↔1YsMJ Studio cycle, all the same 2.19B linked count) and inflated her
  // bucket by ~4.4B. Now: when a walk re-enters a node, pick a deterministic head
  // for that cycle, detach it (canonical_id → NULL) and collapse every member and
  // any downstream alias onto it.
  let flattened = 0, cyclesBroken = 0;
  try {
    const all = await client.query(`SELECT id, canonical_id FROM songs WHERE canonical_id IS NOT NULL`);
    const canonOf = new Map(all.rows.map(r => [r.id, r.canonical_id]));
    const cycleHeadOf = new Map(); // any node sitting in a cycle -> chosen head id
    const resolve = (start) => {
      let cur = start; const path = []; const idx = new Map();
      while (canonOf.has(cur)) {
        if (cycleHeadOf.has(cur)) return cycleHeadOf.get(cur);
        if (idx.has(cur)) {                       // chain looped back → cycle
          const members = path.slice(idx.get(cur));
          const head = members.slice().sort()[0]; // deterministic representative
          for (const m of members) cycleHeadOf.set(m, head);
          return head;
        }
        idx.set(cur, path.length);
        path.push(cur);
        cur = canonOf.get(cur);
      }
      return cur;                                 // canonical_id IS NULL → real root
    };
    const detach = [];
    const repoint = new Map();
    for (const [id, canon] of canonOf) {
      const root = resolve(id);
      if (root === id) {                          // chosen cycle head → become a root
        detach.push(id);
        cyclesBroken++;
      } else if (root !== canon) {                // chain/cycle member → straight to root
        repoint.set(id, root);
        flattened++;
      }
    }
    if (detach.length) {
      await client.query(`UPDATE songs SET canonical_id = NULL WHERE id = ANY($1::text[])`, [detach]);
    }
    await applyCanonicalAssignments(client, repoint);
  } catch (e) {
    console.warn('[dedup] chain-flatten step failed:', e.code || e.message);
  }

  // Post-condition guard (cheap, read-only): after flatten EVERY alias must point
  // straight at a head whose own canonical_id is NULL. Any survivor means a chain
  // or cycle slipped through, and the stat total will silently double-count a
  // recording — the Christina 15.5B class of bug. Scream it into the run log so it
  // can never hide again instead of being noticed weeks later.
  try {
    const bad = await client.query(`
      SELECT a.id, a.canonical_id
      FROM songs a
      JOIN songs c ON c.id = a.canonical_id
      WHERE a.canonical_id IS NOT NULL AND c.canonical_id IS NOT NULL
      LIMIT 50`);
    if (bad.rows.length) {
      console.error(`[dedup] ⚠️ INTEGRITY FAIL: ${bad.rows.length}+ alias still point at a non-head (residual chain/cycle) — totals may double-count! e.g. ${bad.rows.slice(0, 5).map(r => `${r.id}→${r.canonical_id}`).join(', ')}`);
    } else {
      console.log('[dedup] integrity OK: every alias resolves to a NULL-canonical head (0 chains/cycles).');
    }
  } catch (e) {
    console.warn('[dedup] integrity check skipped:', e.code || e.message);
  }

  console.log(`[dedup] ${canonicalCount} canonical, ${aliasCount} alias bağlandı (${exactCount} exact-count auto-merge dahil; önceki ${resetCount} sıfırlandı). ${Object.keys(FORCE_CANONICAL).length} forced, ${manualCount} manual merge, ${manualSplit.size} manual split, ${flattened} chain flattened, ${cyclesBroken} cycle broken.`);
  return { canonicalCount, aliasCount };
}

// ===== Quick merge: this run's copies of recordings we already track =====
//
// dedupCanonical rebuilds every canonical link, and it only runs once the whole
// scrape is done. A daily full scrape takes 20-30 minutes, and every linked copy
// it discovers counts twice on the site until then. On 2026-09-15 the run found
// "Give It To Me" on the Serving Diva compilation and eight TROLLS World Tour
// tracks under new ids — each at exactly the play count of a head we already
// had — and JT read 20.30B instead of 19.04B for the rest of the run.
//
// So after each artist the scraper points songs created in THIS run at an
// existing head when the evidence is what Pass 2 already trusts: the same play
// count to the single stream, on the same day, above EXACT_MERGE_FLOOR, in the
// same dashboard bucket — plus a matching title, a length within the exact-match
// tolerance and the same version tags. It only ever fills in a missing link; the
// end-of-run dedup still makes the final call on every mapping.
const VERSION_WORDS = ['live', 'instrumental', 'remix', 'acoustic', 'performance', 'sped', 'slowed', 'karaoke', 'acapella'];

function sameVersionTags(a, b) {
  const at = String(a || '').toLowerCase();
  const bt = String(b || '').toLowerCase();
  return VERSION_WORDS.every((w) => at.includes(w) === bt.includes(w));
}

// Pure decision, no database. `fresh`: songs created this run, each with its
// newest reading ({ id, title, duration_ms, primary_artist, d, streams }).
// `candidates`: older songs holding a reading with the same (d, streams), plus
// the head they belong to (head_id). Returns Map freshId -> headId, and only for
// songs exactly ONE head qualifies for — two would mean we cannot tell.
function pickQuickMerges(fresh, candidates, namedArtists, blocked = new Set()) {
  const readingKey = (d, streams) => `${d}|${Number(streams)}`;
  const byReading = new Map();
  for (const c of candidates) {
    const k = readingKey(c.d, c.streams);
    if (!byReading.has(k)) byReading.set(k, []);
    byReading.get(k).push(c);
  }
  const out = new Map();
  for (const n of fresh) {
    if (NEVER_MERGE.has(n.id) || blocked.has(n.id)) continue;
    if ((Number(n.streams) || 0) < EXACT_MERGE_FLOOR) continue;
    const bucket = bucketOfWith(namedArtists, n.primary_artist);
    const heads = new Set();
    for (const c of byReading.get(readingKey(n.d, n.streams)) || []) {
      if (c.id === n.id || c.head_id === n.id) continue;
      if (bucketOfWith(namedArtists, c.primary_artist) !== bucket) continue;
      if (n.duration_ms == null || c.duration_ms == null ||
          Math.abs(n.duration_ms - c.duration_ms) > EXACT_MATCH_DURATION_TOLERANCE_MS) continue;
      if (!sameVersionTags(n.title, c.title)) continue;
      if (normalizeTitle(n.title) !== normalizeTitle(c.title) && !shareSignificantToken(n.title, c.title)) continue;
      heads.add(c.head_id);
    }
    if (heads.size === 1) out.set(n.id, [...heads][0]);
  }
  return out;
}

// A new song with no older copy (a real new release) would otherwise cost a scan
// of stream_stats after every artist for the rest of the run. Its older copy may
// simply not be read yet when we first look, so it gets a few tries, not one.
const QUICK_MERGE_MAX_TRIES = 3;

async function quickMergeNewCopies(client, since, state = { tries: new Map() }) {
  const { rows: fresh } = await client.query(
    `SELECT s.id, s.title, s.duration_ms, s.primary_artist,
            r.recorded_date::text AS d, r.stream_count::bigint AS streams
     FROM songs s
     JOIN LATERAL (
       SELECT recorded_date, stream_count FROM stream_stats x
       WHERE x.song_id = s.id ORDER BY recorded_date DESC LIMIT 1
     ) r ON true
     WHERE s.created_at >= $1 AND s.canonical_id IS NULL AND r.stream_count >= $2`,
    [since, EXACT_MERGE_FLOOR]
  );
  const todo = fresh.filter((n) => (state.tries.get(n.id) || 0) < QUICK_MERGE_MAX_TRIES);
  if (!todo.length) return { merged: 0 };
  for (const n of todo) state.tries.set(n.id, (state.tries.get(n.id) || 0) + 1);

  const { rows: candidates } = await client.query(
    `SELECT o.id, o.title, o.duration_ms, o.primary_artist,
            COALESCE(o.canonical_id, o.id) AS head_id,
            xs.recorded_date::text AS d, xs.stream_count::bigint AS streams
     FROM (SELECT UNNEST($1::date[]) AS d, UNNEST($2::bigint[]) AS c) w
     JOIN stream_stats xs ON xs.recorded_date = w.d AND xs.stream_count = w.c
     JOIN songs o ON o.id = xs.song_id
     WHERE o.created_at < $3`,
    [todo.map((n) => n.d), todo.map((n) => n.streams), since]
  );
  if (!candidates.length) return { merged: 0 };

  // A manual rule (merge or split) on the new id is the admin's call, not ours.
  let blocked = new Set();
  try {
    const mm = await client.query(`SELECT alias_id FROM manual_merges WHERE alias_id = ANY($1::text[])`,
      [todo.map((n) => n.id)]);
    blocked = new Set(mm.rows.map((r) => r.alias_id));
  } catch (_) { /* table missing: nothing is blocked */ }

  const namedArtists = await loadNamedArtists(client);
  const picks = pickQuickMerges(todo, candidates, namedArtists, blocked);
  if (!picks.size) return { merged: 0 };

  const ids = [...picks.keys()];
  const r = await client.query(
    `UPDATE songs s SET canonical_id = v.canon
     FROM (SELECT UNNEST($1::text[]) AS id, UNNEST($2::text[]) AS canon) v
     WHERE s.id = v.id AND s.canonical_id IS NULL`,
    [ids, ids.map((id) => picks.get(id))]
  );
  for (const n of todo) {
    if (picks.has(n.id)) {
      console.log(`[quick-merge] "${n.title}" (${n.id}) → ${picks.get(n.id)} at ${Number(n.streams).toLocaleString('en-US')}`);
    }
  }
  return { merged: r.rowCount };
}

module.exports = { dedupCanonical, normalizeTitle, pickQuickMerges, quickMergeNewCopies };
