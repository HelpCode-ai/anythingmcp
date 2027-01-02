import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Logger } from '@nestjs/common';
import { decodeBase64File, FileUploadService, MAX_CONTENT_BYTES } from './file-upload.service';
import { LocalFileStorage, type FileStorage } from '../file-search/storage/file-storage';

const ORG = 'org-a';
const OTHER = 'org-b';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);

/** Just enough of Prisma's `where` for the queries the service makes. */
function matches(row: Record<string, any>, where: Record<string, any> = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    if (k === 'OR') return (cond as any[]).some((c) => matches(row, c));
    const v = row[k];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('gt' in cond && !(v != null && v > cond.gt)) return false;
      if ('gte' in cond && !(v != null && v >= cond.gte)) return false;
      if ('lt' in cond && !(v != null && v < cond.lt)) return false;
      if ('lte' in cond && !(v != null && v <= cond.lte)) return false;
      if ('in' in cond && !cond.in.includes(v)) return false;
      return true;
    }
    return cond === null ? v == null : v === cond;
  });
}

function apply(row: Record<string, any>, data: Record<string, any>) {
  for (const [k, v] of Object.entries(data)) {
    row[k] = v && typeof v === 'object' && 'increment' in v ? (row[k] ?? 0) + v.increment : v;
  }
}

function fakePrisma(plan: string | null = 'starter', features: Record<string, unknown> | null = null) {
  const rows: Record<string, any>[] = [];
  const fileUpload = {
    rows,
    create: jest.fn(async ({ data }) => {
      const row = { state: 'pending', useCount: 0, publicDownloads: 0, purgedAt: null, expiresAt: null, bytes: null, mimeType: null, createdAt: new Date(), ...data };
      rows.push(row);
      return row;
    }),
    findUnique: jest.fn(async ({ where }) => rows.find((r) => matches(r, where)) ?? null),
    findFirst: jest.fn(async ({ where }) => rows.find((r) => matches(r, where)) ?? null),
    findMany: jest.fn(async ({ where, take }) => rows.filter((r) => matches(r, where)).slice(0, take ?? rows.length)),
    count: jest.fn(async ({ where }) => rows.filter((r) => matches(r, where)).length),
    aggregate: jest.fn(async ({ where }) => ({ _sum: { bytes: rows.filter((r) => matches(r, where)).reduce((s, r) => s + (r.bytes ?? 0), 0) } })),
    update: jest.fn(async ({ where, data }) => {
      const row = rows.find((r) => matches(r, where));
      if (!row) throw new Error('not found');
      apply(row, data);
      return row;
    }),
    updateMany: jest.fn(async ({ where, data }) => {
      const hit = rows.filter((r) => matches(r, where));
      hit.forEach((r) => apply(r, data));
      return { count: hit.length };
    }),
    deleteMany: jest.fn(async ({ where }) => {
      const keep = rows.filter((r) => !matches(r, where));
      const n = rows.length - keep.length;
      rows.splice(0, rows.length, ...keep);
      return { count: n };
    }),
  };
  const license = {
    findFirst: jest.fn(async () => (plan ? { plan, expiresAt: null, features } : null)),
  };
  return { fileUpload, license } as any;
}

