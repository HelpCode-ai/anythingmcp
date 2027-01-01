import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';

/**
 * Stable event slugs. Strings (not a Prisma enum) so adding one never needs a
 * migration. Grouped by plane, mirroring what an investigation actually asks:
 * who changed the trust anchor, who got in, what were they allowed to do, and
 * which client was authorized.
 */
export const SecurityEvents = {
  // ── Config plane: who changed the trust anchor ──────────────────────────
  IDP_CREATED: 'IDP_CREATED',
  IDP_UPDATED: 'IDP_UPDATED',
  IDP_DELETED: 'IDP_DELETED',
  IDP_SECRET_ROTATED: 'IDP_SECRET_ROTATED',
  IDP_ROLE_MAPPING_CHANGED: 'IDP_ROLE_MAPPING_CHANGED',
  SSO_ENFORCEMENT_CHANGED: 'SSO_ENFORCEMENT_CHANGED',
  RECOVERY_CODES_GENERATED: 'RECOVERY_CODES_GENERATED',
  RECOVERY_CODE_USED: 'RECOVERY_CODE_USED',
  SCIM_ENABLED: 'SCIM_ENABLED',
  SCIM_DISABLED: 'SCIM_DISABLED',
  SCIM_TOKEN_ROTATED: 'SCIM_TOKEN_ROTATED',

  // ── Connection grants: what a client may reach through the shared /mcp ──
  /** A user chose what an OAuth client may reach, while authorizing it. */
  MCP_GRANT_CREATED: 'MCP_GRANT_CREATED',
  /** The choice was changed from the dashboard, without reconnecting. */
  MCP_GRANT_CHANGED: 'MCP_GRANT_CHANGED',
  /** The connection was revoked; it now reaches nothing. */
  MCP_GRANT_REVOKED: 'MCP_GRANT_REVOKED',

  // ── Auth plane: who got in, and who failed to ───────────────────────────
  SSO_LOGIN_SUCCESS: 'SSO_LOGIN_SUCCESS',
  SSO_LOGIN_FAILED: 'SSO_LOGIN_FAILED',
  IDENTITY_LINKED: 'IDENTITY_LINKED',
  IDENTITY_UNLINKED: 'IDENTITY_UNLINKED',
  JIT_PROVISIONED: 'JIT_PROVISIONED',
  /** Cloud social sign-in (Google, Microsoft, GitHub). */
  SOCIAL_LOGIN_SUCCESS: 'SOCIAL_LOGIN_SUCCESS',
  SOCIAL_LOGIN_FAILED: 'SOCIAL_LOGIN_FAILED',
  /** A workspace was created through a social provider. */
  SOCIAL_SIGNUP: 'SOCIAL_SIGNUP',
  SOCIAL_IDENTITY_LINKED: 'SOCIAL_IDENTITY_LINKED',
  SOCIAL_IDENTITY_UNLINKED: 'SOCIAL_IDENTITY_UNLINKED',
  /**
   * A provider-verified email took over a local account whose address had
   * never been verified: its password, sessions, other connected sign-in
   * providers and API keys were dropped, because whoever set them never
   * proved they own the mailbox. Metadata: `removedIdentities` (providers),
   * `deactivatedApiKeys` (count).
   */
  SOCIAL_ACCOUNT_RECLAIMED: 'SOCIAL_ACCOUNT_RECLAIMED',
  /**
   * Email and password sign-in (dashboard, authorization page, accepting an
   * invitation with an existing account's password). Metadata: `surface`.
   */
  PASSWORD_LOGIN_SUCCESS: 'PASSWORD_LOGIN_SUCCESS',
  /**
   * An email and password that did not sign in. Metadata: `reason`
   * (`unknown_account` | `wrong_password` | `password_login_disabled` |
   * `paused`), `surface`, and for an address with no account `emailHash`
   * (SHA-256 of the normalised address; never the address itself).
   */
  PASSWORD_LOGIN_FAILED: 'PASSWORD_LOGIN_FAILED',
  /**
   * Password sign-in for an address was paused after too many sign-in
   * attempts. Metadata: `pauseMinutes`, `surface`, `emailHash` for an address
   * with no account.
   */
  SIGN_IN_PAUSED: 'SIGN_IN_PAUSED',
  /** A bearer token was refused — e.g. an MCP-issued token sent to the dashboard API. */
  TOKEN_REJECTED: 'TOKEN_REJECTED',
  /** A request to /api/scim/v2 carried no valid bearer. */
  SCIM_AUTH_FAILED: 'SCIM_AUTH_FAILED',

  // ── Provisioning plane: what the directory pushed ───────────────────────
  SCIM_USER_PROVISIONED: 'SCIM_USER_PROVISIONED',
  SCIM_USER_UPDATED: 'SCIM_USER_UPDATED',
  SCIM_USER_DEPROVISIONED: 'SCIM_USER_DEPROVISIONED',
  SCIM_USER_REACTIVATED: 'SCIM_USER_REACTIVATED',
  SCIM_GROUP_CREATED: 'SCIM_GROUP_CREATED',
  SCIM_GROUP_DELETED: 'SCIM_GROUP_DELETED',
  SCIM_GROUP_MEMBERSHIP_CHANGED: 'SCIM_GROUP_MEMBERSHIP_CHANGED',

  // ── Authorization plane: what they were allowed to do ───────────────────
  ROLE_CHANGED: 'ROLE_CHANGED',
  LAST_ADMIN_PROTECTION_TRIGGERED: 'LAST_ADMIN_PROTECTION_TRIGGERED',
  MEMBERSHIP_REMOVED_BY_SYNC: 'MEMBERSHIP_REMOVED_BY_SYNC',
  /** One summary row per batch re-sync (mapping edit, SCIM enable, group delete). */
  ROLE_SYNC_BATCH_COMPLETED: 'ROLE_SYNC_BATCH_COMPLETED',
  /** An admin or a directory push removed this member's access to one workspace. */
  USER_DEACTIVATED: 'USER_DEACTIVATED',
  USER_REACTIVATED: 'USER_REACTIVATED',
  /** An admin removed a multi-workspace user from ONE workspace (account kept). */
  MEMBERSHIP_REMOVED: 'MEMBERSHIP_REMOVED',
  /**
   * An operator deleted an account on request (users/delete-account.cli.ts).
   * Metadata: the operator's handle and how many workspaces went with it,
   * never who the account belonged to.
   */
  ACCOUNT_DELETED_BY_OPERATOR: 'ACCOUNT_DELETED_BY_OPERATOR',
  /** A sign-in rewrote the user's roles from the directory's claims. */
  ROLE_SYNC_APPLIED: 'ROLE_SYNC_APPLIED',
  /** Claims were incomplete, so roles were deliberately left untouched. */
  ROLE_SYNC_SKIPPED: 'ROLE_SYNC_SKIPPED',
  ROLE_SYNC_FAILED: 'ROLE_SYNC_FAILED',
  /** Every token issued before now was invalidated for this user. */
  SESSIONS_REVOKED: 'SESSIONS_REVOKED',
  /**
   * An admin forced every member of a workspace to sign in again. One summary
   * row per action (the per-member breakdown lives in its metadata), so a
   * 500-member workspace does not write 500 rows.
   */
  WORKSPACE_SESSIONS_REVOKED: 'WORKSPACE_SESSIONS_REVOKED',
  API_KEY_DEACTIVATED: 'API_KEY_DEACTIVATED',
  /**
   * Whether a member's requests may feed skill learning changed: an admin set
   * their mode, or the member opted out / back in. One row per member.
   */
  LEARNING_CHANGED: 'LEARNING_CHANGED',
  /** An admin started a learning project for a member on an MCP server. */
  LEARNING_PROJECT_CREATED: 'LEARNING_PROJECT_CREATED',
  /** The member of a learning project accepted it, declined it or stopped it. */
  LEARNING_PROJECT_CONSENT: 'LEARNING_PROJECT_CONSENT',
  /** A learning project was paused, resumed or ended. */
  LEARNING_PROJECT_STATUS: 'LEARNING_PROJECT_STATUS',
  /** A topic's confirmed lessons were published as a skill for everyone. */
  LEARNING_PUBLISHED: 'LEARNING_PUBLISHED',
  /** Lessons of a learning project were erased, by its member or with the project. */
  LEARNING_ERASED: 'LEARNING_ERASED',
  /** An admin changed what a member may do with workspace memory. One row per member. */
  MEMORY_ACCESS_CHANGED: 'MEMORY_ACCESS_CHANGED',
  /** The workspace's memory default access or organization write mode changed. */
  MEMORY_SETTINGS_CHANGED: 'MEMORY_SETTINGS_CHANGED',
  /** An admin erased a member's personal memory (without reading it). */
  MEMORY_ERASED: 'MEMORY_ERASED',
  /** The roles a knowledge folder (and its subtree) is limited to changed. */
  KNOWLEDGE_FOLDER_ACCESS_CHANGED: 'KNOWLEDGE_FOLDER_ACCESS_CHANGED',
  /** An admin switched the workspace's member visibility between open and restricted. */
  MEMBER_VISIBILITY_CHANGED: 'MEMBER_VISIBILITY_CHANGED',
  /** An admin switched usage reports, or the user names in them, on or off. */
  USAGE_ANALYTICS_SETTINGS_CHANGED: 'USAGE_ANALYTICS_SETTINGS_CHANGED',
  /** An admin added the built-in Usage Analytics connector. */
  USAGE_ANALYTICS_CONNECTOR_ADDED: 'USAGE_ANALYTICS_CONNECTOR_ADDED',
  /** An admin took over the Usage Analytics connector of someone who is no administrator any more. */
  USAGE_ANALYTICS_CONNECTOR_TAKEN_OVER: 'USAGE_ANALYTICS_CONNECTOR_TAKEN_OVER',
  /**
   * An admin created, renamed or deleted a group for usage reports, or put people into groups. Metadata: the action, the
   * group, and for people how many and whether earlier months changed too.
   */
  USAGE_GROUPS_CHANGED: 'USAGE_GROUPS_CHANGED',
  /** An admin downloaded a usage report. Metadata: period, view, rows, whether it has names, number of filters. */
  USAGE_REPORT_EXPORTED: 'USAGE_REPORT_EXPORTED',
  /** An admin opened the usage report page. At most one per hour and person. Metadata: period, view, whether it has names. */
  USAGE_REPORT_VIEWED: 'USAGE_REPORT_VIEWED',
  /** An admin changed a member's name or the admin-only description of a member. */
  MEMBER_PROFILE_CHANGED: 'MEMBER_PROFILE_CHANGED',

  // ── Consent plane: which AI client was authorized, by whom ──────────────
  CONSENT_GRANTED: 'CONSENT_GRANTED',
  CONSENT_DENIED: 'CONSENT_DENIED',
  DCR_CLIENT_REGISTERED: 'DCR_CLIENT_REGISTERED',
  /** An AI client installed a catalog connector through the shared /mcp setup tools. */
  CONNECTOR_INSTALLED_VIA_MCP: 'CONNECTOR_INSTALLED_VIA_MCP',
  /** Cloud: the support desk installed a connector from a credential the user posted in the support chat. */
  CONNECTOR_INSTALLED_VIA_SUPPORT_CHAT: 'CONNECTOR_INSTALLED_VIA_SUPPORT_CHAT',

  // ── Per-user connector sign-in (credentialScope USER) ───────────────────
  // Metadata: `connectorId`, `mode` ('oauth' | 'variables'), `via`
  // ('dashboard' | 'connect_page' | 'api'), and for variables their names.
  // Never a value or a token.
  /** A user stored their own sign-in to a connector for the first time. */
  USER_CONNECTOR_SIGN_IN_SET: 'USER_CONNECTOR_SIGN_IN_SET',
  /** A user replaced their own sign-in to a connector. */
  USER_CONNECTOR_SIGN_IN_UPDATED: 'USER_CONNECTOR_SIGN_IN_UPDATED',
  /** A user removed their own sign-in to a connector. */
  USER_CONNECTOR_SIGN_IN_REMOVED: 'USER_CONNECTOR_SIGN_IN_REMOVED',
  /** Every user's sign-in to a connector was removed (it went back to a shared one). Metadata `count`. */
  USER_CONNECTOR_SIGN_INS_CLEARED: 'USER_CONNECTOR_SIGN_INS_CLEARED',
  // ── Licence plane ───────────────────────────────────────────────────────
  /**
   * Cloud: the workspace's trial was extended by 7 days, from the email link
   * (metadata.via 'email_link') or by the server when a provider approved the
   * user's app after the trial had run out (metadata.via 'app_approved').
   */
  TRIAL_EXTENDED: 'TRIAL_EXTENDED',
  /** Cloud: an admin switched invoices by email on or off, or changed their address (recipient domain only). */
  INVOICE_EMAIL_CHANGED: 'INVOICE_EMAIL_CHANGED',
} as const;

