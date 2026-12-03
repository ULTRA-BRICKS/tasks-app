import { AppError } from '../../packages/server/core/errors.mjs';
import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createStorage } from '../../packages/server/modules/attachments/service.mjs';
import { readRetainedFile } from '../../packages/server/modules/attachments/retained-file.mjs';

const env = {
  STORAGE_DRIVER: 's3',
  S3_ENDPOINT: 'https://objects.example.test',
  S3_BUCKET: 'private-proof',
  S3_ACCESS_KEY_ID: 'fixture-access',
  S3_SECRET_ACCESS_KEY: 'fixture-secret',
};
const retained = {
  object_key: 'authorized/original',
  bytes: 5,
  sha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
  filename: 'original.txt',
};
function privateStore(response, options = {}) {
  const requests = [],
    configurations = [];
  class GetObjectCommand {
    constructor(input) {
      this.input = input;
    }
  }
  class S3Client {
    constructor(configuration) {
      configurations.push(configuration);
    }
    async send(command) {
      assert.ok(command instanceof GetObjectCommand);
      requests.push(command.input);
      return response();
    }
  }
  const storage = createStorage(
    { ...env, ...options },
    {
      loadS3SDK: async () => ({ S3Client, GetObjectCommand }),
    },
  );
  return { storage, requests, configurations };
}

for (const endpoint of [
  'https://objects.example.test',
  'https://fixture.r2.cloudflarestorage.com',
]) {
  test('retained bytes use the configured private SDK object at ' + endpoint, async () => {
    const body = Readable.from([Buffer.from('he'), Buffer.from('llo')]);
    const f = privateStore(() => ({ Body: body, ContentLength: 5 }), { S3_ENDPOINT: endpoint });
    const bytes = await readRetainedFile(retained, f.storage);
    assert.deepEqual(bytes, Buffer.from('hello'));
    assert.deepEqual(f.requests, [{ Bucket: 'private-proof', Key: 'authorized/original' }]);
    assert.equal(f.configurations[0].endpoint, endpoint);
    assert.equal(f.configurations[0].forcePathStyle, true);
    assert.ok(body.destroyed);
  });
}

test('S3 attachment downloads retain their signed redirect contract', async () => {
  // Signing is local; this never requests the synthetic endpoint.
  const storage = createStorage(env);
  const result = await storage.download('authorized/original', 'image/png', 'reference proof.png');
  const url = new URL(result.url);
  assert.equal(url.origin, env.S3_ENDPOINT);
  assert.equal(url.pathname, '/private-proof/authorized/original');
  assert.equal(url.searchParams.get('response-content-type'), 'image/png');
  assert.equal(
    url.searchParams.get('response-content-disposition'),
    "attachment; filename*=UTF-8''reference%20proof.png",
  );
  assert.equal(url.searchParams.get('X-Amz-Expires'), '60');
  assert.equal(result.bytes, undefined);
});

test('oversized declared S3 objects are closed before the first body read', async () => {
  let reads = 0;
  const body = new Readable({
    read() {
      reads++;
      this.push(Buffer.from('excess'));
      this.push(null);
    },
  });
  const f = privateStore(() => ({ Body: body, ContentLength: 6 }));
  await assert.rejects(
    () => readRetainedFile(retained, f.storage),
    (error) => error.code === 'IMPORTED_FILE_UNAVAILABLE',
  );
  assert.equal(reads, 0);
  assert.ok(body.destroyed);
});

test('S3 streams without ContentLength stop when the retained size is exceeded', async () => {
  let closed = false,
    lateRead = false;
  const body = (async function* () {
    try {
      yield Buffer.from('hello');
      yield Buffer.from('!');
      lateRead = true;
      yield Buffer.from('must not be read');
    } finally {
      closed = true;
    }
  })();
  const f = privateStore(() => ({ Body: body }));
  await assert.rejects(
    () => readRetainedFile(retained, f.storage),
    (error) => error.code === 'IMPORTED_FILE_UNAVAILABLE',
  );
  assert.equal(lateRead, false);
  assert.equal(closed, true);
});

test('private reads consume a Web ReadableStream without an unbounded conversion', async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([104, 101]));
      controller.enqueue(new Uint8Array([108, 108, 111]));
      controller.close();
    },
  });
  const f = privateStore(() => ({ Body: body, ContentLength: 5 }));
  assert.deepEqual(await readRetainedFile(retained, f.storage), Buffer.from('hello'));
  assert.equal(body.locked, false);
});

test('retained verification rejects truncated or changed content from private storage', async () => {
  for (const value of ['hell', 'jello']) {
    const f = privateStore(() => ({
      Body: Readable.from([Buffer.from(value)]),
      ContentLength: value.length,
    }));
    await assert.rejects(
      () => readRetainedFile(retained, f.storage),
      (error) => error.code === 'IMPORTED_FILE_UNAVAILABLE',
    );
  }
});

test('retained byte reads never follow a download URL or use an unverified source URL', async () => {
  let downloaded = false;
  const storage = {
    download: async (key) => {
      downloaded = true;
      assert.equal(key, 'authorized/original');
      // Following even this network-free URL would return valid bytes and wrongly pass.
      return { url: 'data:text/plain,hello' };
    },
  };
  await assert.rejects(
    () =>
      readRetainedFile(
        {
          ...retained,
          source_url: 'https://source.example.test/untrusted',
        },
        storage,
      ),
    (error) => error.code === 'IMPORTED_FILE_UNAVAILABLE',
  );
  assert.equal(downloaded, true);
});

test('invalid retained sizes fail before any object-store request', async () => {
  const f = privateStore(() => {
    throw new Error('Unexpected private read');
  });
  for (const bytes of [0, -1, 'not-a-size', Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(
      () => readRetainedFile({ ...retained, bytes }, f.storage),
      (error) => error.code === 'IMPORTED_FILE_UNAVAILABLE',
    );
  assert.deepEqual(f.requests, []);
});

test('a rejected private SDK request returns the typed retained-file failure', async () => {
  const f = privateStore(async () => {
    throw new Error('Provider socket reset with private context');
  });
  await assert.rejects(
    () => readRetainedFile(retained, f.storage),
    (error) =>
      error instanceof AppError &&
      error.status === 502 &&
      error.code === 'IMPORTED_FILE_UNAVAILABLE' &&
      !error.message.includes('private context'),
  );
});

test('an interrupted private SDK body returns the typed failure and closes the stream', async () => {
  const body = Readable.from(
    (async function* () {
      yield Buffer.from('he');
      throw new Error('Provider stream interrupted');
    })(),
  );
  const f = privateStore(() => ({ Body: body, ContentLength: 5 }));
  await assert.rejects(() => readRetainedFile(retained, f.storage), {
    status: 502,
    code: 'IMPORTED_FILE_UNAVAILABLE',
  });
  assert.ok(body.destroyed);
});

test('private-read normalization preserves the real S3 configuration failure', async () => {
  const f = privateStore(
    () => {
      throw new Error('Unconfigured client must not send');
    },
    { S3_BUCKET: '' },
  );
  await assert.rejects(() => readRetainedFile(retained, f.storage), {
    status: 503,
    code: 'STORAGE_NOT_CONFIGURED',
  });
  assert.deepEqual(f.requests, []);
});

test('private-read normalization preserves typed authorization errors', async () => {
  const denied = new AppError(403, 'FORBIDDEN', 'This private file is not authorized');
  const f = privateStore(async () => {
    throw denied;
  });
  await assert.rejects(
    () => readRetainedFile(retained, f.storage),
    (error) => error === denied,
  );
});
