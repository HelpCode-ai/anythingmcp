import { Injectable, Logger, Optional } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import axios from 'axios';
import { SiteSettingsService } from './site-settings.service';
import { OrgSettingsService } from './org-settings.service';
import { PrismaService } from '../common/prisma.service';
import { findUserByEmail } from '../common/email.util';
import { DeploymentService } from '../common/deployment.service';
import { TrustStatsService } from '../public-stats/trust-stats.service';
import { EMPTY_TRUST_STATS, TrustStats, formatTrustStats } from '../public-stats/trust-stats.format';
import type { EmailBrandContext } from './email-layout';
import {
  CardTrialOfferEmailInput,
  MarketingContext,
  RenderedEmail,
  WinbackOffer,
  activationReminderEmail,
  cardTrialOfferEmail,
  appApprovedEmail,
  appApprovedReminderEmail,
  cloudPageUrl,
  connectorAuthEmail,
  connectorCredentialsRefusedEmail,
  connectorAddedFromSupportEmail,
  planCapsAppliedEmail,
  existingAccountEmail,
  invitationEmail,
  licenseKeyEmail,
  onboardingReminderEmail,
  passwordResetEmail,
  signInPausedEmail,
  TrialBlockedCallsEmailInput,
  TrialEndedBusinessEmailInput,
  trialBlockedCallsEmail,
  trialEndedBusinessEmail,
  trialLifecycleEmail,
  trialWinbackEmail,
  verificationEmail,
} from './email-templates';
import { buildUnsubscribeUrl, unsubscribeSecret } from './unsubscribe-token';
import { createEmailLinkToken } from '../common/email-link-token';
import { marketingOrigin } from '../license/license-checkout';
import { isSocialProviderId } from '../auth/social/social-providers';
import { maskEmail } from '../auth/mcp-email-verification';
import {
  describeSmtpError,
  openSmtpPass,
  pinSmtpHost,
  smtpErrorKind,
} from './workspace-smtp';

/** The longest an email waits for the trust numbers before going out without fresh ones. */
const STATS_WAIT_MS = 3000;

// Production always talks to anythingmcp.com. The licence site decides
// which plan an installation runs; a URL taken from the environment would let
// any self-hosted operator point verification at a server of their own and
// unlock paid features. LICENSE_API_URL applies outside production only (local
// end-to-end runs against a local licence site).
const LICENSE_API_URL =
  process.env.NODE_ENV === 'production'
    ? 'https://anythingmcp.com'
    : process.env.LICENSE_API_URL?.replace(/\/+$/, '') || 'http://localhost:3100';

/**
 * The sender of the system SMTP. setup.sh and railway.json ask for the sender
 * address (SMTP_FROM) and its display name (SMTP_FROM_NAME) separately, but
 * only SMTP_FROM was ever read, so self-hosted mail went out under a bare
 * address. A SMTP_FROM that already carries a name (`Name <a@b>`) wins.
 */