export type SecurityEventName =
  (typeof SecurityEvents)[keyof typeof SecurityEvents];

export type SecurityActorType = 'USER' | 'SYSTEM' | 'ANONYMOUS';

export interface SecurityEventInput {
  event: SecurityEventName | string;
  actorType: SecurityActorType;
  /** Null when the event happens before an org can be resolved. */
  organizationId?: string | null;
  actorUserId?: string | null;
  targetUserId?: string | null;
  /** Redacted before write — see `redact`. */
  metadata?: Record<string, unknown> | null;
  ip?: string | null;
  userAgent?: string | null;
}

/**
 * Keys whose VALUE must never be persisted. Matched case-insensitively as a
 * substring, so `clientSecret`, `client_secret` and `CLIENT_SECRET` all hit.
 *
 * Note `authorization` is included: it catches a whole `Authorization` header
 * being passed in wholesale.
 */
const REDACTED_KEY_PATTERN =
  /secret|password|passwd|token|assertion|credential|code_verifier|code_challenge|authorization|cookie|private_key|api[-_]?key/i;

const REDACTED = '[REDACTED]';
/**
 * Distinct from REDACTED on purpose. Reusing it for the depth cut-off made
 * every over-nested value read as "a secret was removed here", which sends an
 * investigation looking for a credential that was never there — a role id list
 * one level too deep looked identical to a stripped password.
 */
