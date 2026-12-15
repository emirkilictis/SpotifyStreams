'use strict';
// API edge-case / robustness tests. Probes for crashes (5xx), injection
// handling, bad-input handling, auth gating and basic data integrity.
// Requires the dashboard running on BASE_URL. The site is public: no login.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const JT = '31TPClRtHm23RisEBtV3X7';

async function get(p, headers = {}) {
  return fetch(`${BASE_URL}${p}`, { headers, redirect: 'manual' });
}

before(async () => {
  // Fail fast with a clear message if the server isn't up.
  try {
    await fetch(`${BASE_URL}/healthz`);
  } catch (e) {
    throw new Error(`Dashboard not reachable at ${BASE_URL} — start it first. (${e.message})`);
  }
});

// --- Public access -----------------------------------------------------------
test('public /api/* returns 200', async () => {
  const res = await fetch(`${BASE_URL}/api/songs?artist=${JT}`, { redirect: 'manual' });
  assert.equal(res.status, 200);
});

test('public page route returns 200', async () => {
  const res = await fetch(`${BASE_URL}/`, { redirect: 'manual' });
  assert.equal(res.status, 200);
});

// --- No fan login -----------------------------------------------------------
test('/login and /logout redirect home', async () => {
  for (const p of ['/login', '/logout']) {
    const res = await get(p);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');
  }
});

// --- Happy paths return well-formed data -----------------------------------
test('/api/songs returns array of well-formed song rows', async () => {
  const res = await get(`/api/songs?artist=${JT}`);
  assert.equal(res.status, 200);
  const rows = await res.json();
  assert.ok(Array.isArray(rows) && rows.length > 0, 'expected non-empty array');
  for (const r of rows.slice(0, 5)) {
    assert.ok('id' in r && 'title' in r, 'row has id+title');
    // NOTE: pg serializes ::bigint columns as strings (JS can't hold 64-bit
    // ints safely). The frontend always wraps these in Number(); verify the
    // values are at least finite-numeric strings.
    assert.ok(Number.isFinite(Number(r.cumulative)), 'cumulative is numeric');
    assert.ok(Number.isFinite(Number(r.daily_gain)), 'daily_gain is numeric');
  }
});

test('/api/songs is sorted by cumulative descending (numeric)', async () => {
  const res = await get(`/api/songs?artist=${JT}`);
  const rows = await res.json();
  for (let i = 1; i < rows.length; i++) {
    assert.ok(Number(rows[i - 1].cumulative) >= Number(rows[i].cumulative), `row ${i} out of order`);
  }
});

test('hidden frozen track (Suit & Tie - Radio Edit) is excluded everywhere', async () => {
  const res = await get(`/api/songs?artist=${JT}`);
  const rows = await res.json();
  assert.ok(!rows.some(r => r.id === '6233Z1W8t9Wn1f1gZqHhQ5'), 'hidden track id must not appear');
});

test('/api/stats, /api/artist-stats, /api/albums, /api/milestones-reached -> 200', async () => {
  for (const p of [`/api/stats?artist=${JT}`, `/api/artist-stats?artist=${JT}`, `/api/albums?artist=${JT}`, `/api/milestones-reached?artist=${JT}`]) {
    const res = await get(p);
    assert.equal(res.status, 200, `${p} should be 200`);
  }
});

