import { AppError } from '../../packages/server/core/errors.mjs';
import { expect, test } from 'bun:test';
import { fixture } from './helpers.mjs';
import { teamSourceFixture } from './linear-import-fixture.mjs';
import { collections, targetId } from '../../packages/imports/linear-source.mjs';

const original = 'https://uploads.linear.app/fixture/original.png';
const mismatch = 'https://uploads.linear.app/fixture/mismatch.png';
const plainLink = 'https://uploads.linear.app/fixture/download.png';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a49kAAAAASUVORK5CYII=',
  'base64',
);

async function importImages(f, teamKey = 'SRC') {
  const source = teamSourceFixture(teamKey);
  source.data.issues[0].description +=
    '\n\n![Reference](' +
    original +
    ')\n\n![Other](' +
    mismatch +
    ')\n\n[Download only](' +
    plainLink +
    ')';
  const created = await f.request('POST', '/api/v1/imports/linear', { manifest: source.manifest });
  expect(created.status).toBe(201);
  const run = created.data.id;
  for (const collection of collections)
    if (source.data[collection].length) {
      const staged = await f.request('POST', '/api/v1/imports/linear/' + run + '/records', {
        collection,
        records: source.data[collection],
      });
      expect(staged.status).toBe(200);
    }
  const plan = (await f.request('POST', '/api/v1/imports/linear/' + run + '/plan')).data;
  for (const file of plan.files) {
    const bytes =
      file.source_url === mismatch ? Buffer.from('<html>not a raster image</html>') : png;
    const result = await f.request(
      'PUT',
      '/api/v1/imports/linear/' + run + '/files/' + file.id + '/content',
      bytes,
      {
        raw: true,
        headers: {
          'content-type': 'image/png',
          'x-file-sha256': new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
          'x-file-name': 'reference.png',
        },
      },
    );
    expect(result.status).toBe(200);
  }
  const ready = (await f.request('POST', '/api/v1/imports/linear/' + run + '/plan')).data;
  const applied = await f.request('POST', '/api/v1/imports/linear/' + run + '/apply', {
    plan_hash: ready.plan_hash,
  });
  expect(applied.status).toBe(200);
  return {
    run,
    child: targetId(f.init.workspace_id, source.ids.org, 'issues', source.ids.child),
    parent: targetId(f.init.workspace_id, source.ids.org, 'issues', source.ids.issue),
    file: plan.files.find((file) => file.source_url === original),
    mismatch: plan.files.find((file) => file.source_url === mismatch),
    source,
  };
}
const imagePath = (issue, file) => '/api/v1/issues/' + issue + '/imported-files/' + file + '/image';

test('imported images are served inline only for the current task and preserve original download behavior', async () => {
  const f = await fixture();
  try {
    const { child, parent, file, source } = await importImages(f);
    const detail = await f.request('GET', '/api/v1/issues/' + child);
    expect(detail.data.description).toBe(source.data.issues[0].description);
    expect(detail.data.imported_images.map((image) => image.source_url)).toEqual(
      expect.arrayContaining([original, mismatch]),
    );
    expect(detail.data.imported_images.some((image) => image.source_url === plainLink)).toBe(false);
    expect((await f.request('GET', '/api/v1/issues/' + parent)).data.imported_images).toEqual([]);

    const image = await f.request('GET', imagePath(child, file.id));
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(image.headers.get('content-disposition')).toBe('inline');
    expect(image.headers.get('x-content-type-options')).toBe('nosniff');
    const download = await f.request('GET', '/api/v1/imported-files/' + file.id + '/content');
    expect(download.status).toBe(200);
    expect(download.headers.get('content-disposition')).toStartWith('attachment;');

    expect((await f.request('GET', imagePath(parent, file.id))).status).toBe(404);
    expect(
      (await f.request('GET', imagePath(child, file.id), undefined, { anonymous: true })).status,
    ).toBe(401);
    const updated = await f.request('PATCH', '/api/v1/issues/' + child, {
      version: detail.data.version,
      description: 'The picture was removed from this task.',
    });
    expect(updated.status).toBe(200);
    expect((await f.request('GET', imagePath(child, file.id))).status).toBe(404);
    expect((await f.request('GET', '/api/v1/imported-files/' + file.id + '/content')).status).toBe(
      200,
    );
  } finally {
    await f.close();
  }
});
test('declared raster MIME never bypasses the existing byte signature validation', async () => {
  const f = await fixture();
  try {
    const { child, mismatch: file } = await importImages(f);
    const response = await f.request('GET', imagePath(child, file.id));
    expect(response.status).toBe(415);
    expect(response.data.error.code).toBe('MEDIA_MISMATCH');
  } finally {
    await f.close();
  }
});

