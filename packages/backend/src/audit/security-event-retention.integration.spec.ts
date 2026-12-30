import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { PrismaClient } from '../generated/prisma/client';
import { SecurityEventRetentionService } from './security-event-retention.service';

// The real migrations, in a schema of their own: no application table is touched.
const databaseUrl = process.env.AUDIT_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

const SCHEMA = `security_event_retention_test_${process.pid}`;
const migration = (name: string) =>
  readFileSync(join(__dirname, '../../prisma/migrations', name, 'migration.sql'), 'utf8');

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date();
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

describePostgres('security event retention (PostgreSQL)', () => {
  let pool: Pool;
  let prisma: PrismaClient;

  const event = async (
    id: string,
    columns: {
      event?: string;
      actorType?: string;
      org?: string;
      actor?: string;
      target?: string;
      metadata?: object;
      createdAt?: Date;
    } = {},
  ) => {
    await prisma.securityEvent.create({
      data: {
        id,
        event: columns.event ?? 'PASSWORD_LOGIN_SUCCESS',
        actorType: columns.actorType ?? 'USER',
        organizationId: columns.org,
        actorUserId: columns.actor,
        targetUserId: columns.target,
        metadata: columns.metadata as any,
        createdAt: columns.createdAt ?? daysAgo(100),
      },
    });
  };
  const detachedAt = async (id: string) =>
    (await prisma.securityEvent.findUniqueOrThrow({ where: { id } })).detachedAt;
  const remaining = async () =>
    (await prisma.securityEvent.findMany({ select: { id: true }, orderBy: { id: 'asc' } })).map((r) => r.id);

  beforeAll(async () => {
    // One connection that stays open, so that the session settings hold.
    pool = new Pool({ connectionString: databaseUrl, max: 1, idleTimeoutMillis: 0 });
    await pool.query(`CREATE SCHEMA ${SCHEMA}`);
    await pool.query(`SET search_path TO ${SCHEMA}`);
    // A server time zone other than UTC must not shift the marks.
    await pool.query(`SET TIME ZONE 'Pacific/Honolulu'`);
    await pool.query(`
      CREATE TABLE organizations (id text PRIMARY KEY);
      CREATE TABLE users (id text PRIMARY KEY);
      CREATE TABLE identity_providers (id text PRIMARY KEY);
    `);
    await pool.query(migration('20260731120000_add_security_events'));
    // Rows from before the trigger existed, for the backfill test.
    await pool.query(`
      INSERT INTO users VALUES ('living');
      INSERT INTO identity_providers VALUES ('idp-living');
      INSERT INTO security_events (id, event, actor_type, target_user_id, metadata, created_at) VALUES
        ('gone-login',        'SOCIAL_LOGIN_SUCCESS',  'USER',      NULL,     NULL, '2026-10-01 10:00'),
        ('gone-wrong-pw',     'PASSWORD_LOGIN_FAILED', 'ANONYMOUS', NULL,     '{"reason":"wrong_password"}', '2026-10-01 10:00'),
        ('gone-reset',        'SESSIONS_REVOKED',      'USER',      NULL,     '{"reason":"password_reset"}', '2026-10-01 10:00'),
        ('gone-token',        'TOKEN_REJECTED',        'USER',      NULL,     '{"reason":"user_deleted"}', '2026-10-01 10:00'),
        ('gone-sso',          'SSO_LOGIN_FAILED',      'ANONYMOUS', NULL,     '{"providerId":"idp-gone"}', '2026-10-01 10:00'),
        ('kept-unknown',      'PASSWORD_LOGIN_FAILED', 'ANONYMOUS', NULL,     '{"reason":"unknown_account","emailHash":"x"}', '2026-10-01 10:00'),
        ('kept-social',       'SOCIAL_LOGIN_FAILED',   'ANONYMOUS', NULL,     '{"reason":"missing_state"}', '2026-10-01 10:00'),
        ('kept-sso',          'SSO_LOGIN_FAILED',      'ANONYMOUS', NULL,     '{"reason":"state_replayed_or_expired"}', '2026-10-01 10:00'),
        ('kept-sso-living',   'SSO_LOGIN_FAILED',      'ANONYMOUS', NULL,     '{"providerId":"idp-living"}', '2026-10-01 10:00'),
        ('kept-token-anon',   'TOKEN_REJECTED',        'ANONYMOUS', NULL,     '{"reason":"unresolvable_subject"}', '2026-10-01 10:00'),
        ('kept-token-living', 'TOKEN_REJECTED',        'USER',      'living', '{"reason":"revoked"}', '2026-10-01 10:00'),
        ('kept-reset-living', 'SESSIONS_REVOKED',      'USER',      'living', '{"reason":"password_reset"}', '2026-10-01 10:00');
    `);
    await pool.query(migration('20261230170000_security_events_detached_at'));
    await pool.query(migration('20261230170100_security_events_backfill_detached_at'));
    await pool.query(migration('20261230170200_add_security_events_created_at_idx'));
    await pool.query(migration('20261230170300_add_security_events_detached_at_idx'));
    prisma = new PrismaClient({ adapter: new PrismaPg(pool, { schema: SCHEMA }) });
  });

  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await prisma?.$disconnect();
    await pool?.end();
  });

  it('backfill: tells events of deleted workspaces from events that never had one', async () => {
    const rows = await prisma.securityEvent.findMany({ orderBy: { id: 'asc' } });
    expect(rows.filter((r) => r.detachedAt).map((r) => r.id)).toEqual([
      'gone-login',
      'gone-reset',
      'gone-sso',
      'gone-token',
      'gone-wrong-pw',
    ]);
    expect(rows.filter((r) => !r.detachedAt)).toHaveLength(7);
    // Counted from the event itself: never later than the deletion.
    for (const r of rows) if (r.detachedAt) expect(r.detachedAt).toEqual(r.createdAt);
  });

  describe('after the migration', () => {
    beforeEach(async () => {
      await pool.query('DELETE FROM security_events; DELETE FROM organizations; DELETE FROM users;');
      await pool.query(`INSERT INTO organizations VALUES ('org-a'), ('org-b')`);
      await pool.query(`INSERT INTO users VALUES ('ann'), ('ben')`);
    });

    it('marks the events of a workspace at the moment it is deleted, however it is deleted', async () => {
      await event('a1', { org: 'org-a', actor: 'ann' });
      await event('b1', { org: 'org-b', actor: 'ben' });
      await event('none', { event: 'SOCIAL_LOGIN_FAILED', actorType: 'ANONYMOUS' });

      const before = Date.now();
      await pool.query(`DELETE FROM organizations WHERE id = 'org-a'`);

      const marked = (await detachedAt('a1'))!.getTime();
      expect(Math.abs(marked - before)).toBeLessThan(60_000);
      expect(await detachedAt('b1')).toBeNull();
      expect(await detachedAt('none')).toBeNull();

      // Deleting the account later does not restart the period.
      await pool.query(`DELETE FROM users WHERE id = 'ann'`);
      expect((await detachedAt('a1'))!.getTime()).toBe(marked);
    });

    it('a deleted account: marks its events without a workspace, not those of a living workspace', async () => {
      await event('ws', { org: 'org-a', actor: 'ann', target: 'ann' });
      await event('reset', { event: 'SESSIONS_REVOKED', actor: 'ann', target: 'ann' });
      await event('shared', { event: 'TOKEN_REJECTED', actor: 'ann', target: 'ben' });

      await pool.query(`DELETE FROM users WHERE id = 'ann'`);

      expect(await detachedAt('ws')).toBeNull();
      expect(await detachedAt('reset')).not.toBeNull();
      expect(await detachedAt('shared')).toBeNull();
      await pool.query(`DELETE FROM users WHERE id = 'ben'`);
      expect(await detachedAt('shared')).not.toBeNull();
    });

    it('Cloud: the sweep deletes by both rules and nothing else', async () => {
      await event('expired-ws', { org: 'org-b', actor: 'ben', createdAt: daysAgo(366) });
      await event('expired-none', { event: 'SOCIAL_LOGIN_FAILED', createdAt: daysAgo(366) });
      await event('kept-ws', { org: 'org-b', actor: 'ben', createdAt: daysAgo(364) });
      await event('kept-none', { event: 'SOCIAL_LOGIN_FAILED', createdAt: daysAgo(364) });
      await event('deleted-ws', { org: 'org-a', actor: 'ann' });
      await pool.query(`DELETE FROM organizations WHERE id = 'org-a'`);
      const service = new SecurityEventRetentionService(prisma as any, { isCloud: () => true } as any);

      await expect(service.sweep(NOW)).resolves.toEqual({ expired: 2, detached: 0 });
      expect(await remaining()).toEqual(['deleted-ws', 'kept-none', 'kept-ws']);

      await expect(service.sweep(new Date(NOW.getTime() + 29 * DAY_MS))).resolves.toMatchObject({ detached: 1 });
      expect(await remaining()).not.toContain('deleted-ws');
    });
  });
});