describe('FileUploadService', () => {
  let dir: string;
  let prisma: ReturnType<typeof fakePrisma>;
  let svc: FileUploadService;
  const env = { ...process.env };

  function make(opts: { cloud?: boolean; plan?: string | null; features?: Record<string, unknown> | null } = {}) {
    prisma = fakePrisma(opts.plan === undefined ? 'starter' : opts.plan, opts.features ?? null);
    const deployment = { isCloud: () => opts.cloud ?? true } as any;
    svc = new FileUploadService(prisma, deployment);
    (svc as any).storageInstance = new LocalFileStorage(dir);
  }

  const tokenOf = (url: string) => url.split('/u/')[1];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'upload-spec-'));
    process.env.ENCRYPTION_KEY = 'test-key';
    process.env.SERVER_URL = 'https://cloud.example.com';
    delete process.env.FILE_UPLOADS_ENABLED;
    make();
  });

  afterEach(async () => {
    process.env = { ...env };
    await rm(dir, { recursive: true, force: true });
  });

  it('creates a one-time link with the plan cap and a reference', async () => {
    const link = await svc.createLink({ organizationId: ORG, filename: 'cover.png' });
    expect(link.upload_url).toMatch(/^https:\/\/cloud\.example\.com\/api\/uploads\/u\/[A-Za-z0-9_-]{32}$/);
    expect(link.file_ref).toMatch(/^amcp-file:[a-f0-9]{24}$/);
    expect(link.max_bytes).toBe(50 * 1024 * 1024);
    expect(link.file_kept_hours).toBe(8);
    expect(prisma.fileUpload.rows[0].tokenHash).not.toContain(tokenOf(link.upload_url));
  });

  it('offers a browser page with the same token and reports the link state', async () => {
    process.env.FRONTEND_URL = 'https://cloud.example.com';
    const link = await svc.createLink({ organizationId: ORG, filename: 'cover.png' });
    const token = tokenOf(link.upload_url);
    expect(link.browser_upload_url).toBe(`https://cloud.example.com/upload/${token}`);
    expect(link.filename).toBe('cover.png');
    await expect(svc.linkStatus(token)).resolves.toMatchObject({ filename: 'cover.png', state: 'waiting', bytes: null });
    await svc.receive(token, Readable.from([PNG]), PNG.length);
    await expect(svc.linkStatus(token)).resolves.toMatchObject({ state: 'uploaded', bytes: PNG.length });
    prisma.fileUpload.rows[0].expiresAt = new Date(Date.now() - 1000);
    await expect(svc.linkStatus(token)).resolves.toMatchObject({ state: 'expired' });
    await expect(svc.linkStatus('x'.repeat(32))).rejects.toThrow(/does not exist/);
  });

  it('refuses program files, missing extensions, oversize and a Cloud workspace without a plan', async () => {
    await expect(svc.createLink({ organizationId: ORG, filename: 'setup.exe' })).rejects.toThrow(/Program files/);
    await expect(svc.createLink({ organizationId: ORG, filename: 'noext' })).rejects.toThrow(/extension/);
    await expect(svc.createLink({ organizationId: ORG, filename: 'big.zip', sizeBytes: 60 * 1024 * 1024 })).rejects.toThrow(/up to 50 MB/);
    make({ plan: null });
    await expect(svc.createLink({ organizationId: ORG, filename: 'a.png' })).rejects.toThrow(/active plan/);
  });

  it('works on self-hosted without any licence (every edition)', async () => {
    make({ cloud: false, plan: null });
    const link = await svc.createLink({ organizationId: ORG, filename: 'a.png' });
    expect(link.max_bytes).toBe(100 * 1024 * 1024);
  });

  it('enforces the daily count per plan and the kill switch', async () => {
    make({ plan: 'trial' });
    for (let i = 0; i < 50; i++) await svc.createLink({ organizationId: ORG, filename: `f${i}.png` });
    await expect(svc.createLink({ organizationId: ORG, filename: 'one-more.png' })).rejects.toThrow(/50 uploads per day/);
    await expect(svc.createLink({ organizationId: OTHER, filename: 'other.png' })).resolves.toBeDefined();
    process.env.FILE_UPLOADS_ENABLED = 'false';
    await expect(svc.createLink({ organizationId: OTHER, filename: 'x.png' })).rejects.toThrow(/switched off/);
  });

  it('takes the daily count from the licence feature uploadsPerDay and the file size from the plan', async () => {
    make({ plan: 'trial', features: { uploadsPerDay: 52 } });
    for (let i = 0; i < 52; i++) await svc.createLink({ organizationId: ORG, filename: `f${i}.png` });
    await expect(svc.createLink({ organizationId: ORG, filename: 'one-more.png' })).rejects.toThrow(/52 uploads per day/);
    await expect(svc.createLink({ organizationId: OTHER, filename: 'big.zip', sizeBytes: 30 * 1024 * 1024 })).rejects.toThrow(/up to 25 MB/);
    // With several active licences the newest one decides, plan and feature alike.
    expect(prisma.license.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: ORG, status: 'active' },
        orderBy: { createdAt: 'desc' },
        select: expect.objectContaining({ plan: true, features: true }),
      }),
    );
  });

  it('receives the file once, sniffs its type and resolves it only for the same workspace', async () => {
    const link = await svc.createLink({ organizationId: ORG, filename: 'cover.png' });
    const token = tokenOf(link.upload_url);
    const res = await svc.receive(token, Readable.from([PNG.subarray(0, 5), PNG.subarray(5)]), PNG.length);
    expect(res).toMatchObject({ file_ref: link.file_ref, bytes: PNG.length, public_url_possible: true });
    expect(prisma.fileUpload.rows[0]).toMatchObject({ state: 'ready', mimeType: 'image/png' });

    await expect(svc.receive(token, Readable.from([PNG]), PNG.length)).rejects.toThrow(/already used/);

    const file = await svc.resolveForEngine(link.file_ref, ORG);
    expect(file.buffer.equals(PNG)).toBe(true);
    expect(file).toMatchObject({ filename: 'cover.png', contentType: 'image/png' });
    expect(prisma.fileUpload.rows[0].useCount).toBe(1);

    await expect(svc.resolveForEngine(link.file_ref, OTHER)).rejects.toThrow(/unknown or has expired/);
    await expect(svc.resolveForEngine(link.file_ref, undefined)).rejects.toThrow(/unknown or has expired/);
  });

  it('aborts an upload past the cap while streaming and marks the link failed', async () => {
    make({ cloud: false, plan: null });
    process.env.FILE_UPLOADS_MAX_FILE_BYTES = '100';
    const link = await svc.createLink({ organizationId: ORG, filename: 'big.zip' });
    await expect(svc.receive(tokenOf(link.upload_url), Readable.from([Buffer.alloc(60), Buffer.alloc(60)]), null)).rejects.toThrow(/larger than/);
    expect(prisma.fileUpload.rows[0].state).toBe('failed');
  });

  it('retries a passing storage reset from the temp file with a fresh stream', async () => {
    const storage = (svc as any).storageInstance as FileStorage;
    const real = storage.putStream.bind(storage);
    const seen: Readable[] = [];
    const put = jest.spyOn(storage, 'putStream').mockImplementation(async (key: string, body: Readable, size: number, type: string) => {
      seen.push(body);
      if (seen.length === 1) {
        body.destroy();
        throw Object.assign(new Error('socket hang up'), { name: 'TimeoutError' });
      }
      return real(key, body, size, type);
    });
    const link = await svc.createLink({ organizationId: ORG, filename: 'cover.png' });
    const res = await svc.receive(tokenOf(link.upload_url), Readable.from([PNG]), PNG.length);
    expect(res).toMatchObject({ file_ref: link.file_ref, bytes: PNG.length });
    expect(put).toHaveBeenCalledTimes(2);
    expect(seen[0]).not.toBe(seen[1]);
    expect(prisma.fileUpload.rows[0].state).toBe('ready');
    expect((await svc.resolveForEngine(link.file_ref, ORG)).buffer.equals(PNG)).toBe(true);
  });

  it('answers 503 when storage keeps failing and keeps the link usable for another try', async () => {
    const storage = (svc as any).storageInstance as FileStorage;
    const put = jest.spyOn(storage, 'putStream').mockImplementation(async (_key: string, body: Readable) => {
      body.destroy();
      throw Object.assign(new Error('socket hang up'), { name: 'TimeoutError' });
    });
    const link = await svc.createLink({ organizationId: ORG, filename: 'cover.png' });
    const token = tokenOf(link.upload_url);
    const err = await svc.receive(token, Readable.from([PNG]), PNG.length).catch((e) => e);
    expect(err.getStatus()).toBe(503);
    expect(err.message).toMatch(/same link/);
    expect(put).toHaveBeenCalledTimes(3);
    expect(prisma.fileUpload.rows[0].state).toBe('pending');
    expect((await svc.linkStatus(token)).state).toBe('waiting');

    put.mockRestore();
    await expect(svc.receive(token, Readable.from([PNG]), PNG.length)).resolves.toMatchObject({ bytes: PNG.length });
    expect(prisma.fileUpload.rows[0].state).toBe('ready');
  });

  it('says a reference is not uploaded yet while its link still waits, and unknown otherwise', async () => {
    const link = await svc.createLink({ organizationId: ORG, filename: 'cover.png' });
    await expect(svc.resolveForEngine(link.file_ref, ORG)).rejects.toThrow(/not been uploaded yet/);
    await expect(svc.publicUrl(link.file_ref, ORG)).rejects.toThrow(/not been uploaded yet/);
    await expect(svc.resolveForEngine(link.file_ref, OTHER)).rejects.toThrow(/unknown or has expired/);
    prisma.fileUpload.rows[0].uploadBy = new Date(Date.now() - 1000);
    await expect(svc.resolveForEngine(link.file_ref, ORG)).rejects.toThrow(/unknown or has expired/);
  });

  it('marks the link failed when storage fails after the link expired', async () => {
    const storage = (svc as any).storageInstance as FileStorage;
    jest.spyOn(storage, 'putStream').mockImplementation(async (_key: string, body: Readable) => {
      body.destroy();
      prisma.fileUpload.rows[0].uploadBy = new Date(Date.now() - 1000);
      throw new Error('reset');
    });
    const link = await svc.createLink({ organizationId: ORG, filename: 'cover.png' });
    await expect(svc.receive(tokenOf(link.upload_url), Readable.from([PNG]), PNG.length)).rejects.toThrow(/new upload link/);
    expect(prisma.fileUpload.rows[0].state).toBe('failed');
  });

  it('refuses a declared Content-Length over the cap before reading, and an empty body', async () => {
    const link = await svc.createLink({ organizationId: ORG, filename: 'a.zip' });
    await expect(svc.receive(tokenOf(link.upload_url), Readable.from([]), 51 * 1024 * 1024)).rejects.toThrow(/larger than/);
    expect(prisma.fileUpload.rows[0].state).toBe('pending');
    await expect(svc.receive(tokenOf(link.upload_url), Readable.from([]), 0)).rejects.toThrow(/empty/);
  });

  it('answers 429 while every upload slot is taken and keeps the link pending', async () => {
    const link = await svc.createLink({ organizationId: ORG, filename: 'a.png' });
    (svc as any).active = 8;
    const err = await svc.receive(tokenOf(link.upload_url), Readable.from([PNG]), PNG.length).catch((e) => e);
    expect(err.getStatus()).toBe(429);
    expect(err.message).toMatch(/same link/);
    expect(prisma.fileUpload.rows[0].state).toBe('pending');
    (svc as any).active = 0;
    await expect(svc.receive(tokenOf(link.upload_url), Readable.from([PNG]), PNG.length)).resolves.toMatchObject({ bytes: PNG.length });
  });

  it('refuses an expired link', async () => {
    const link = await svc.createLink({ organizationId: ORG, filename: 'a.png' });
    prisma.fileUpload.rows[0].uploadBy = new Date(Date.now() - 1000);
    await expect(svc.receive(tokenOf(link.upload_url), Readable.from([PNG]), PNG.length)).rejects.toThrow(/expired/);
  });

  it('issues public URLs only for media whose bytes match, verifies the signature and caps downloads', async () => {
    const link = await svc.createLink({ organizationId: ORG, filename: 'cover.png' });
    await svc.receive(tokenOf(link.upload_url), Readable.from([PNG]), PNG.length);
    const pub = await svc.publicUrl(link.file_ref, ORG);
    const signed = pub.public_url.split('/api/uploads/f/')[1].split('/')[0];
    const file = await svc.openPublic(signed);
    expect(file.mimeType).toBe('image/png');
    file.stream.destroy();

    await expect(svc.publicUrl(link.file_ref, OTHER)).rejects.toThrow(/unknown or has expired/);
    await expect(svc.openPublic(signed.replace(/.$/, signed.endsWith('A') ? 'B' : 'A'))).rejects.toThrow(/Invalid link/);
    // Every other spelling of the last character is refused, including ones that decode to the same bytes.
    const sig = signed.split('.')[3];
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    for (const c of alphabet) {
      if (c === sig.slice(-1)) continue;
      await expect(svc.openPublic(signed.slice(0, -1) + c)).rejects.toThrow(/Invalid link/);
    }

    prisma.fileUpload.rows[0].publicDownloads = 50;
    await expect(svc.openPublic(signed)).rejects.toThrow(/no longer available/);

    // A ".png" that is really HTML never gets a public link.
    const fake = await svc.createLink({ organizationId: ORG, filename: 'fake.png' });
    await svc.receive(tokenOf(fake.upload_url), Readable.from([Buffer.from('<html><script>x</script></html>')]), null);
    await expect(svc.publicUrl(fake.file_ref, ORG)).rejects.toThrow(/Public links are only made/);
    // ZIPs stay reference-only.
    const zip = await svc.createLink({ organizationId: ORG, filename: 'pack.zip' });
    await svc.receive(tokenOf(zip.upload_url), Readable.from([Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])]), null);
    await expect(svc.publicUrl(zip.file_ref, ORG)).rejects.toThrow(/Public links are only made/);
  });

  describe('uploadContent (file_upload_content)', () => {
    const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(300, 7)]);
    const send = (over: Record<string, unknown> = {}) =>
      svc.uploadContent({ organizationId: ORG, filename: 'invoice.pdf', contentBase64: PDF.toString('base64'), ...over });

    it('stores the file like an uploaded one: same reference, type check, expiry and workspace isolation', async () => {
      const res = await send({ userId: 'user-1', mcpServerId: 'srv-1' });
      expect(res).toMatchObject({ filename: 'invoice.pdf', bytes: PDF.length, public_url_possible: true });
      expect(res.file_ref).toMatch(/^amcp-file:[a-f0-9]{24}$/);
      expect(prisma.fileUpload.rows[0]).toMatchObject({
        state: 'ready', organizationId: ORG, createdByUserId: 'user-1', mcpServerId: 'srv-1', mimeType: 'application/pdf',
      });
      const hours = (Date.parse(res.expires_at) - Date.now()) / 3600_000;
      expect(hours).toBeGreaterThan(7.9);
      expect(hours).toBeLessThanOrEqual(8);
      const file = await svc.resolveForEngine(res.file_ref, ORG);
      expect(file.buffer.equals(PDF)).toBe(true);
      expect(file).toMatchObject({ filename: 'invoice.pdf', contentType: 'application/pdf' });
      await expect(svc.resolveForEngine(res.file_ref, OTHER)).rejects.toThrow(/unknown or has expired/);
    });

    it('accepts line-wrapped base64', async () => {
      const wrapped = PDF.toString('base64').replace(/(.{76})/g, '$1\r\n');
      await expect(send({ contentBase64: wrapped })).resolves.toMatchObject({ bytes: PDF.length });
    });

    it.each([
      ['a missing value', undefined, /Pass content_base64/],
      ['an empty value', ' \n', /file is empty/],
      ['a data: URL', 'data:application/pdf;base64,JVBERi0=', /data: URL/],
      ['other characters', 'JVBE*i0=', /not valid base64/],
      ['the URL-safe alphabet', 'JVBE_i0=', /not valid base64/],
      ['missing padding', 'JVBERi0', /not valid base64/],
      ['padding in the middle', 'JV==Ri0=', /not valid base64/],
      ['padding only', '====', /not valid base64/],
    ])('refuses %s without using up an upload', async (_what, contentBase64, message) => {
      await expect(send({ contentBase64 })).rejects.toThrow(message);
      expect(prisma.fileUpload.rows).toHaveLength(0);
    });

    it('takes exactly 5 MB and refuses one byte more before decoding it', async () => {
      const over = Buffer.alloc(MAX_CONTENT_BYTES + 1).toString('base64');
      const from = jest.spyOn(Buffer, 'from');
      try {
        expect(() => decodeBase64File(over)).toThrow(/has 5242881 bytes.*up to 5 MB \(5242880 bytes\).*file_upload_link/);
        expect(from).not.toHaveBeenCalled();
      } finally {
        from.mockRestore();
      }
      expect(decodeBase64File(Buffer.alloc(MAX_CONTENT_BYTES).toString('base64'))).toHaveLength(MAX_CONTENT_BYTES);
    });

    it('keeps every limit of an upload link', async () => {
      await expect(send({ filename: 'setup.exe' })).rejects.toThrow(/Program files/);
      await expect(send({ filename: 'noext' })).rejects.toThrow(/extension/);
      make({ plan: null });
      await expect(send()).rejects.toThrow(/active plan/);

      // One daily count for both ways.
      make({ plan: 'trial' });
      for (let i = 0; i < 49; i++) await svc.createLink({ organizationId: ORG, filename: `f${i}.png` });
      await send();
      await expect(send()).rejects.toThrow(/50 uploads per day/);

      make({ plan: 'trial' });
      await send();
      prisma.fileUpload.rows[0].bytes = 500 * 1024 * 1024;
      await expect(send()).rejects.toThrow(/500 MB/);

      make({ cloud: false, plan: null });
      process.env.FILE_UPLOADS_MAX_FILE_BYTES = '100';
      await expect(send()).rejects.toThrow(/uploads files up to/);
      process.env.FILE_UPLOADS_ENABLED = 'false';
      await expect(send()).rejects.toThrow(/switched off/);
    });

    it('asks for the same call again when busy or when storage fails, never for a link', async () => {
      (svc as any).active = 8;
      const busy = await send().catch((e) => e);
      expect(busy.getStatus()).toBe(429);
      expect(busy.message).toMatch(/call file_upload_content again/);
      expect(prisma.fileUpload.rows).toHaveLength(0);

      (svc as any).active = 0;
      jest.spyOn((svc as any).storageInstance as FileStorage, 'putStream').mockImplementation(async (_key: string, body: Readable) => {
        body.destroy();
        throw new Error('reset');
      });
      const failed = await send().catch((e) => e);
      expect(failed.getStatus()).toBe(503);
      expect(failed.message).toMatch(/Call file_upload_content again/);
      expect(failed.message).not.toMatch(/link/);
    });

    it('writes neither the content nor the file name to the log, and quotes no content in an error', async () => {
      const lines: unknown[] = [];
      const spies = (['log', 'warn', 'error', 'debug'] as const).map((level) =>
        jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void lines.push(args)),
      );
      try {
        const secret = Buffer.from('customer secret content').toString('base64');
        await send({ contentBase64: secret });
        const err = await send({ contentBase64: `${secret}*` }).catch((e) => e);
        expect(err.message).not.toContain(secret.slice(0, 8));
        expect(lines).toHaveLength(1);
        expect(JSON.stringify(lines)).toMatch(/bytes=23/);
        expect(JSON.stringify(lines)).not.toContain(secret.slice(0, 8));
        expect(JSON.stringify(lines)).not.toContain('invoice.pdf');
        expect(JSON.stringify(prisma.fileUpload.rows)).not.toContain(secret.slice(0, 8));
      } finally {
        spies.forEach((s) => s.mockRestore());
      }
    });
  });

  it('sweeps expired files and dead links, and keeps live ones', async () => {
    const live = await svc.createLink({ organizationId: ORG, filename: 'live.png' });
    await svc.receive(tokenOf(live.upload_url), Readable.from([PNG]), PNG.length);
    const old = await svc.createLink({ organizationId: ORG, filename: 'old.png' });
    await svc.receive(tokenOf(old.upload_url), Readable.from([PNG]), PNG.length);
    await svc.createLink({ organizationId: ORG, filename: 'never.png' });
    const [rLive, rOld, rNever] = prisma.fileUpload.rows;
    rOld.expiresAt = new Date(Date.now() - 1000);
    rNever.uploadBy = new Date(Date.now() - 2 * 3600_000);

    expect(await svc.sweep()).toBe(2);
    expect(rOld.state).toBe('purged');
    expect(rNever.state).toBe('purged');
    expect(rLive.state).toBe('ready');
    await expect(svc.resolveForEngine(old.file_ref, ORG)).rejects.toThrow(/unknown or has expired/);
    await expect(svc.storage.open(rOld.storageKey)).rejects.toThrow();
    await expect(svc.resolveForEngine(live.file_ref, ORG)).resolves.toBeDefined();
  });
});
