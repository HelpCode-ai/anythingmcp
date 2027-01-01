import { createHmac, hkdfSync } from 'node:crypto';
import { DeploymentService } from '../common/deployment.service';
import { normalizeEmail } from '../common/email.util';
import type { PrismaService } from '../common/prisma.service';
import { getRequiredSecret } from '../common/secrets.util';

/**
 * Keeps an unsubscribe beyond the account it was made with (Cloud).
 *
 * The mark is a column of the user row (`emailMarketingOptOut`) and goes with
 * it. When a marked account is deleted, a keyed hash of its address stays in
 * site_settings, and an account created later with the same address starts with
 * the mark set. Senders look at the mark only, never at the hash.
 *
 * The hash is read at the creation of an account and at no other time, so
 * whoever switches the emails on again in the settings keeps them on. A
 * deletion brings the hash in line with the mark at that moment: written when
 * it is set, removed when it is not.
 *
 * A self-hosted server sends none of these emails; nothing is kept there.
 */
export const ERASED_OPT_OUT_PREFIX = 'marketing_opt_out:';

/** The purpose of the derived key, used for nothing else. Never edit it in place. */
const HKDF_INFO = 'amcp:erased-opt-out:v1';

/** The site_settings key an address is kept under. It does not contain the address. */
export function erasedOptOutKey(email: string, encryptionKey: string = process.env.ENCRYPTION_KEY ?? ''): string {
  const key = hkdfSync('sha256', getRequiredSecret('ENCRYPTION_KEY', encryptionKey), Buffer.alloc(0), HKDF_INFO, 32);
  return ERASED_OPT_OUT_PREFIX + createHmac('sha256', Buffer.from(key)).update(normalizeEmail(email)).digest('hex');
}

/** What an account created with this address starts with; spread into the data of `user.create`. */
export async function rememberedOptOut(
  prisma: PrismaService,
  email: string,
): Promise<{ emailMarketingOptOut?: true }> {
  if (!new DeploymentService().isCloud()) return {};
  const kept = await prisma.siteSettings.findUnique({ where: { key: erasedOptOutKey(email) } });
  return kept ? { emailMarketingOptOut: true } : {};
}

/** The write that belongs into the transaction that deletes the account. */
export async function optOutToKeep(prisma: PrismaService, user: { id: string; email: string }) {
  if (!new DeploymentService().isCloud()) return [];
  const row = await prisma.user.findUnique({ where: { id: user.id }, select: { emailMarketingOptOut: true } });
  const key = erasedOptOutKey(user.email);
  return row?.emailMarketingOptOut
    ? [prisma.siteSettings.upsert({ where: { key }, create: { key, value: '1' }, update: {} })]
    : [prisma.siteSettings.deleteMany({ where: { key } })];
}