test('task images and catalog downloads choose the same completed import even when verification order differs', async () => {
  const f = await fixture();
  try {
    const first = await importImages(f),
      second = await importImages(f, 'NEXT');
    await f.db.transaction(async (tx) => {
      await tx.exec('UPDATE linear_imports SET completed_at=? WHERE id=?', [
        '2025-01-01T00:00:00Z',
        first.run,
      ]);
      await tx.exec('UPDATE linear_imports SET completed_at=? WHERE id=?', [
        '2025-02-01T00:00:00Z',
        second.run,
      ]);
      await tx.exec('UPDATE linear_import_files SET verified_at=? WHERE import_id=?', [
        '2025-03-01T00:00:00Z',
        first.run,
      ]);
      await tx.exec('UPDATE linear_import_files SET verified_at=? WHERE import_id=?', [
        '2025-02-01T00:00:00Z',
        second.run,
      ]);
    });
    const catalog = (await f.request('GET', '/api/v1/catalog')).data;
    const currentDownload = catalog.imported_files
      .filter((file) => file.source_url === original)
      .at(-1);
    const detail = (await f.request('GET', '/api/v1/issues/' + first.child)).data;
    const image = detail.imported_images.find((file) => file.source_url === original);
    expect(image.id).toBe(second.file.id);
    expect(image.id).toBe(currentDownload.id);
    expect((await f.request('GET', imagePath(first.child, image.id))).status).toBe(200);
    expect(
      (await f.request('GET', '/api/v1/imported-files/' + first.file.id + '/content')).status,
    ).toBe(200);
  } finally {
    await f.close();
  }
});
test('duplicate reference definitions authorize the image Markdown actually renders', async () => {
  const f = await fixture();
  try {
    const { child, file, mismatch: other } = await importImages(f);
    const current = (await f.request('GET', '/api/v1/issues/' + child)).data;
    const changed = await f.request('PATCH', '/api/v1/issues/' + child, {
      version: current.version,
      description: '![Reference][proof]\n\n[proof]: ' + original + '\n[proof]: ' + mismatch,
    });
    expect(changed.status).toBe(200);
    const detail = (await f.request('GET', '/api/v1/issues/' + child)).data;
    expect(detail.imported_images.map((image) => image.id)).toEqual([file.id]);
    expect((await f.request('GET', imagePath(child, file.id))).status).toBe(200);
    expect((await f.request('GET', imagePath(child, other.id))).status).toBe(404);
  } finally {
    await f.close();
  }
});

test('an empty first reference destination does not authorize a later imported image', async () => {
  const f = await fixture();
  try {
    const { child, file } = await importImages(f);
    const before = (await f.request('GET', '/api/v1/issues/' + child)).data;
    const description = '![Proof][proof]\n\n> [proof]: <>\n\n[proof]: ' + original;
    expect(
      (
        await f.request('PATCH', '/api/v1/issues/' + child, {
          version: before.version,
          description,
        })
      ).status,
    ).toBe(200);
    const detail = (await f.request('GET', '/api/v1/issues/' + child)).data;
    expect(detail.imported_images).toEqual([]);
    expect((await f.request('GET', imagePath(child, file.id))).status).toBe(404);
    expect((await f.request('GET', '/api/v1/imported-files/' + file.id + '/content')).status).toBe(
      200,
    );
  } finally {
    await f.close();
  }
});

test('private byte capability serves retained images only after task authorization', async () => {
  const f = await fixture();
  try {
    const { child, parent, file, mismatch: invalidFile } = await importImages(f);
    let activeTransactions = 0;
    const transaction = f.db.transaction.bind(f.db);
    f.db.transaction = async (...args) => {
      activeTransactions++;
      try {
        return await transaction(...args);
      } finally {
        activeTransactions--;
      }
    };
    const reads = [];
    f.storage.readBytes = async (key, { maxBytes }) => {
      expect(activeTransactions).toBe(0);
      const bytes = f.objects.get(key);
      expect(bytes).toBeDefined();
      expect(maxBytes).toBe(bytes.length);
      reads.push(key);
      return bytes;
    };
    f.storage.download = async () => {
      throw new Error('A retained-file route must not request a signed redirect');
    };
    expect((await f.request('GET', imagePath(parent, file.id))).status).toBe(404);
    expect(
      (await f.request('GET', imagePath(child, file.id), undefined, { anonymous: true })).status,
    ).toBe(401);
    expect(reads).toEqual([]);

    const response = await f.app.fetch(
      new Request(f.env.APP_URL + imagePath(child, file.id), {
        headers: { cookie: f.session },
      }),
    );
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('content-disposition')).toBe('inline');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
    expect(reads).toHaveLength(1);

    const download = await f.request('GET', '/api/v1/imported-files/' + file.id + '/content');
    expect(download.status).toBe(200);
    expect(download.headers.get('content-type')).toBe('application/octet-stream');
    expect(download.headers.get('content-disposition')).toStartWith('attachment;');
    expect((await f.request('GET', imagePath(child, invalidFile.id))).status).toBe(415);
  } finally {
    await f.close();
  }
});

