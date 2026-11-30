import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../common/prisma.service';
import { SecurityEventService, SecurityEvents } from '../audit/security-event.service';
import { decrypt, encrypt } from '../common/crypto/encryption.util';
import { getRequiredSecret } from '../common/secrets.util';
import { connectorConnectUrl } from '../common/url.util';
import { userCredentialKey } from '../common/credential-key.util';
import { EditionService } from '../ee/licensing/edition.service';
import { OAuth2TokenService } from './engines/oauth2-token.service';
import {
  USER_VARS_FIELD,
  mergeUserCredential,
  missingUserVariables,
  pickUserTokens,
  pickUserVariables,
} from './user-credential.util';

/** The feature name in the 403 the dashboard shows without an Enterprise licence. */
export const USER_CREDENTIALS_FEATURE = 'Per-user sign-in for connectors';

/**
 * A call on a per-user connector that cannot carry the caller's own
 * credential. Its message is for the model and the user: what happened, that
 * nothing was sent, and what to do.
 */
export class UserCredentialError extends Error {
  constructor(
    message: string,
    readonly code: 'no_user' | 'not_licensed' | 'not_connected',
  ) {
    super(message);
  }
}

/** Who changed a user's sign-in and from where, for the security log. */
export interface UserCredentialAuditContext {
  via: 'dashboard' | 'connect_page' | 'api';
  /** Who did it, when not the user themselves. */
  actorUserId?: string;
  ip?: string | null;
  userAgent?: string | null;
}

/** One user's sign-in to a connector, as an administrator sees it: who and since when, never what. */
export interface ConnectedUser {
  userId: string;
  email: string;
  name: string | null;
  connectedAt: string;
  updatedAt: string;
  /** False when per-user variables were added after this user entered theirs. */
  complete: boolean;
  authStatus: string | null;
}

/** What the dashboard shows a user about their own sign-in to a connector. */
export interface UserCredentialStatus {
  connected: boolean;
  authorizedAt?: string;
  authStatus?: string | null;
  authStatusMessage?: string | null;
  /** Per-user variables the user has no value for yet (names only). */
  missingVariables?: string[];
}

/**
 * Each user's own sign-in to connectors whose `credentialScope` is USER
 * (see user-credential.util). Enterprise only: without an Enterprise licence
 * no call carries a user's credential, and none falls back to the connector's
 * own either, so a lapsed licence stops the calls instead of widening them.
 */
