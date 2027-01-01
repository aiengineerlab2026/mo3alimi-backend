import { createHash, createHmac } from 'node:crypto';

/** Small private objects (narration clips) in an S3-compatible bucket. The backend authorizes every read. */
export interface BlobStore {
  readonly status: 'ready' | 'missing_credentials';
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** null when the object does not exist. */
  get(key: string): Promise<Buffer | null>;
  remove(key: string): Promise<void>;
  /** A short-lived signed GET link straight to the object (the browser loads it directly), or null without one. */
  url?(key: string): string | null;
}

/** Keys are server-generated (narration: `<course uuid>/<section uuid>/<sha256>.wav`); anything else is refused. */
export const CLIP_KEY = /^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[0-9a-f]{64}\.wav$/;
const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const hmac = (k: string | Buffer, s: string) => createHmac('sha256', k).update(s).digest();

/**
 * Cloudflare R2 over its S3 API with AWS Signature V4 (region "auto"), path-style URLs. Credentials stay on the
 * server and never appear in logs or responses.
 * ponytail: single-object PUT/GET/DELETE only; add multipart if clips ever pass ~100 MB.
 */
export function r2Store(endpoint: string, bucket: string, accessKeyId: string, secretAccessKey: string, timeoutMs = 30_000, safeKey = CLIP_KEY): BlobStore {
  const base = endpoint.replace(/\/+$/, '');
  const host = endpoint ? new URL(base).host : '';
  async function send(method: 'PUT' | 'GET' | 'DELETE', key: string, body?: Buffer, contentType?: string) {
    if (!safeKey.test(key)) throw new Error('unsafe storage key');
    const path = `/${bucket}/${key}`;
    const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
    const date = amzDate.slice(0, 8);
    const payload = sha256(body ?? '');
    const headers: Record<string, string> = { host, 'x-amz-content-sha256': payload, 'x-amz-date': amzDate, ...(contentType && { 'content-type': contentType }) };
    const names = Object.keys(headers).sort();
    const canonical = [method, path, '', ...names.map((n) => `${n}:${headers[n] ?? ''}`), '', names.join(';'), payload].join('\n');
    const scope = `${date}/auto/s3/aws4_request`;
    const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), 'auto'), 's3'), 'aws4_request');
    const signature = createHmac('sha256', signingKey).update(['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')).digest('hex');
    return fetch(`${base}${path}`, {
      method,
      // fetch sets Host itself; the signed value is the same.
      headers: { ...Object.fromEntries(Object.entries(headers).filter(([n]) => n !== 'host')), authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` },
      body: body ? new Uint8Array(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
  const ready = !!(endpoint && bucket && accessKeyId && secretAccessKey);
  return {
    status: ready ? 'ready' : 'missing_credentials',
    /**
     * SigV4 query-string presign. Signed at the start of the current hour and valid 2 h, so a link is stable (browser-
     * cacheable) within the hour and always has at least an hour left.
     */
    url(key) {
      if (!ready || !safeKey.test(key)) return null;
      const hour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000);
      const amzDate = hour.toISOString().replace(/[-:]|\.\d{3}/g, '');
      const date = amzDate.slice(0, 8);
      const scope = `${date}/auto/s3/aws4_request`;
      const path = `/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
      const query = [
        ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
        ['X-Amz-Credential', `${accessKeyId}/${scope}`],
        ['X-Amz-Date', amzDate],
        ['X-Amz-Expires', '7200'],
        ['X-Amz-SignedHeaders', 'host'],
      ]
        .map(([k, v]) => `${encodeURIComponent(k ?? '')}=${encodeURIComponent(v ?? '')}`)
        .join('&');
      const canonical = ['GET', path, query, `host:${host}`, '', 'host', 'UNSIGNED-PAYLOAD'].join('\n');
      const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), 'auto'), 's3'), 'aws4_request');
      const signature = createHmac('sha256', signingKey).update(['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')).digest('hex');
      return `${base}${path}?${query}&X-Amz-Signature=${signature}`;
    },
    async put(key, body, contentType) {
      const r = await send('PUT', key, body, contentType);
      if (!r.ok) throw new Error(`r2 put ${r.status}`);
    },
    async get(key) {
      const r = await send('GET', key);
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`r2 get ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    },
    async remove(key) {
      const r = await send('DELETE', key);
      if (!r.ok && r.status !== 404) throw new Error(`r2 delete ${r.status}`);
    },
  };
}

/** In-memory store for tests and for running without R2 credentials in development. */
export function memoryBlobs(safeKey = CLIP_KEY): BlobStore & { keys(): string[] } {
  const m = new Map<string, Buffer>();
  return {
    status: 'ready',
    async put(key, body) {
      if (!safeKey.test(key)) throw new Error('unsafe storage key');
      m.set(key, body);
    },
    async get(key) {
      return m.get(key) ?? null;
    },
    async remove(key) {
      m.delete(key);
    },
    url: (key) => (m.has(key) ? `https://blobs.test/${key}` : null),
    keys: () => [...m.keys()],
  };
}