test('private byte routes preserve retained checksum and size gates', async () => {
  const f = await fixture();
  try {
    const { child, file } = await importImages(f);
    const path = imagePath(child, file.id);
    f.storage.download = async () => ({ url: 'https://source.example.test/original.png' });
    for (const bytes of [Buffer.from(png).fill(0), png.subarray(0, png.length - 1)]) {
      f.storage.readBytes = async () => bytes;
      const response = await f.request('GET', path);
      expect(response.status).toBe(502);
      expect(response.data.error.code).toBe('IMPORTED_FILE_UNAVAILABLE');
    }
    delete f.storage.readBytes;
    const redirectOnly = await f.request('GET', path);
    expect(redirectOnly.status).toBe(502);
    expect(redirectOnly.data.error.code).toBe('IMPORTED_FILE_UNAVAILABLE');
  } finally {
    await f.close();
  }
});

test('import upload verifies private S3 bytes before marking the source ready', async () => {
  const f = await fixture();
  try {
    const source = teamSourceFixture('SDK');
    source.data.issues[0].description += '\n\n![Reference](' + original + ')';
    const created = await f.request('POST', '/api/v1/imports/linear', {
      manifest: source.manifest,
    });
    expect(created.status).toBe(201);
    const run = created.data.id;
    for (const collection of collections)
      if (source.data[collection].length)
        expect(
          (
            await f.request('POST', '/api/v1/imports/linear/' + run + '/records', {
              collection,
              records: source.data[collection],
            })
          ).status,
        ).toBe(200);
    const plan = (await f.request('POST', '/api/v1/imports/linear/' + run + '/plan')).data;
    const file = plan.files.find((item) => item.source_url === original);
    let corrupt = true;
    f.storage.readBytes = async (key, { maxBytes }) => {
      const value = Buffer.from(f.objects.get(key));
      expect(maxBytes).toBe(png.length);
      if (corrupt) value[value.length - 1] ^= 1;
      return value;
    };
    f.storage.download = async () => {
      throw new Error('Import readback must use private bytes, not a signed redirect');
    };
    const upload = () =>
      f.request('PUT', '/api/v1/imports/linear/' + run + '/files/' + file.id + '/content', png, {
        raw: true,
        headers: {
          'content-type': 'image/png',
          'x-file-sha256': new Bun.CryptoHasher('sha256').update(png).digest('hex'),
          'x-file-name': 'reference.png',
        },
      });
    const rejected = await upload();
    expect(rejected.status).toBe(502);
    expect(rejected.data.error.code).toBe('IMPORTED_READBACK_MISMATCH');
    const pending = await f.db.transaction(
      (tx) => tx.one('SELECT status FROM linear_import_files WHERE id=?', [file.id]),
      { readOnly: true },
    );
    expect(pending.status).toBe('pending');
    corrupt = false;
    expect((await upload()).status).toBe(200);
    const ready = await f.db.transaction(
      (tx) => tx.one('SELECT status FROM linear_import_files WHERE id=?', [file.id]),
      { readOnly: true },
    );
    expect(ready.status).toBe('ready');
  } finally {
    await f.close();
  }
});

test('retained-image HTTP failures distinguish provider I/O from configuration and access errors', async () => {
  const f = await fixture();
  try {
    const { child, file } = await importImages(f);
    for (const [failure, status, code] of [
      [new Error('Provider connection reset'), 502, 'IMPORTED_FILE_UNAVAILABLE'],
      [
        new AppError(503, 'STORAGE_NOT_CONFIGURED', 'Storage is not configured'),
        503,
        'STORAGE_NOT_CONFIGURED',
      ],
      [new AppError(403, 'FORBIDDEN', 'Private file is not authorized'), 403, 'FORBIDDEN'],
    ]) {
      f.storage.readBytes = async () => {
        throw failure;
      };
      const result = await f.request('GET', imagePath(child, file.id));
      expect(result.status).toBe(status);
      expect(result.data.error.code).toBe(code);
    }
  } finally {
    await f.close();
  }
});