@Injectable()
export class UserCredentialsService {
  private readonly logger = new Logger(UserCredentialsService.name);
  private readonly encryptionKey: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly edition: EditionService,
    private readonly oauth2Tokens: OAuth2TokenService,
    configService: ConfigService,
    @Optional() private readonly securityEvents?: SecurityEventService,
  ) {
    this.encryptionKey = getRequiredSecret('ENCRYPTION_KEY', configService.get<string>('ENCRYPTION_KEY'));
  }

  /**
   * The auth config and engine key a call by `userId` carries: the
   * connector's client with that user's tokens. Throws UserCredentialError
   * when there is no caller, no licence or no sign-in, before anything is sent.
   */
  async resolveForCall(input: {
    connectorId: string;
    connectorName: string;
    organizationId: string;
    userId?: string;
    connectorAuthConfig?: Record<string, unknown>;
  }): Promise<{ authConfig: Record<string, unknown>; credentialKey: string }> {
    const page = connectorConnectUrl(input.connectorId);
    const name = `"${input.connectorName.slice(0, 80)}"`;
    const userId = await this.callerOf(input, name);
    const tokens = await this.getTokens(input.connectorId, input.organizationId, userId);
    if (!tokens) {
      throw new UserCredentialError(
        `You have not connected your own account to the connector ${name} yet. No request was sent to ` +
          `the API. ${page ? `Open ${page}` : 'Open the connector in AnythingMCP'} and click ` +
          '"Connect my account"; the provider then answers with what your own account may see.',
        'not_connected',
      );
    }
    return {
      authConfig: mergeUserCredential(input.connectorAuthConfig, tokens),
      credentialKey: userCredentialKey(input.connectorId, userId),
    };
  }

  /**
   * The caller's own values of a connector's per-user variables
   * (`config.userVariables`), and the engine key their call carries. Throws
   * UserCredentialError, before anything is sent, when there is no caller, no
   * licence, or a variable the user has not entered: the connector's own
   * value of it is never used instead.
   */
  async variablesForCall(input: {
    connectorId: string;
    connectorName: string;
    organizationId: string;
    userId?: string;
    userVariables: readonly string[];
    /**
     * The connector's own values (sharedFallbackValues): set only when an
     * administrator explicitly allowed them for callers without their own.
     * They are then used under the connector's own engine key, as a shared
     * connector's would be.
     */
    sharedFallback?: Record<string, string>;
  }): Promise<{ userVars: Record<string, string>; credentialKey: string; shared?: true }> {
    const page = connectorConnectUrl(input.connectorId);
    const name = `"${input.connectorName.slice(0, 80)}"`;
    const fallbackVars = pickUserVariables({ [USER_VARS_FIELD]: input.sharedFallback }, input.userVariables);
    const fallback =
      input.sharedFallback && missingUserVariables(input.userVariables, fallbackVars).length === 0
        ? { userVars: fallbackVars, credentialKey: input.connectorId, shared: true as const }
        : undefined;
    if (!input.userId && fallback) {
      await this.assertLicensed(input.organizationId, name);
      return fallback;
    }
    const userId = await this.callerOf(input, name);
    const stored = await this.getTokens(input.connectorId, input.organizationId, userId);
    const userVars = pickUserVariables(stored, input.userVariables);
    if (missingUserVariables(input.userVariables, userVars).length > 0) {
      if (fallback) return fallback;
      throw new UserCredentialError(
        `You have not connected your own account to the connector ${name} yet. No request was sent to ` +
          `the API. ${page ? `Open ${page}` : 'Open the connector in AnythingMCP'} and enter your own ` +
          'access data; the connector then answers with what your own account may see.',
        'not_connected',
      );
    }
    return { userVars, credentialKey: userCredentialKey(input.connectorId, userId) };
  }

  /** A per-user call needs a signed-in caller and the Enterprise licence. Returns the caller's id. */
  private async callerOf(input: { organizationId: string; userId?: string }, name: string): Promise<string> {
    if (!input.userId) {
      throw new UserCredentialError(
        `The connector ${name} signs every user in with their own account, and this call does not ` +
          'come from a signed-in user (an API key or a job without one). No request was sent to the API. ' +
          'Call it from a client signed in as a user of this workspace.',
        'no_user',
      );
    }
    await this.assertLicensed(input.organizationId, name);
    return input.userId;
  }

  private async assertLicensed(organizationId: string, name: string): Promise<void> {
    if (!(await this.edition.hasEnterprise(organizationId))) {
      throw new UserCredentialError(
        `The connector ${name} signs every user in with their own account, which is available with ` +
          'AnythingMCP Enterprise. No request was sent to the API. A workspace administrator can renew ' +
          'the Enterprise licence, or switch the connector back to a shared sign-in.',
        'not_licensed',
      );
    }
  }

  /** The user's decrypted tokens for a connector, or null when not signed in. */
  async getTokens(
    connectorId: string,
    organizationId: string,
    userId: string,
  ): Promise<Record<string, unknown> | null> {
    const row = await this.prisma.userConnectorCredential.findFirst({
      where: { connectorId, userId, organizationId },
      select: { authConfig: true },
    });
    if (!row) return null;
    try {
      return JSON.parse(decrypt(row.authConfig, this.encryptionKey));
    } catch (err: any) {
      this.logger.warn(`Unreadable user credential for connector ${connectorId}: ${err?.message ?? err}`);
      return null;
    }
  }

  /**
   * Store what a user's authorization returned. A new sign-in replaces the
   * old one and clears its status, and the engines forget the token they
   * had cached for that user.
   */
  async store(
    connector: { id: string; organizationId: string },
    userId: string,
    tokens: Record<string, unknown>,
    audit?: UserCredentialAuditContext,
  ): Promise<void> {
    const authConfig = encrypt(JSON.stringify(pickUserTokens(tokens)), this.encryptionKey);
    const clearedStatus = {
      authStatus: null,
      authStatusCode: null,
      authStatusMessage: null,
      authStatusAt: null,
      authStatusRef: null,
      authNotifiedAt: null,
    };
    const existed = await this.exists(connector.id, connector.organizationId, userId);
    await this.prisma.userConnectorCredential.upsert({
      where: { connectorId_userId: { connectorId: connector.id, userId } },
      create: {
        connectorId: connector.id,
        userId,
        organizationId: connector.organizationId,
        authConfig,
      },
      update: { authConfig, ...clearedStatus },
    });
    this.oauth2Tokens.forget(userCredentialKey(connector.id, userId));
    await this.audit(
      existed ? SecurityEvents.USER_CONNECTOR_SIGN_IN_UPDATED : SecurityEvents.USER_CONNECTOR_SIGN_IN_SET,
      connector,
      userId,
      { mode: 'oauth' },
      audit,
    );
  }

  private async exists(connectorId: string, organizationId: string, userId: string): Promise<boolean> {
    const row = await this.prisma.userConnectorCredential.findFirst({
      where: { connectorId, userId, organizationId },
      select: { id: true },
    });
    return !!row;
  }

  /**
   * One security-log row for a change of a user's own sign-in. Never a value
   * or a token: the connector, the kind of sign-in, where it happened and,
   * for variables, their names. Best-effort, like every security event.
   */
  private async audit(
    event: string,
    connector: { id: string; organizationId: string },
    userId: string,
    metadata: Record<string, unknown>,
    context: UserCredentialAuditContext | undefined,
  ): Promise<void> {
    if (!this.securityEvents) return;
    await this.securityEvents.log({
      event,
      actorType: 'USER',
      organizationId: connector.organizationId,
      actorUserId: context?.actorUserId ?? userId,
      targetUserId: userId,
      metadata: { connectorId: connector.id, via: context?.via ?? 'api', ...metadata },
      ip: context?.ip ?? null,
      userAgent: context?.userAgent ?? null,
    });
  }

  /**
   * Store a user's own values of the connector's per-user variables. They
   * replace what the user had entered before, and the engines forget anything
   * cached for that user. The caller has checked the names and the values
   * (cleanUserVariables) and that they work (the test connection).
   */
  async storeVariables(
    connector: { id: string; organizationId: string },
    userId: string,
    values: Record<string, string>,
    audit?: UserCredentialAuditContext,
  ): Promise<void> {
    const authConfig = encrypt(
      JSON.stringify({ [USER_VARS_FIELD]: values, authorizedAt: new Date().toISOString() }),
      this.encryptionKey,
    );
    const existed = await this.exists(connector.id, connector.organizationId, userId);
    await this.prisma.userConnectorCredential.upsert({
      where: { connectorId_userId: { connectorId: connector.id, userId } },
      create: {
        connectorId: connector.id,
        userId,
        organizationId: connector.organizationId,
        authConfig,
      },
      update: {
        authConfig,
        authStatus: null,
        authStatusCode: null,
        authStatusMessage: null,
        authStatusAt: null,
        authStatusRef: null,
        authNotifiedAt: null,
      },
    });
    this.oauth2Tokens.forget(userCredentialKey(connector.id, userId));
    await this.audit(
      existed ? SecurityEvents.USER_CONNECTOR_SIGN_IN_UPDATED : SecurityEvents.USER_CONNECTOR_SIGN_IN_SET,
      connector,
      userId,
      { mode: 'variables', variables: Object.keys(values) },
      audit,
    );
  }

  /**
   * The user's own sign-in, as the dashboard shows it. No token or value ever
   * leaves. With `userVariables` (a connector whose users enter variables) the
   * user counts as connected once every one of them has a value.
   */
  async status(
    connectorId: string,
    organizationId: string,
    userId: string,
    userVariables: readonly string[] = [],
  ): Promise<UserCredentialStatus> {
    const row = await this.prisma.userConnectorCredential.findFirst({
      where: { connectorId, userId, organizationId },
      select: { authConfig: true, authStatus: true, authStatusMessage: true },
    });
    if (!row) {
      return userVariables.length > 0
        ? { connected: false, missingVariables: [...userVariables] }
        : { connected: false };
    }
    let authorizedAt: string | undefined;
    let stored: Record<string, unknown> | null = null;
    try {
      stored = JSON.parse(decrypt(row.authConfig, this.encryptionKey));
      if (typeof stored?.authorizedAt === 'string') authorizedAt = stored.authorizedAt;
    } catch {
      // Shown as connected without a date (a sign-in), or as not connected (variables).
    }
    if (userVariables.length > 0) {
      const missing = missingUserVariables(userVariables, pickUserVariables(stored, userVariables));
      if (missing.length > 0) return { connected: false, missingVariables: missing };
    }
    return {
      connected: true,
      ...(authorizedAt ? { authorizedAt } : {}),
      authStatus: row.authStatus,
      authStatusMessage: row.authStatusMessage,
    };
  }

  /** Sign one user out of a connector. True when there was a sign-in to remove. */
  async remove(
    connectorId: string,
    organizationId: string,
    userId: string,
    audit?: UserCredentialAuditContext,
  ): Promise<boolean> {
    const res = await this.prisma.userConnectorCredential.deleteMany({
      where: { connectorId, userId, organizationId },
    });
    this.oauth2Tokens.forget(userCredentialKey(connectorId, userId));
    if (res.count > 0) {
      await this.audit(
        SecurityEvents.USER_CONNECTOR_SIGN_IN_REMOVED,
        { id: connectorId, organizationId },
        userId,
        {},
        audit,
      );
    }
    return res.count > 0;
  }

  /**
   * Sign every user out of a connector: when it goes back to a shared
   * credential, the users' tokens have no use left and are not kept.
   */
  async removeAll(connectorId: string, organizationId: string, actorUserId?: string): Promise<number> {
    const rows = await this.prisma.userConnectorCredential.findMany({
      where: { connectorId, organizationId },
      select: { userId: true },
    });
    await this.prisma.userConnectorCredential.deleteMany({ where: { connectorId, organizationId } });
    for (const { userId } of rows) this.oauth2Tokens.forget(userCredentialKey(connectorId, userId));
    if (rows.length > 0 && this.securityEvents) {
      await this.securityEvents.log({
        event: SecurityEvents.USER_CONNECTOR_SIGN_INS_CLEARED,
        actorType: actorUserId ? 'USER' : 'SYSTEM',
        organizationId,
        actorUserId: actorUserId ?? null,
        metadata: { connectorId, count: rows.length },
      });
    }
    return rows.length;
  }

  /**
   * Who has connected their own account to a connector, for its owner or an
   * administrator: names, e-mail addresses and dates, never a token or value.
   * Members of the connector's workspace only.
   */
  async listConnected(
    connectorId: string,
    organizationId: string,
    userVariables: readonly string[] = [],
  ): Promise<ConnectedUser[]> {
    const rows = await this.prisma.userConnectorCredential.findMany({
      where: { connectorId, organizationId },
      select: {
        userId: true,
        authConfig: true,
        authStatus: true,
        createdAt: true,
        updatedAt: true,
        user: { select: { email: true, name: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: 1000,
    });
    return rows.map((row) => {
      let complete = true;
      if (userVariables.length > 0) {
        let stored: Record<string, unknown> | null = null;
        try {
          stored = JSON.parse(decrypt(row.authConfig, this.encryptionKey));
        } catch {
          stored = null;
        }
        complete = missingUserVariables(userVariables, pickUserVariables(stored, userVariables)).length === 0;
      }
      return {
        userId: row.userId,
        email: row.user?.email ?? '',
        name: row.user?.name ?? null,
        connectedAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        complete,
        authStatus: row.authStatus,
      };
    });
  }
}