test('/api/stats exposes snapshot coherence metadata', async () => {
  const res = await get(`/api/stats?artist=${JT}`);
  assert.equal(res.status, 200);
  const stats = await res.json();
  assert.equal(typeof stats.snapshot_loading, 'boolean');
  assert.match(stats.target_snapshot_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(stats.last_update, /^\d{4}-\d{2}-\d{2}$/);
});

test('The 20/20 Experience editions remain separate album cards', async () => {
  const res = await get(`/api/albums?artist=${JT}`);
  assert.equal(res.status, 200);
  const albums = await res.json();
  const byId = new Map(albums.map(album => [album.album_id, album]));

  const part1 = byId.get('0O82niJ0NpcptYRxogeEZu');
  const part2 = byId.get('5lYzReGzcSNF0Gx47wm6qU');
  const complete = byId.get('6NTQnlMBfYpPhDy1sXtVRG');
  assert.ok(part1, 'Part 1 Deluxe card is present');
  assert.ok(part2, '2 of 2 Deluxe card is present');
  assert.ok(complete, 'Complete Experience card is present');
  assert.equal(part1.album_title, 'The 20/20 Experience (Deluxe Version)');
  assert.equal(part2.album_title, 'The 20/20 Experience - 2 of 2 (Deluxe)');
  assert.equal(complete.album_title, 'The 20/20 Experience - The Complete Experience');
  assert.ok(Number(part1.track_count) < 20, 'Part 1 must not absorb Part 2 or Complete');
  assert.ok(Number(complete.track_count) > 20, 'Complete keeps its physical tracks and radio-edit extras');
});

test('LISA new releases appear alongside her curated collaboration releases', async () => {
  const artist = '5L1lO4eRHmJ7a0Q6csE5cT';
  const res = await get(`/api/albums?artist=${artist}`);
  assert.equal(res.status, 200);
  const albums = await res.json();
  const ep = albums.find(album => album.album_id === '7H0c8sfmrbAbrMjYuEvWQk');
  assert.ok(ep, 'PRESS PLAY is present without a title allowlist entry');
  assert.equal(ep.album_title, 'PRESS PLAY');
  assert.equal(ep.track_count, 6);
  assert.ok(albums.some(album => /^Priceless/i.test(album.album_title)), 'curated collaboration remains');
  assert.ok(!albums.some(album => ['63AicYq6PMi8MmtumYd4F7', '7kIi4z3UO8ZqH3GVX18p7h'].includes(album.album_id)),
    'unrelated releases with the same title stay excluded');

  const tracksRes = await get(`/api/albums/${ep.album_id}/songs`);
  assert.equal(tracksRes.status, 200);
  const tracks = await tracksRes.json();
  assert.equal(tracks.length, 6);
  assert.deepEqual(tracks.map(track => track.title).sort(),
    ['SaWaDiKa', 'V12', 'Cobra', 'Tarantino', 'Cut U Off', 'Sweat'].sort());
});

test('retired category endpoints are unavailable', async () => {
  for (const url of ['/api/charts', '/api/ai-charts']) assert.equal((await get(url)).status, 404);
});

// --- Robustness: malformed / malicious input must never 5xx ----------------
test('unknown artist id never crashes (no 5xx)', async () => {
  const res = await get(`/api/songs?artist=doesnotexist123`);
  assert.ok(res.status < 500, `got ${res.status}`);
  if (res.status === 200) assert.ok(Array.isArray(await res.json()));
});

test('SQL-injection attempt in artist param is neutralized (no 5xx, no dump)', async () => {
  const payload = encodeURIComponent("' OR 1=1; DROP TABLE songs;--");
  const res = await get(`/api/songs?artist=${payload}`);
  assert.ok(res.status < 500, `injection caused ${res.status}`);
  if (res.status === 200) {
    const rows = await res.json();
    assert.ok(Array.isArray(rows), 'should be an array, not a dump');
  }
});

test('nonexistent album id -> no 5xx, array if 200', async () => {
  const res = await get(`/api/albums/0000000000nonexistent/songs`);
  assert.ok(res.status < 500, `got ${res.status}`);
  if (res.status === 200) assert.ok(Array.isArray(await res.json()));
});

test('nonexistent song/album history ids -> no 5xx', async () => {
  for (const p of ['/api/songs/0000nonexistent/history', '/api/albums/0000nonexistent/history']) {
    const res = await get(p);
    assert.ok(res.status < 500, `${p} -> ${res.status}`);
  }
});

test('stats for unknown artist -> no 5xx', async () => {
  const res = await get(`/api/stats?artist=garbage`);
  assert.ok(res.status < 500, `got ${res.status}`);
});

// --- Method handling -------------------------------------------------------
test('POST to a GET-only API route does not 5xx', async () => {
  const res = await fetch(`${BASE_URL}/api/songs?artist=${JT}`, { method: 'POST' });
  assert.ok(res.status < 500, `got ${res.status}`);
});
