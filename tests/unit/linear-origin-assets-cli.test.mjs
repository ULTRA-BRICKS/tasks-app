import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { assetFixture } from './linear-origin-assets-fixture.mjs';
import { runOriginAssetRestoration } from '../../scripts/restore-linear-origin-assets.mjs';
test('asset operator uses explicit existing principal/database and recovered files, with no implicit apply or token issuance', async () => {
  const c = await assetFixture();
  try {
    const paths = { [c.file.id]: '/tmp/original-proof.txt' };
    const args = [
      '--postgres-env',
      'ORIGIN_TEST_DB',
      '--workspace',
      c.actor.workspace_id,
      '--actor',
      c.actor.id,
      '--input',
      '/tmp/asset-request.json',
    ];
    const tokens = await c.f.db.transaction((tx) => tx.all('SELECT * FROM api_tokens ORDER BY id'));
    const options = {
      env: { ...c.f.env, ORIGIN_TEST_DB: 'postgresql://operator@localhost/synthetic' },
      readInput: async () => JSON.stringify({ ...c.input, local_files: paths }),
      loadFile: async (path) => {
        expect(path).toBe('/tmp/original-proof.txt');
        return c.bytes;
      },
      openDatabase: async (config) => {
        expect(config.production).toBe(true);
        return { transaction: (...values) => c.f.db.transaction(...values), close: async () => {} };
      },
      storageFactory: () => c.storage,
    };
    const preview = await runOriginAssetRestoration(args, options);
    expect(preview.applied).toBe(false);
    expect(c.calls).toEqual([]);
    const result = await runOriginAssetRestoration(
      [...args, '--apply-plan', preview.plan_hash],
      options,
    );
    expect(result.applied).toBe(true);
    expect((await c.read()).parent.deleted_at).toBe('2026-11-01T00:00:00Z');
    expect(
      await c.f.db.transaction((tx) => tx.all('SELECT * FROM api_tokens ORDER BY id')),
    ).toEqual(tokens);
    await assert.rejects(
      runOriginAssetRestoration(args, {
        ...options,
        readInput: async () =>
          JSON.stringify({ ...c.input, local_files: { [c.file.id]: 'relative.txt' } }),
      }),
      { message: /absolute/ },
    );
  } finally {
    await c.f.close();
  }
});
