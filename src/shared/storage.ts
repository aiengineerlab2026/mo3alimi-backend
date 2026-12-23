import { createReadStream } from 'node:fs';
import { appendFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';

/**
 * Private object storage for large media (part videos). Uploads are chunked and resumable, reads support byte
 * ranges (video seeking). Objects are never public: the backend authorizes every read and streams it.
 */
export interface ObjectStore {
  readonly status: 'ready' | 'missing_credentials';
  /** Starts a resumable upload of `size` bytes; returns a driver-specific handle. */
  begin(key: string, size: number, contentType: string): Promise<string>;
  /** Appends the next chunk; `offset` must equal the bytes already received. */
  append(handle: string, key: string, offset: number, bytes: Buffer): Promise<void>;
  /** Called once every byte has arrived. */
  complete(handle: string, key: string): Promise<void>;
  read(key: string, range?: { start: number; end?: number }): Promise<{ body: Readable; size: number; start: number; end: number }>;
  remove(key: string): Promise<void>;
}

/** Supabase resumable uploads need 6 MiB chunks (the last one may be smaller); every driver uses the same size. */
export const CHUNK_BYTES = 6 * 1024 * 1024;
/** Object keys are server-generated (`<course uuid>/<video uuid>`); anything else is refused. */
const SAFE_KEY = /^[0-9a-f-]{36}\/[0-9a-f-]{36}$/;
const checkKey = (key: string) => {
  if (!SAFE_KEY.test(key)) throw new Error('unsafe storage key');
  return key;
};

class StorageError extends Error {}

/** Supabase Storage over its REST + TUS APIs, with a server-only secret key. The bucket is private. */
export function supabaseStore(url: string, secretKey: string, bucket: string): ObjectStore {
  const base = url.replace(/\/+$/, '');
  const auth = { authorization: `Bearer ${secretKey}`, apikey: secretKey };
  let bucketReady: Promise<void> | null = null;
  const ensureBucket = () =>
    (bucketReady ??= fetch(`${base}/storage/v1/bucket`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ id: bucket, name: bucket, public: false }),
    }).then(async (r) => {
      // 409/400 "already exists" is fine; anything else is retried next time.
      if (!r.ok && r.status !== 409 && !(await r.text()).includes('already exists')) {
        bucketReady = null;
        throw new StorageError(`bucket ${r.status}`);
      }
    }));
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  return {
    status: url && secretKey ? 'ready' : 'missing_credentials',
    async begin(key, size, contentType) {
      await ensureBucket();
      const r = await fetch(`${base}/storage/v1/upload/resumable`, {
        method: 'POST',
        headers: {
          ...auth,
          'tus-resumable': '1.0.0',
          'upload-length': String(size),
          'x-upsert': 'true',
          'upload-metadata': `bucketName ${b64(bucket)},objectName ${b64(checkKey(key))},contentType ${b64(contentType)},cacheControl ${b64('3600')}`,
        },
      });
      const location = r.headers.get('location');
      if (r.status !== 201 || !location) throw new StorageError(`begin ${r.status}`);
      // Only ever PATCH our own Supabase host.
      if (new URL(location, base).origin !== new URL(base).origin) throw new StorageError('unexpected upload location');
      return new URL(location, base).toString();
    },
    async append(handle, _key, offset, bytes) {
      const r = await fetch(handle, {
        method: 'PATCH',
        headers: { ...auth, 'tus-resumable': '1.0.0', 'upload-offset': String(offset), 'content-type': 'application/offset+octet-stream' },
        body: new Uint8Array(bytes),
      });
      if (r.status !== 204) throw new StorageError(`append ${r.status}`);
    },
    async complete() {},
    async read(key, range) {
      const headers: Record<string, string> = { ...auth };
      if (range) headers.range = `bytes=${range.start}-${range.end ?? ''}`;
      const r = await fetch(`${base}/storage/v1/object/authenticated/${bucket}/${checkKey(key)}`, { headers });
      if (!r.ok || !r.body) throw new StorageError(`read ${r.status}`);
      const cr = /bytes (\d+)-(\d+)\/(\d+)/.exec(r.headers.get('content-range') ?? '');
      const length = Number(r.headers.get('content-length') ?? 0);
      const size = cr ? Number(cr[3]) : length;
      return { body: Readable.fromWeb(r.body as never), size, start: cr ? Number(cr[1]) : 0, end: cr ? Number(cr[2]) : size - 1 };
    },
    async remove(key) {
      await fetch(`${base}/storage/v1/object/${bucket}`, { method: 'DELETE', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ prefixes: [checkKey(key)] }) });
    },
  };
}

/**
 * Development only (refused in production by env validation): a private folder outside the web root, so videos
 * work without cloud credentials. Not for real data.
 */
export function localStore(dir: string): ObjectStore {
  const root = resolve(dir);
  const path = (key: string) => {
    const p = resolve(join(root, checkKey(key)));
    if (!p.startsWith(root + sep)) throw new Error('path escapes storage root');
    return p;
  };
  return {
    status: 'ready',
    async begin(key) {
      const p = path(key);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(`${p}.uploading`, new Uint8Array());
      return `${p}.uploading`;
    },
    async append(_handle, key, offset, bytes) {
      const tmp = `${path(key)}.uploading`;
      if ((await stat(tmp)).size !== offset) throw new StorageError('offset mismatch');
      await appendFile(tmp, new Uint8Array(bytes));
    },
    async complete(_handle, key) {
      await rename(`${path(key)}.uploading`, path(key));
    },
    async read(key, range) {
      const p = path(key);
      const { size } = await stat(p);
      const start = range?.start ?? 0;
      const end = Math.min(range?.end ?? size - 1, size - 1);
      return { body: createReadStream(p, { start, end }), size, start, end };
    },
    async remove(key) {
      const p = path(key);
      await rm(p, { force: true });
      await rm(`${p}.uploading`, { force: true });
    },
  };
}

/** Tests. */
export function memoryStore(): ObjectStore & { objects: Map<string, Buffer> } {
  const objects = new Map<string, Buffer>();
  const pending = new Map<string, Buffer>();
  return {
    objects,
    status: 'ready',
    async begin(key) {
      pending.set(checkKey(key), Buffer.alloc(0));
      return key;
    },
    async append(_h, key, offset, bytes) {
      const cur = pending.get(key);
      if (!cur || cur.length !== offset) throw new StorageError('offset mismatch');
      pending.set(key, Buffer.concat([cur, bytes]));
    },
    async complete(_h, key) {
      objects.set(key, pending.get(key) ?? Buffer.alloc(0));
      pending.delete(key);
    },
    async read(key, range) {
      const buf = objects.get(key);
      if (!buf) throw new StorageError('missing');
      const start = range?.start ?? 0;
      const end = Math.min(range?.end ?? buf.length - 1, buf.length - 1);
      return { body: Readable.from([buf.subarray(start, end + 1)]), size: buf.length, start, end };
    },
    async remove(key) {
      objects.delete(key);
      pending.delete(key);
    },
  };
}