const TRUNCATED_DEPTH = '[TRUNCATED:depth]';
const MAX_DEPTH = 4;
const MAX_STRING = 512;

/**
 * Append-only audit trail for authentication and authorization events.
 *
 * Deliberately a sibling of `AuditService` rather than an extension of it:
 * `AuditService` writes `tool_invocations`, whose `tool_id` is NOT NULL with an
 * FK to `mcp_tools`, so it structurally cannot host an auth event.
 *
 * Writes are best-effort and NEVER throw: failing to record an event must not
 * be able to break a login or deny a legitimate request.
 *
 * How long events are kept: SecurityEventRetentionService.
 */
@Injectable()
export class SecurityEventService {
  private readonly logger = new Logger(SecurityEventService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** `false`: the event could not be stored. */
  async log(input: SecurityEventInput): Promise<boolean> {
    const data = {
      event: input.event,
      actorType: input.actorType,
      organizationId: input.organizationId ?? null,
      actorUserId: input.actorUserId ?? null,
      targetUserId: input.targetUserId ?? null,
      metadata: (this.redact(input.metadata) ?? undefined) as any,
      ip: input.ip ?? null,
      userAgent: input.userAgent?.slice(0, MAX_STRING) ?? null,
    };
    try {
      try {
        await this.prisma.securityEvent.create({ data });
      } catch (error: any) {
        // P2003: a referenced user or organization no longer exists, e.g. a
        // token rejected because its user was deleted. That is exactly the
        // event worth keeping, so store it without the broken links and keep
        // the ids in the metadata instead of losing the row.
        if (error?.code !== 'P2003') throw error;
        // What still exists keeps its link. An event that lost its workspace,
        // or that had none and lost every account, is marked for the retention
        // job, as the database trigger does for links that are cut later.
        const organizationId = await this.existingOrganizationId(data.organizationId);
        const actorUserId = await this.existingUserId(data.actorUserId);
        const targetUserId = await this.existingUserId(data.targetUserId);
        const detached =
          organizationId === null && (data.organizationId !== null || (actorUserId === null && targetUserId === null));
        const unresolved = {
          organizationId: data.organizationId,
          actorUserId: data.actorUserId,
          targetUserId: data.targetUserId,
        };
        await this.prisma.securityEvent.create({
          data: {
            ...data,
            organizationId,
            actorUserId,
            targetUserId,
            detachedAt: detached ? new Date() : null,
            metadata: { ...((data.metadata as Record<string, unknown>) ?? {}), unresolved },
          },
        });
      }
      return true;
    } catch (error: any) {
      // Never propagate: an audit failure must not deny a legitimate request,
      // and must not hand an attacker a way to break the flow by breaking the
      // write. Surfaced in the logs so it is still noticed.
      this.logger.error(
        `Failed to persist security event '${input.event}': ${error?.message}`,
      );
      return false;
    }
  }

  private async existingOrganizationId(id: string | null): Promise<string | null> {
    if (!id) return null;
    const found = await this.prisma.organization.findUnique({ where: { id }, select: { id: true } });
    return found?.id ?? null;
  }

  private async existingUserId(id: string | null): Promise<string | null> {
    if (!id) return null;
    const found = await this.prisma.user.findUnique({ where: { id }, select: { id: true } });
    return found?.id ?? null;
  }

  /**
   * Recursively replaces sensitive values. Depth- and length-bounded so a
   * hostile or accidental payload (a 7 KB groups claim, a nested id_token)
   * cannot bloat the row.
   */
  private redact(value: unknown, depth = 0): unknown {
    if (value === null || value === undefined) return null;

    if (depth >= MAX_DEPTH) return TRUNCATED_DEPTH;

    if (typeof value === 'string') {
      return value.length > MAX_STRING
        ? `${value.slice(0, MAX_STRING)}…[truncated]`
        : value;
    }

    if (typeof value !== 'object') return value;

    if (Array.isArray(value)) {
      return value.slice(0, 50).map((v) => this.redact(v, depth + 1));
    }

    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = REDACTED_KEY_PATTERN.test(key)
        ? REDACTED
        : this.redact(val, depth + 1);
    }
    return out;
  }
}
