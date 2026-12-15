'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { rehearse } = require('../scripts/jt-rehearsal');

function fakeRestore({ local = true, target = true, dropError = false } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql) {
      calls.push(sql);
      if (sql.includes('inet_server_addr')) return { rows: [{ local_socket: local, expected_target: target }] };
      if (sql.includes('AS candidates')) return { rows: [{ direct: '10', candidates: '5', missing: '0' }] };
      if (sql.includes('AS mismatches')) return { rows: [{ mismatches: '0' }] };
      if (sql.includes('AS compact_bytes')) return { rows: [{ compact_bytes: '100', original_bytes: '200', kept: '10' }] };
      if (sql.includes('AS scratch_bytes')) return { rows: [{ scratch_bytes: '1000', cache_bytes: '300' }] };
      if (sql.includes('DROP MATERIALIZED VIEW') && dropError) throw Error('dependent view');
      if (sql.includes('AS rebuilt_bytes')) return { rows: [{ rebuilt_bytes: '110', rebuilt_mismatches: '0' }] };
      return { rows: [] };
    },
  };
}

test('JT rehearsal refuses remote or unintended PostgreSQL targets', async () => {
  for (const config of [{ local: false }, { target: false }]) {
    const db = fakeRestore(config);
    await assert.rejects(rehearse(db), /isolated jt_restore/);
    assert.equal(db.calls.length, 1);
  }
});

test('JT rehearsal tests cache retirement and reports compact size, then rolls back', async () => {
  const db = fakeRestore();
  const result = await rehearse(db);
  assert.equal(result.projected_scratch_bytes, 510);
  assert.equal(result.below_500_decimal_mb, true);
  assert.ok(db.calls.includes('DROP MATERIALIZED VIEW IF EXISTS public.chart_daily_streams'));
  assert.ok(!db.calls.some(sql => /\bCASCADE\b/.test(sql)));
  assert.equal(db.calls.at(-1), 'ROLLBACK');
});

test('JT rehearsal rolls back without truncating history if cache has a dependency', async () => {
  const db = fakeRestore({ dropError: true });
  await assert.rejects(rehearse(db), /dependent view/);
  assert.ok(!db.calls.some(sql => /^TRUNCATE/.test(sql)));
  assert.equal(db.calls.at(-1), 'ROLLBACK');
});
