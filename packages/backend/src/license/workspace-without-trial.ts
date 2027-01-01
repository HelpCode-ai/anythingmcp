import type { PrismaService } from '../common/prisma.service';

/**
 * Cloud: workspaces that never get a free trial.
 *
 * A person whose workspace was deleted gets a new, empty one, so that the
 * account stays usable (CloudAccountService.ensureWorkspace,
 * OrganizationsService.deleteOrganization). That workspace is not a new
 * sign-up. The licence site would answer a trial request for it with the
 * person's earlier trial, which has ended; stored here, that licence would
 * make the new workspace look like one whose trial ended long ago.
 *
 * One site_settings row per workspace, holding its id only. Enforced in
 * LicenseService.requestTrialLicense, which every trial request goes through.
 */
export const WITHOUT_TRIAL_PREFIX = 'workspace_without_trial:';

type SettingsDb = Pick<PrismaService, 'siteSettings'>;

export async function markWithoutTrial(db: SettingsDb, organizationId: string): Promise<void> {
  const key = `${WITHOUT_TRIAL_PREFIX}${organizationId}`;
  await db.siteSettings.upsert({ where: { key }, create: { key, value: '1' }, update: {} });
}

export async function isWithoutTrial(db: SettingsDb, organizationId: string): Promise<boolean> {
  const row = await db.siteSettings.findUnique({
    where: { key: `${WITHOUT_TRIAL_PREFIX}${organizationId}` },
    select: { key: true },
  });
  return row !== null && row !== undefined;
}

/** Ids of the marked workspaces that still exist. Drops the marks of deleted ones. */
export async function workspacesWithoutTrial(
  db: Pick<PrismaService, 'siteSettings' | 'organization'>,
): Promise<string[]> {
  const rows = await db.siteSettings.findMany({
    where: { key: { startsWith: WITHOUT_TRIAL_PREFIX } },
    select: { key: true },
  });
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.key.slice(WITHOUT_TRIAL_PREFIX.length));
  const existing = new Set(
    (await db.organization.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((o) => o.id),
  );
  const gone = ids.filter((id) => !existing.has(id));
  if (gone.length > 0) {
    await db.siteSettings.deleteMany({ where: { key: { in: gone.map((id) => `${WITHOUT_TRIAL_PREFIX}${id}`) } } });
  }
  return [...existing];
}