export function systemSmtpFrom(env: NodeJS.ProcessEnv): string {
  const name = env.SMTP_FROM_NAME?.trim();
  const address = env.SMTP_FROM?.trim() || env.SMTP_USER?.trim();
  if (!address) return name || 'AnythingMCP';
  if (env.SMTP_FROM?.trim() && address.includes('<')) return address;
  const display = name || (env.SMTP_FROM?.trim() ? '' : 'AnythingMCP');
  if (!display) return address;
  // RFC 5322: a display name with specials must be quoted.
  const quoted = /[",:;<>@()[\]\\.]/.test(display) ? `"${display.replace(/["\\]/g, '\\$&')}"` : display;
  return `${quoted} <${address}>`;
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly apiBase = LICENSE_API_URL;

  constructor(
    private readonly siteSettings: SiteSettingsService,
    private readonly orgSettings: OrgSettingsService,
    private readonly prisma: PrismaService,
    private readonly deployment: DeploymentService,
    @Optional() private readonly trustStats?: TrustStatsService,
  ) {}

  /** Trust numbers and deployment claims for the shared layout. Never throws. */
  private async brand(): Promise<EmailBrandContext> {
    let stats: TrustStats = EMPTY_TRUST_STATS;
    if (this.trustStats) {
      stats = await Promise.race([
        this.trustStats.get().catch(() => this.trustStats!.peek()),
        new Promise<TrustStats>((resolve) =>
          setTimeout(() => resolve(this.trustStats!.peek()), STATS_WAIT_MS).unref?.(),
        ),
      ]);
    }
    return { stats: formatTrustStats(stats), cloud: this.deployment.isCloud() };
  }

  private cloudUrl(): string {
    return (process.env.CLOUD_PUBLIC_URL || 'https://cloud.anythingmcp.com').replace(/\/+$/, '');
  }

  private marketingUrl(): string {
    return marketingOrigin();
  }

  /**
   * The provider the recipient signs in with (Google, Microsoft, GitHub), so
   * the email's dashboard links sign them in with it (cloudPageUrl). Cloud
   * only, where social sign-in exists. The most recently used one wins; null
   * for password accounts, unknown addresses and any lookup error.
   */
  private async signInProvider(to: string): Promise<string | null> {
    if (!this.deployment.isCloud()) return null;
    const user = await findUserByEmail<{ email: string; socialIdentities?: Array<{ provider: string }> }>(
      this.prisma,
      to,
      {
        socialIdentities: {
          select: { provider: true },
          orderBy: [{ lastLoginAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
          take: 1,
        },
      },
    ).catch(() => null);
    const provider = user?.socialIdentities?.[0]?.provider;
    return isSocialProviderId(provider) ? provider : null;
  }

  /**
   * Context for a marketing email: the layout's, plus a signed one-click
   * unsubscribe link for this recipient (RFC 8058) and the headers that
   * advertise it. Without a signing secret or a matching account, the footer
   * falls back to the account settings and no one-click header is sent.
   */
  private async marketing(
    to: string,
    /** Where this instance's pages live, when it is not the Cloud (a self-hosted dashboard). */
    siteUrl?: string,
  ): Promise<{ ctx: MarketingContext; headers: Record<string, string> }> {
    const base = await this.brand();
    const cloudUrl = siteUrl || this.cloudUrl();
    const secret = unsubscribeSecret();
    const user = secret
      ? await findUserByEmail<{ id: string; email: string }>(this.prisma, to, { id: true }).catch(() => null)
      : null;
    if (secret && user) {
      const url = buildUnsubscribeUrl(cloudUrl, user.id, secret);
      return {
        ctx: { ...base, unsubscribeUrl: url },
        headers: {
          'List-Unsubscribe': `<${url}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      };
    }
    const settingsUrl = `${cloudUrl}/settings#email-preferences`;
    return { ctx: { ...base, unsubscribeUrl: settingsUrl }, headers: { 'List-Unsubscribe': `<${settingsUrl}>` } };
  }

  /** nodemailer fields for a rendered email. */
  private mail(email: RenderedEmail, headers?: Record<string, string>) {
    return {
      subject: email.subject,
      html: email.html,
      text: email.text,
      ...(headers ? { headers } : {}),
    };
  }

  /**
   * Build a transport with aggressive timeouts. Cloud droplets black-hole the
   * standard SMTP ports (25/465/587), and nodemailer's default connection
   * timeout is 2 minutes — a misconfigured workspace SMTP made requests hang
   * for many minutes (one real test clocked 16 min). 10s is plenty for any
   * reachable server.
   */
  private buildTransport(smtp: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
    replyTo?: string;
  }, workspace?: { servername?: string }) {
    return nodemailer.createTransport(
      {
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        auth: { user: smtp.user, pass: smtp.pass },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
        // A workspace's own server: the host was pinned to the checked
        // address (servername keeps TLS on the real name), and the mail
        // may not pull in local files or URLs.
        ...(workspace
          ? {
              disableFileAccess: true,
              disableUrlAccess: true,
              ...(workspace.servername ? { tls: { servername: workspace.servername } } : {}),
            }
          : {}),
      } as any,
      // Message defaults: our emails say "just reply", and a noreply sender
      // would swallow the answer. Only the operator's system SMTP sets one.
      smtp.replyTo ? { replyTo: smtp.replyTo } : undefined,
    );
  }

  private normalizeSmtp(raw: any) {
    if (!raw || !raw.host) return null;
    return {
      host: String(raw.host),
      port: Number(raw.port) || 587,
      secure: !!raw.secure,
      user: raw.user ?? '',
      pass: raw.pass ?? '',
      from: raw.from,
      replyTo: typeof raw.replyTo === 'string' && raw.replyTo ? raw.replyTo : undefined,
    };
  }

  /**
   * System (operator) SMTP from ENV — the transactional fallback (e.g. Resend)
   * used when an org hasn't configured its own SMTP. Read ONLY here and never
   * returned by any API, so our credentials are never exposed to workspace
   * admins. Configure on the server via SMTP_HOST/PORT/USER/PASS/FROM/SECURE
   * and, optionally, SMTP_REPLY_TO (where replies to a noreply sender go).
   */
  private systemSmtp() {
    const host = process.env.SMTP_HOST;
    if (!host) return null;
    const port = Number(process.env.SMTP_PORT) || 587;
    return this.normalizeSmtp({
      host,
      port,
      secure: process.env.SMTP_SECURE === 'true' || port === 465,
      user: process.env.SMTP_USER || '',
      pass: process.env.SMTP_PASS || '',
      from: systemSmtpFrom(process.env),
      replyTo: process.env.SMTP_REPLY_TO,
    });
  }

  /**
   * The retention sender, from ENV (RETENTION_SMTP_HOST/PORT/USER/PASS/FROM
   * and RETENTION_SMTP_REPLY_TO): the trial lifecycle, win-back and
   * blocked-call emails go out from it, so they can come from a person on the
   * product's own domain while every other email keeps the system sender. Port
   * 465 or 2465 means implicit TLS; any other port upgrades with STARTTLS
   * (2587 too, for hosts that block the standard SMTP ports). Read only here,
   * never returned by any API. Null when not configured.
   */
  private retentionSmtp() {
    const host = process.env.RETENTION_SMTP_HOST?.trim();
    if (!host) return null;
    const port = Number(process.env.RETENTION_SMTP_PORT) || 587;
    return this.normalizeSmtp({
      host,
      port,
      secure: port === 465 || port === 2465,
      user: process.env.RETENTION_SMTP_USER || '',
      pass: process.env.RETENTION_SMTP_PASS || '',
      from: process.env.RETENTION_SMTP_FROM?.trim() || undefined,
      replyTo: process.env.RETENTION_SMTP_REPLY_TO?.trim() || undefined,
    });
  }

  /**
   * The transport for retention emails: the retention sender when it is
   * configured, else the instance/system one (createTransporter), with
   * RETENTION_SMTP_REPLY_TO as the Reply-To when set. Null when neither exists.
   */
  private async createRetentionTransporter(): Promise<{
    transporter: nodemailer.Transporter;
    from: string;
    replyTo?: string;
  } | null> {
    const own = this.retentionSmtp();
    if (own) {
      return {
        transporter: this.buildTransport(own),
        from: own.from || systemSmtpFrom(process.env),
        replyTo: own.replyTo,
      };
    }
    const main = await this.createTransporter();
    if (!main) return null;
    const replyTo = process.env.RETENTION_SMTP_REPLY_TO?.trim();
    return replyTo ? { ...main, replyTo } : main;
  }

  /**
   * The org's own SMTP config, or null. Never falls back — callers decide
   * what to do when the workspace hasn't configured (or has broken) SMTP.
   */
  private async orgSmtp(organizationId?: string) {
    if (!organizationId) return null;
    const smtp = this.normalizeSmtp(
      await this.orgSettings.getJson<any>(organizationId, 'smtp_config'),
    );
    if (!smtp) return null;
    try {
      return { ...smtp, pass: openSmtpPass(smtp.pass, organizationId) };
    } catch (err) {
      this.logger.error(
        `Workspace SMTP password of org ${organizationId} could not be decrypted: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Transport for a workspace's own SMTP. On Cloud the host goes through the
   * outbound guard and the connection is pinned to the checked address
   * (throws SsrfBlockedError for a private, loopback or link-local host);
   * self-hosted, the host is used as entered.
   */
  private async workspaceTransport(smtp: NonNullable<ReturnType<EmailService['normalizeSmtp']>>) {
    const target = await pinSmtpHost(smtp.host, this.deployment.isCloud());
    return this.buildTransport(
      { ...smtp, host: target.host },
      { servername: target.servername },
    );
  }

  /**
   * Operator/instance-level SMTP: the legacy site-settings config (self-hosted
   * installs configured pre-multi-org), then the env-based system fallback
   * (e.g. Resend/Mailgun on cloud). Read only server-side and never returned
   * by any API, so operator credentials are never exposed to workspace admins.
   */
  private async instanceSmtp() {
    const site = this.normalizeSmtp(await this.siteSettings.getSmtpConfig());
    return site || this.systemSmtp();
  }

  /**
   * Resolve the SMTP to send with: the ORG's own SMTP first, then the
   * instance/system fallback. Returns null if neither is set (callers then
   * use the external-API fallback or skip).
   */
  private async resolveSmtp(organizationId?: string) {
    return (await this.orgSmtp(organizationId)) || this.instanceSmtp();
  }

  // ── Password Reset (SMTP with external API fallback) ─────────────────────

  async sendPasswordResetEmail(
    to: string,
    resetUrl: string,
  ): Promise<boolean> {
    const smtp = await this.instanceSmtp();

    if (smtp) {
      try {
        const transporter = this.buildTransport(smtp);

        await transporter.sendMail({
          from: smtp.from || `AnythingMCP <${smtp.user}>`,
          to,
          ...this.mail(passwordResetEmail({ resetUrl }, await this.brand())),
        });

        this.logger.log(`Password reset email sent to ${maskEmail(to)}`);
        return true;
      } catch (err) {
        this.logger.error(`Failed to send password reset via SMTP to ${maskEmail(to)}: ${err}`);
        return false;
      }
    }

    // Fallback: send via external API (requires active license)
    let licenseKey = await this.siteSettings.get('license_key');
    if (!licenseKey) {
      const activeLicense = await this.prisma.license.findFirst({
        where: { status: 'active' },
        orderBy: { createdAt: 'desc' },
        select: { licenseKey: true },
      });
      if (activeLicense) licenseKey = activeLicense.licenseKey;
    }
    if (!licenseKey) {
      this.logger.warn(
        `SMTP not configured and no license key available — cannot send password reset to ${maskEmail(to)}`,
      );
      return false;
    }
    this.logger.log(
      `SMTP not configured, using external API fallback for password reset to ${maskEmail(to)}`,
    );
    return this.sendViaExternalApi('/api/email/password-reset', {
      email: to,
      resetUrl,
      licenseKey,
    });
  }

  // ── Invitation Email (SMTP with external API fallback) ────────────────────

  private async createTransporter(organizationId?: string) {
    const org = await this.orgSmtp(organizationId);
    if (org) {
      try {
        return {
          transporter: await this.workspaceTransport(org),
          from: org.from || `AnythingMCP <${org.user}>`,
        };
      } catch (err) {
        this.logger.warn(
          `Workspace SMTP of org ${organizationId} not used (${describeSmtpError(err)}), falling back to the platform sender`,
        );
      }
    }
    const smtp = await this.instanceSmtp();
    if (!smtp) return null;
    return {
      transporter: this.buildTransport(smtp),
      from: smtp.from || `AnythingMCP <${smtp.user}>`,
    };
  }

  /**
   * Transports to try in order for org-scoped mail: the workspace's own SMTP
   * first, then the instance/system fallback. A broken workspace SMTP must
   * never black-hole an invitation — the mail still goes out via the
   * platform sender and the admin gets told their SMTP failed.
   */
  private async transportCandidates(organizationId?: string) {
    const candidates: Array<{
      transporter: nodemailer.Transporter;
      from: string;
      source: 'workspace' | 'system';
    }> = [];
    const org = await this.orgSmtp(organizationId);
    if (org) {
      try {
        candidates.push({
          transporter: await this.workspaceTransport(org),
          from: org.from || `AnythingMCP <${org.user}>`,
          source: 'workspace',
        });
      } catch (err) {
        this.logger.warn(
          `Workspace SMTP of org ${organizationId} not used (${describeSmtpError(err)}), falling back to the platform sender`,
        );
      }
    }
    const instance = await this.instanceSmtp();
    if (instance) {
      candidates.push({
        transporter: this.buildTransport(instance),
        from: instance.from || `AnythingMCP <${instance.user}>`,
        source: 'system',
      });
    }
    return candidates;
  }

  async sendInvitationEmail(
    to: string,
    inviteUrl: string,
    invitedByName: string,
    roleName: string,
    organizationId?: string,
  ): Promise<{ sent: boolean; error?: string }> {
    const candidates = await this.transportCandidates(organizationId);
    let workspaceError: string | undefined;
    const email = candidates.length
      ? invitationEmail({ inviteUrl, invitedByName, roleName }, await this.brand())
      : null;

    for (const transport of candidates) {
      try {
        await transport.transporter.sendMail({
          from: transport.from,
          to,
          ...this.mail(email!),
        });

        this.logger.log(`Invitation email sent to ${maskEmail(to)} (via ${transport.source} SMTP)`);
        return {
          sent: true,
          ...(workspaceError
            ? {
                error: `Your workspace SMTP failed (${workspaceError}) — the invitation was delivered by the platform mail service instead.`,
              }
            : {}),
        };
      } catch (err: any) {
        this.logger.error(
          `Failed to send invitation via ${transport.source} SMTP to ${maskEmail(to)}: ${err}`,
        );
        if (transport.source === 'workspace') {
          // Shown to the admin: no remote reply, no internal address.
          workspaceError = describeSmtpError(err);
        } else {
          return { sent: false, error: err.message || 'SMTP delivery failed' };
        }
      }
    }
    // No SMTP delivered it (none configured, or workspace SMTP failed with no
    // system fallback) — try the external API (requires active license).
    let licenseKey = await this.siteSettings.get('license_key');
    if (!licenseKey) {
      const activeLicense = await this.prisma.license.findFirst({
        where: { status: 'active' },
        orderBy: { createdAt: 'desc' },
        select: { licenseKey: true },
      });
      if (activeLicense) licenseKey = activeLicense.licenseKey;
    }
    this.logger.log(
      `Using external API fallback for invitation (licenseKey ${licenseKey ? 'present' : 'MISSING'})`,
    );
    const result = await this.sendViaExternalApiWithError('/api/email/invite', {
      email: to,
      inviterName: invitedByName,
      instanceUrl: inviteUrl,
      ...(licenseKey ? { licenseKey } : {}),
    });
    if (workspaceError) {
      return result.sent
        ? {
            sent: true,
            error: `Your workspace SMTP failed (${workspaceError}) — the invitation was delivered by the platform mail service instead.`,
          }
        : { sent: false, error: workspaceError };
    }
    return result;
  }

  // ── Welcome Email (SMTP with external API fallback) ───────────────────────

  async sendWelcomeEmail(
    to: string,
    name: string,
    licenseKey: string,
  ): Promise<boolean> {
    const transport = await this.createTransporter();

    if (transport) {
      try {
        await transport.transporter.sendMail({
          from: transport.from,
          to,
          ...this.mail(licenseKeyEmail({ name, licenseKey }, await this.brand())),
        });

        this.logger.log(`Welcome email sent to ${maskEmail(to)}`);
        return true;
      } catch (err) {
        this.logger.error(`Failed to send welcome email via SMTP to ${maskEmail(to)}: ${err}`);
        return false;
      }
    }

    // Fallback: send via external API
    return this.sendViaExternalApi('/api/email/welcome', {
      email: to,
      name,
      licenseKey,
    });
  }

  // ── Verification Email (SMTP with external API fallback) ─────────────────

  async sendVerificationEmail(
    to: string,
    code: string,
    verifyUrl: string,
  ): Promise<boolean> {
    const transport = await this.createTransporter();

    if (!transport) {
      // No local SMTP configured — we will fall back to the external API
      // (anythingmcp.com mailer). Don't log the verification code: even
      // with redaction filters, a 6-digit code is short enough to be a
      // genuine credential and ends up readable by anyone with log access
      // (cloud provider, sysadmin, leaked dump). The fallback path below
      // delivers the code via Mailgun.
      this.logger.debug(
        `Local SMTP not configured for ${maskEmail(to)}; delegating verification email to external API.`,
      );
    }

    if (transport) {
      try {
        await transport.transporter.sendMail({
          from: transport.from,
          to,
          ...this.mail(verificationEmail({ code, verifyUrl }, await this.brand())),
        });

        this.logger.log(`Verification email sent to ${maskEmail(to)}`);
        return true;
      } catch (err) {
        this.logger.error(
          `Failed to send verification email via SMTP to ${maskEmail(to)}: ${err}`,
        );
      }
    }

    // Fallback: send via external API
    return this.sendViaExternalApi('/api/email/verify', {
      email: to,
      code,
      verifyUrl,
    });
  }

  // ── Sign-up with an address that already has an account (SMTP only) ────
  // Registration answers the same whether or not the address is taken, so the
  // owner of an existing account hears about the attempt here instead. Cloud
  // has system SMTP; without SMTP this is skipped.

  async sendExistingAccountEmail(
    to: string,
    loginUrl: string,
    resetUrl: string,
  ): Promise<boolean> {
    const transport = await this.createTransporter();
    if (!transport) {
      this.logger.warn('SMTP not configured; existing-account notice not sent.');
      return false;
    }
    try {
      await transport.transporter.sendMail({
        from: transport.from,
        to,
        ...this.mail(existingAccountEmail({ loginUrl, resetUrl }, await this.brand())),
      });
      return true;
    } catch (err) {
      this.logger.error(`Failed to send existing-account notice: ${err}`);
      return false;
    }
  }

  // ── Password sign-in paused (SMTP only) ──────────────────────────────
  // Sent to the owner of an existing account when password sign-in for it is
  // paused after several sign-in attempts with a wrong password (at most once
  // an hour, PasswordSignInLimiter). Without SMTP this is skipped.

  async sendSignInPausedEmail(
    to: string,
    input: { resetUrl: string; minutes: number; when: string },
  ): Promise<boolean> {
    const transport = await this.createTransporter();
    if (!transport) {
      this.logger.warn('SMTP not configured; sign-in pause notice not sent.');
      return false;
    }
    try {
      await transport.transporter.sendMail({
        from: transport.from,
        to,
        ...this.mail(signInPausedEmail(input, await this.brand())),
      });
      return true;
    } catch (err) {
      this.logger.error(`Failed to send sign-in pause notice: ${err}`);
      return false;
    }
  }

  // ── Onboarding Reminder (SMTP only) ───────────────────────────────────
  // Cloud-only drip. Self-hosted instances generally don't have SMTP set
  // up and the external website API has no template for it, so we skip
  // rather than throw.

  async sendOnboardingReminderEmail(
    to: string,
    name: string,
    dayNumber: 1 | 2,
    /**
     * aiClient: set when the user already connected an AI client to the empty
     * workspace. quickSetups: reminder 1's variant B (one-click Claude chats).
     */
    opts?: { aiClient?: string; quickSetups?: ReadonlyArray<{ label: string; url: string }> },
  ): Promise<boolean> {
    const transport = await this.createTransporter();
    if (!transport) {
      this.logger.warn(
        `Skipping onboarding-reminder email to ${maskEmail(to)}: no SMTP configured`,
      );
      return false;
    }

    const { ctx, headers } = await this.marketing(to);
    const email = onboardingReminderEmail(
      {
        name,
        dayNumber,
        aiClient: opts?.aiClient,
        quickSetups: opts?.quickSetups,
        cloudUrl: this.cloudUrl(),
        signInWith: await this.signInProvider(to),
      },
      ctx,
    );

    try {
      await transport.transporter.sendMail({
        from: transport.from,
        to,
        ...this.mail(email, headers),
      });
      this.logger.log(
        `Onboarding-reminder email (day ${dayNumber}${opts?.aiClient ? ', AI client connected' : ''}${opts?.quickSetups?.length && !opts?.aiClient ? ', one-click setups' : ''}) sent to ${maskEmail(to)}`,
      );
      return true;
    } catch (err) {
      this.logger.error(
        `Failed to send onboarding-reminder email to ${maskEmail(to)}: ${err}`,
      );
      return false;
    }
  }

  /**
   * Trial lifecycle (cloud-only, SMTP-only): value-oriented nudges as the trial
   * winds down. Unlike the activation drip, these connect what the user has
   * BUILT to the upgrade. Stages: warn3 (~3 days left), warn1 (last day),
   * expired (trial over, data preserved). Returns false if no SMTP (skipped).
   * Marketing: the cron sends them only to admins who did not opt out, and
   * they carry the unsubscribe line.
   */
  async sendTrialLifecycleEmail(
    to: string,
    name: string,
    stage: 'warn3' | 'warn1' | 'expired',
    recap: { connectors: number; successfulCalls: number; daysLeft: number },
  ): Promise<boolean> {
    const transport = await this.createRetentionTransporter();
    if (!transport) {
      this.logger.warn(`Skipping trial-${stage} email to ${maskEmail(to)}: no SMTP configured`);
      return false;
    }

    const { ctx, headers } = await this.marketing(to);
    const email = trialLifecycleEmail(
      {
        name,
        stage,
        recap,
        cloudUrl: this.cloudUrl(),
        marketingUrl: this.marketingUrl(),
        emailToken: createEmailLinkToken(to),
      },
      ctx,
    );

    try {
      await transport.transporter.sendMail({
        from: transport.from,
        to,
        ...(transport.replyTo ? { replyTo: transport.replyTo } : {}),
        ...this.mail(email, headers),
      });
      this.logger.log(`Trial-${stage} email sent to ${maskEmail(to)}`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to send trial-${stage} email to ${maskEmail(to)}: ${err}`);
      return false;
    }
  }

  // ── Activation Reminder (SMTP only) ───────────────────────────────────
  // Sent once to a user who built a connector but never got a single
  // successful tool call — the biggest drop-off point. Links straight to
  // their connector so they can run a test in one click.

  async sendActivationReminderEmail(
    to: string,
    name: string,
    connectorPath: string,
    variant: 'connect-client' | 'test-connector' = 'test-connector',
  ): Promise<boolean> {
    const transport = await this.createTransporter();
    if (!transport) {
      this.logger.warn(
        `Skipping activation-reminder email to ${maskEmail(to)}: no SMTP configured`,
      );
      return false;
    }

    const { ctx, headers } = await this.marketing(to);
    const connectorUrl = cloudPageUrl(this.cloudUrl(), connectorPath, await this.signInProvider(to));
    const email = activationReminderEmail({ name, connectorUrl, variant }, ctx);

    try {
      await transport.transporter.sendMail({
        from: transport.from,
        to,
        ...this.mail(email, headers),
      });
      this.logger.log(`Activation-reminder email sent to ${maskEmail(to)}`);
      return true;
    } catch (err) {
      this.logger.error(
        `Failed to send activation-reminder email to ${maskEmail(to)}: ${err}`,
      );
      return false;
    }
  }

  /**
   * Win-back after a Cloud trial ended (onboarding cron). Someone who used the
   * product gets a discount code; someone who never made a call gets the
   * shortest way to a first result instead, since a discount does not help
   * with a product they never saw work. Marketing: the caller honours the
   * opt-out.
   */
  async sendTrialWinbackEmail(
    to: string,
    name: string,
    offer: WinbackOffer,
  ): Promise<boolean> {
    const transport = await this.createRetentionTransporter();
    if (!transport) {
      this.logger.warn(`Skipping trial win-back email to ${maskEmail(to)}: no SMTP configured`);
      return false;
    }

    const { ctx, headers } = await this.marketing(to);
    const email = trialWinbackEmail(
      { name, offer, cloudUrl: this.cloudUrl(), marketingUrl: this.marketingUrl(), emailToken: createEmailLinkToken(to) },
      ctx,
    );

    try {
      await transport.transporter.sendMail({
        from: transport.from,
        to,
        ...(transport.replyTo ? { replyTo: transport.replyTo } : {}),
        ...this.mail(email, headers),
      });
      this.logger.log(`Trial win-back (${offer.kind}) email sent to ${maskEmail(to)}`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to send trial win-back email to ${maskEmail(to)}: ${err}`);
      return false;
    }
  }

  /**
   * The day a business workspace's Cloud trial ends (onboarding cron,
   * lifecycle `expired` stage): the plain email from Matteo with the one-click
   * extension and the locked price. Marketing: the caller sends it only to
   * admins who did not opt out, and it carries the unsubscribe line.
   */
  async sendTrialEndedBusinessEmail(
    to: string,
    name: string,
    details: Omit<TrialEndedBusinessEmailInput, 'name' | 'cloudUrl' | 'marketingUrl' | 'emailToken'>,
  ): Promise<boolean> {
    const transport = await this.createRetentionTransporter();
    if (!transport) {
      this.logger.warn(`Skipping trial-ended (business) email to ${maskEmail(to)}: no SMTP configured`);
      return false;
    }

    const { ctx, headers } = await this.marketing(to);
    const email = trialEndedBusinessEmail(
      {
        ...details,
        name,
        cloudUrl: this.cloudUrl(),
        marketingUrl: this.marketingUrl(),
        emailToken: createEmailLinkToken(to),
      },
      ctx,
    );

    try {
      await transport.transporter.sendMail({
        from: transport.from,
        to,
        ...(transport.replyTo ? { replyTo: transport.replyTo } : {}),
        ...this.mail(email, headers),
      });
      this.logger.log(`Trial-ended (business) email sent to ${maskEmail(to)}`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to send trial-ended (business) email to ${maskEmail(to)}: ${err}`);
      return false;
    }
  }

  /**
   * After a Cloud trial ended, the workspace's AI kept calling its tools
   * (onboarding cron, runBlockedCallPass): what it tried, and the offer.
   * Marketing: the caller honours the opt-out, and the email carries the
   * unsubscribe line.
   */
  async sendTrialBlockedCallsEmail(
    to: string,
    name: string,
    details: Omit<TrialBlockedCallsEmailInput, 'name' | 'cloudUrl' | 'marketingUrl' | 'emailToken'>,
  ): Promise<boolean> {
    const transport = await this.createRetentionTransporter();
    if (!transport) {
      this.logger.warn(`Skipping blocked-calls email to ${maskEmail(to)}: no SMTP configured`);
      return false;
    }

    const { ctx, headers } = await this.marketing(to);
    const email = trialBlockedCallsEmail(
      {
        ...details,
        name,
        cloudUrl: this.cloudUrl(),
        marketingUrl: this.marketingUrl(),
        emailToken: createEmailLinkToken(to),
      },
      ctx,
    );

    try {
      await transport.transporter.sendMail({
        from: transport.from,
        to,
        ...(transport.replyTo ? { replyTo: transport.replyTo } : {}),
        ...this.mail(email, headers),
      });
      this.logger.log(`Blocked-calls email sent to ${maskEmail(to)}`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to send blocked-calls email to ${maskEmail(to)}: ${err}`);
      return false;
    }
  }

  /**
   * The card-trial offer after a workspace's first successful tool call
   * (Cloud, SMTP only; see card-trial-offer.service.ts). Marketing: the
   * caller honours the opt-out, and the email carries the unsubscribe line.
   */
  async sendCardTrialOfferEmail(
    to: string,
    input: Omit<CardTrialOfferEmailInput, 'ctaUrl'> & { ctaPath: string },
  ): Promise<boolean> {
    const transport = await this.createTransporter();
    if (!transport) {
      this.logger.warn(`Skipping card-trial offer email to ${maskEmail(to)}: no SMTP configured`);
      return false;
    }

    const { ctaPath, ...rest } = input;
    const { ctx, headers } = await this.marketing(to);
    const ctaUrl = cloudPageUrl(this.cloudUrl(), ctaPath, await this.signInProvider(to));
    const email = cardTrialOfferEmail({ ...rest, ctaUrl }, ctx);

    try {
      await transport.transporter.sendMail({ from: transport.from, to, ...this.mail(email, headers) });
      this.logger.log(`Card-trial offer email sent to ${maskEmail(to)}`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to send card-trial offer email to ${maskEmail(to)}: ${err}`);
      return false;
    }
  }

  /**
   * A connector whose credential the provider refused for good (see
   * ConnectorAuthStatusService). Transactional, sent once per incident,
   * through the workspace's SMTP or the system one. False when none is
   * configured (self-hosted without SMTP): the dashboard still shows it.
   */
  async sendConnectorAuthEmail(
    to: string,
    input: {
      name: string | null;
      connectorName: string;
      message: string;
      connectorPath: string;
      /** `credentials`: a saved key the API keeps refusing, not a sign-in to renew. */
      kind?: 'sign_in' | 'credentials';
    },
    organizationId?: string,
  ): Promise<boolean> {
    const transport = await this.createTransporter(organizationId);
    if (!transport) {
      this.logger.warn(`Skipping connector sign-in email to ${maskEmail(to)}: no SMTP configured`);
      return false;
    }
    const base = (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '') || this.cloudUrl();
    const template = input.kind === 'credentials' ? connectorCredentialsRefusedEmail : connectorAuthEmail;
    const email = template(
      {
        name: input.name,
        connectorName: input.connectorName,
        message: input.message,
        connectorUrl: `${base}${input.connectorPath}`,
      },
      await this.brand(),
    );
    try {
      await transport.transporter.sendMail({ from: transport.from, to, ...this.mail(email) });
      this.logger.log(`Connector sign-in email sent to ${maskEmail(to)}`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to send connector sign-in email to ${maskEmail(to)}: ${err}`);
      return false;
    }
  }

  /**
   * The provider approved the app behind a connector (Etsy: the app left
   * Pending); see AppApprovalWatcherService. Transactional, once per
   * connector, through the workspace's SMTP or the system one, like the
   * connector sign-in email. `connectorPath` opens the connector page so that
   * the provider's sign-in starts (signInPath); it survives the dashboard
   * sign-in as the `redirect` of cloudPageUrl. False when no SMTP is
   * configured (self-hosted without SMTP) or the send failed.
   */
  async sendAppApprovedEmail(
    to: string,
    input: {
      name: string | null;
      providerName: string;
      connectorPath: string;
      prompt: string;
      promptUrl: string;
      /** Days added to the workspace's trial with this email, when any. */
      trialDaysAdded?: number;
      /** Whether the reminder follows in two days (false for a reader who opted out). */
      reminderFollows?: boolean;
    },
    organizationId?: string,
  ): Promise<boolean> {
    const transport = await this.createTransporter(organizationId);
    if (!transport) {
      this.logger.warn(`Skipping app-approved email to ${maskEmail(to)}: no SMTP configured`);
      return false;
    }
    const base = (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '') || this.cloudUrl();
    const email = appApprovedEmail(
      {
        name: input.name,
        providerName: input.providerName,
        connectorUrl: cloudPageUrl(base, input.connectorPath, await this.signInProvider(to)),
        prompt: input.prompt,
        promptUrl: input.promptUrl,
        trialDaysAdded: input.trialDaysAdded,
        reminderFollows: input.reminderFollows,
      },
      await this.brand(),
    );
    try {
      await transport.transporter.sendMail({ from: transport.from, to, ...this.mail(email) });
      this.logger.log(`App-approved email sent to ${maskEmail(to)}`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to send app-approved email to ${maskEmail(to)}: ${err}`);
      return false;
    }
  }

  /**
   * The one reminder two days after sendAppApprovedEmail, while the connector
   * still waits for the provider's sign-in (AppApprovalWatcherService).
   * Through the same SMTP as that email. A nudge: the caller sends it only to
   * an owner who did not opt out, and it carries the unsubscribe line. False
   * when no SMTP is configured or the send failed.
   */
  async sendAppApprovedReminderEmail(
    to: string,
    input: { name: string | null; providerName: string; connectorPath: string; prompt: string; promptUrl: string },
    organizationId?: string,
  ): Promise<boolean> {
    const transport = await this.createTransporter(organizationId);
    if (!transport) {
      this.logger.warn(`Skipping app-approved reminder to ${maskEmail(to)}: no SMTP configured`);
      return false;
    }
    const base = (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '') || this.cloudUrl();
    // The Cloud's unsubscribe link is built as for its other emails; a
    // self-hosted instance's points at its own address.
    const { ctx, headers } = await this.marketing(to, this.deployment.isCloud() ? undefined : base);
    const email = appApprovedReminderEmail(
      {
        name: input.name,
        providerName: input.providerName,
        connectorUrl: cloudPageUrl(base, input.connectorPath, await this.signInProvider(to)),
        prompt: input.prompt,
        promptUrl: input.promptUrl,
      },
      ctx,
    );
    try {
      await transport.transporter.sendMail({ from: transport.from, to, ...this.mail(email, headers) });
      this.logger.log(`App-approved reminder sent to ${maskEmail(to)}`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to send app-approved reminder to ${maskEmail(to)}: ${err}`);
      return false;
    }
  }

  /**
   * A connector was added from the support chat (SupportTelegramSetupService).
   * Transactional, to the user who posted the credential and to the
   * workspace admins. False when no SMTP is configured or the send failed.
   */
  async sendConnectorAddedFromSupportEmail(
    to: string,
    input: {
      name: string | null;
      connectorName: string;
      account: string;
      workspaceName: string;
      addedBy: string;
      connectorPath: string;
    },
    organizationId?: string,
  ): Promise<boolean> {
    const transport = await this.createTransporter(organizationId);
    if (!transport) {
      this.logger.warn(`Skipping connector-added email to ${maskEmail(to)}: no SMTP configured`);
      return false;
    }
    const base = (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '') || this.cloudUrl();
    const email = connectorAddedFromSupportEmail(
      {
        name: input.name,
        connectorName: input.connectorName,
        account: input.account,
        workspaceName: input.workspaceName,
        addedBy: input.addedBy,
        connectorUrl: cloudPageUrl(base, input.connectorPath, await this.signInProvider(to)),
      },
      await this.brand(),
    );
    try {
      await transport.transporter.sendMail({ from: transport.from, to, ...this.mail(email) });
      this.logger.log(`Connector-added email sent to ${maskEmail(to)}`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to send connector-added email to ${maskEmail(to)}: ${err}`);
      return false;
    }
  }

  /**
   * A plan change paused items above the new plan's caps (PlanCapsService).
   * Transactional, to each workspace admin. False when no SMTP is configured
   * or the send failed.
   */
  async sendPlanCapsAppliedEmail(
    to: string,
    input: {
      name: string | null;
      workspaceName: string;
      planName: string;
      paused: { connectors: string[]; mcpServers: string[]; fileSearch: string[] };
      kept: { connectors: number; mcpServers: number };
    },
    organizationId?: string,
  ): Promise<boolean> {
    const transport = await this.createTransporter(organizationId);
    if (!transport) {
      this.logger.warn(`Skipping plan-caps email to ${maskEmail(to)}: no SMTP configured`);
      return false;
    }
    const base = (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '') || this.cloudUrl();
    const signIn = await this.signInProvider(to);
    const email = planCapsAppliedEmail(
      {
        ...input,
        connectorsUrl: cloudPageUrl(base, '/connectors', signIn),
        planUrl: cloudPageUrl(base, '/settings/license', signIn),
      },
      await this.brand(),
    );
    try {
      await transport.transporter.sendMail({ from: transport.from, to, ...this.mail(email) });
      this.logger.log(`Plan-caps email sent to ${maskEmail(to)}`);
      return true;
    } catch (err) {
      this.logger.error(`Failed to send plan-caps email to ${maskEmail(to)}: ${err}`);
      return false;
    }
  }

  // ── External API Fallback ─────────────────────────────────────────────────

  private async sendViaExternalApi(
    endpoint: string,
    body: Record<string, string>,
  ): Promise<boolean> {
    try {
      await axios.post(`${this.apiBase}${endpoint}`, body, {
        timeout: 10000,
      });
      this.logger.log(
        `Email sent via external API: ${endpoint} to ${maskEmail(body.email)}`,
      );
      return true;
    } catch (err: any) {
      const detail = err.response?.data
        ? JSON.stringify(err.response.data)
        : err.message;
      this.logger.error(
        `Failed to send email via external API ${endpoint} (${err.response?.status || 'N/A'}): ${detail}`,
      );
      return false;
    }
  }

  private async sendViaExternalApiWithError(
    endpoint: string,
    body: Record<string, string>,
  ): Promise<{ sent: boolean; error?: string }> {
    try {
      await axios.post(`${this.apiBase}${endpoint}`, body, {
        timeout: 10000,
      });
      this.logger.log(
        `Email sent via external API: ${endpoint} to ${maskEmail(body.email)}`,
      );
      return { sent: true };
    } catch (err: any) {
      const detail = err.response?.data
        ? JSON.stringify(err.response.data)
        : err.message;
      this.logger.error(
        `Failed to send email via external API ${endpoint} (${err.response?.status || 'N/A'}): ${detail}`,
      );
      return { sent: false, error: detail };
    }
  }

  // ── SMTP Test ─────────────────────────────────────────────────────────────

  async testConnection(organizationId?: string): Promise<{ ok: boolean; message: string }> {
    // Test the WORKSPACE config only — testing the hidden system fallback
    // would report "successful" for settings the admin never entered.
    const smtp = await this.orgSmtp(organizationId);
    const hasFallback = !!(await this.instanceSmtp());

    if (!smtp) {
      return hasFallback
        ? {
            ok: true,
            message:
              'No workspace SMTP configured — emails are delivered by the platform mail service.',
          }
        : { ok: false, message: 'SMTP not configured' };
    }

    try {
      await (await this.workspaceTransport(smtp)).verify();
      return { ok: true, message: 'SMTP connection successful' };
    } catch (err: any) {
      // The raw error can carry the remote server's first line and internal
      // addresses: log it, show the admin only what kind of failure it was.
      this.logger.warn(`SMTP test for org ${organizationId} failed: ${err?.message || err}`);
      const kind = smtpErrorKind(err);
      let message = describeSmtpError(err);
      if (
        this.deployment.isCloud() &&
        [25, 465, 587].includes(smtp.port) &&
        (kind === 'timeout' || kind === 'refused')
      ) {
        message +=
          ' — note: the cloud network blocks outbound SMTP ports 25/465/587. Use a provider that supports port 2525, or remove the workspace SMTP config to send via the platform mail service.';
      } else if (hasFallback && kind !== 'blocked') {
        message +=
          ' — emails will fall back to the platform mail service until this is fixed.';
      }
      return { ok: false, message };
    }
  }
}
