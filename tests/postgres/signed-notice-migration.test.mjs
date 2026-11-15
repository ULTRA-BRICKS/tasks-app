/** UB-132 signed-notice migration fixture on real PostgreSQL; never fall back to SQLite. */
import { test, expect } from 'bun:test';
import { parseSignedNoticeReceipt } from '../unit/signed-notice-evidence.mjs';
import { migrateSignedNoticeFixture } from '../unit/signed-notice-migration-fixture.mjs';
if (!process.env.TEST_DATABASE_URL)
  throw new Error('TEST_DATABASE_URL must select synthetic PostgreSQL');

test('signed-notice migration fixture holds every invariant on PostgreSQL', async () => {
  const teamKey = 'SNPG' + Math.random().toString(36).slice(2, 6).toUpperCase();
  // The parser requires the exact shared invariant set, each true, plus the receipt fields.
  const receipt = parseSignedNoticeReceipt(await migrateSignedNoticeFixture({ teamKey }));
  expect(receipt.dialect).toBe('postgres');
});
