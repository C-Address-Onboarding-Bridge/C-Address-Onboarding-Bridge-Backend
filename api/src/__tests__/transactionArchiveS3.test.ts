// S3 archive store (#1201): what it sends, with an injected client.
import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { S3ArchiveStore, archiveStoreFromEnv, FileArchiveStore } from '../services/transactionArchive';

describe('S3ArchiveStore', () => {
  it('uploads with prefix, content checksum, metadata and server-side encryption', async () => {
    const send = vi.fn(async () => ({}));
    const store = new S3ArchiveStore({ bucket: 'b', prefix: 'p/', kmsKeyId: 'kms-1' }, { send });
    const body = Buffer.from('payload');
    await store.put('transactions/2025/01/x.ndjson.gz', body, { sha256: 'abc', rowCount: 3 });
    const input = (send.mock.calls[0] as unknown as [{ input: Record<string, unknown> }])[0].input;
    expect(input).toMatchObject({
      Bucket: 'b',
      Key: 'p/transactions/2025/01/x.ndjson.gz',
      ChecksumSHA256: createHash('sha256').update(body).digest('base64'),
      Metadata: { 'content-sha256': 'abc', 'row-count': '3' },
      ServerSideEncryption: 'aws:kms',
      SSEKMSKeyId: 'kms-1',
    });
    expect(store.location).toBe('s3://b/p/');
  });

  it('defaults to SSE-S3 without a KMS key', async () => {
    const send = vi.fn(async () => ({}));
    await new S3ArchiveStore({ bucket: 'b' }, { send }).put('k', Buffer.from('x'), { sha256: 's', rowCount: 1 });
    expect((send.mock.calls[0] as unknown as [{ input: Record<string, unknown> }])[0].input.ServerSideEncryption).toBe('AES256');
  });

  it('reads objects back, and a missing key is null', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) } })
      .mockRejectedValueOnce(Object.assign(new Error('nope'), { name: 'NoSuchKey' }))
      .mockRejectedValueOnce(Object.assign(new Error('denied'), { name: 'AccessDenied' }));
    const store = new S3ArchiveStore({ bucket: 'b' }, { send });
    expect(await store.get('k')).toEqual(Buffer.from([1, 2, 3]));
    expect(await store.get('k')).toBeNull();
    await expect(store.get('k')).rejects.toThrow('denied');
  });
});

describe('archiveStoreFromEnv', () => {
  it('prefers S3, falls back to a directory, and refuses neither', () => {
    expect(archiveStoreFromEnv({ ARCHIVE_S3_BUCKET: 'b' })).toBeInstanceOf(S3ArchiveStore);
    expect(archiveStoreFromEnv({ ARCHIVE_DIR: '/tmp/a' })).toBeInstanceOf(FileArchiveStore);
    expect(() => archiveStoreFromEnv({})).toThrow(/ARCHIVE_S3_BUCKET/);
  });
});
