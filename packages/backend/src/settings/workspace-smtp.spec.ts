import * as nodemailer from 'nodemailer';
import { BadRequestException } from '@nestjs/common';
import { THROTTLER_LIMIT } from '@nestjs/throttler/dist/throttler.constants';
import { EmailService } from './email.service';
import { SiteSettingsAdminController } from './site-settings.controller';
import {
  describeSmtpError,
  openSmtpPass,
  pinSmtpHost,
  sealSmtpPass,
  smtpErrorKind,
} from './workspace-smtp';
import { SsrfBlockedError } from '../common/ssrf.util';
import * as ssrf from '../common/ssrf.util';

jest.mock('nodemailer', () => ({ createTransport: jest.fn() }));

// The workspace SMTP host is typed by a workspace admin, and on Cloud every
// sign-up is the admin of its own workspace. It must not become a way to
// reach internal services or read their replies.
describe('workspace SMTP', () => {
  const ENV = { ...process.env };
  const KEY = '0123456789abcdef0123456789abcdef';

  beforeEach(() => {
    process.env = { ...ENV, SSRF_GUARD: 'enabled', ENCRYPTION_KEY: KEY };
    delete process.env.SSRF_ALLOWED_HOSTS;
    delete process.env.SSRF_ALLOW_PRIVATE;
    delete process.env.SSRF_ALLOW_LOCALHOST;
    (nodemailer.createTransport as jest.Mock).mockReset();
  });

  afterAll(() => {
    process.env = ENV;
  });

  describe('password at rest', () => {
    it('encrypts the password bound to its workspace and reads it back', () => {
      const sealed = sealSmtpPass('app-password', 'org1');
      expect(sealed).not.toContain('app-password');
      expect(sealed.startsWith('enc:v1:')).toBe(true);
      expect(openSmtpPass(sealed, 'org1')).toBe('app-password');
      // Copied into another workspace's row it does not decrypt.
      expect(() => openSmtpPass(sealed, 'org2')).toThrow();
    });

    it('reads a password saved before encryption as it is, and never seals twice', () => {
      expect(openSmtpPass('legacy-plain', 'org1')).toBe('legacy-plain');
      const sealed = sealSmtpPass('x', 'org1');
      expect(sealSmtpPass(sealed, 'org1')).toBe(sealed);
    });
  });

  describe('host check', () => {
    it.each(['127.0.0.1', '10.0.0.5', '172.18.0.2', '169.254.169.254', 'localhost'])(
      'refuses %s',
      async (host) => {
        await expect(pinSmtpHost(host, true)).rejects.toBeInstanceOf(SsrfBlockedError);
      },
    );

    it('connects to a public IP as given', async () => {
      await expect(pinSmtpHost('93.184.216.34', true)).resolves.toEqual({ host: '93.184.216.34' });
    });

    it('pins a name to the checked address and keeps the name for TLS', async () => {
      const spy = jest
        .spyOn(ssrf, 'resolveSafeOutboundHost')
        .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
      await expect(pinSmtpHost('smtp.example.com', true)).resolves.toEqual({
        host: '93.184.216.34',
        servername: 'smtp.example.com',
      });
      spy.mockRestore();
    });

    it('on Cloud ignores the operator allowlist (it is meant for connectors)', async () => {
      process.env.SSRF_ALLOWED_HOSTS = 'motis,127.0.0.1';
      await expect(pinSmtpHost('127.0.0.1', true)).rejects.toBeInstanceOf(SsrfBlockedError);
      const spy = jest.spyOn(ssrf, 'resolveSafeOutboundHost');
      await pinSmtpHost('motis', true).catch(() => undefined);
      expect(spy).toHaveBeenCalledWith('motis', process.env, { skipAllowlists: true });
      spy.mockRestore();
    });

    it('self-hosted keeps an internal relay working as entered', async () => {
      await expect(pinSmtpHost('10.0.0.25', false)).resolves.toEqual({ host: '10.0.0.25' });
      await expect(pinSmtpHost('localhost', false)).resolves.toEqual({ host: 'localhost' });
    });
  });

  describe('error messages', () => {
    const err = (props: Record<string, unknown>, message = 'x') => Object.assign(new Error(message), props);

    it('never echoes the remote reply or an internal address', () => {
      const banner = err({ code: 'EPROTOCOL' }, 'Invalid greeting. response=SSH-2.0-OpenSSH_9.6');
      expect(describeSmtpError(banner)).toBe('The server did not answer as an SMTP server');
      const refused = err(
        { code: 'ESOCKET', originalCode: 'ECONNREFUSED' },
        'connect ECONNREFUSED 172.18.0.2:6379',
      );
      expect(describeSmtpError(refused)).toBe('Connection refused');
      const greeting = err({ code: 'ETIMEDOUT', timeoutType: 'GREETING_TIMEOUT' }, 'Greeting never received');
      expect(describeSmtpError(greeting)).toBe('Connection timed out');
      for (const e of [banner, refused, greeting]) {
        expect(describeSmtpError(e)).not.toMatch(/SSH|172\.18|6379/);
      }
    });

    it('names the kind of failure', () => {
      expect(smtpErrorKind(new SsrfBlockedError('SSRF guard: 10.0.0.5'))).toBe('blocked');
      expect(smtpErrorKind(err({ code: 'EAUTH' }))).toBe('auth');
      expect(smtpErrorKind(err({ code: 'EDNS', originalCode: 'ENOTFOUND' }))).toBe('dns');
      expect(describeSmtpError(new SsrfBlockedError('SSRF guard: 10.0.0.5'))).not.toContain('10.0.0.5');
    });
  });

  describe('settings routes', () => {
    function controller(stored: any = null, cloud = true) {
      const orgSettings = {
        getJson: jest.fn().mockResolvedValue(stored),
        setJson: jest.fn().mockResolvedValue(undefined),
      };
      const emailService = { testConnection: jest.fn() };
      const deployment = { isCloud: () => cloud, isSelfHosted: () => !cloud };
      const c = new SiteSettingsAdminController(
        {} as any,
        orgSettings as any,
        emailService as any,
        {} as any,
        deployment as any,
      );
      return { c, orgSettings };
    }
    const req = { user: { organizationId: 'org1' } };
    const dto = (host: string) => ({ host, port: 587, user: 'u', pass: 'secret-pass', secure: false });

    it.each(['10.0.0.5', '169.254.169.254', 'localhost', '172.18.0.5'])(
      'refuses to save the internal host %s',
      async (host) => {
        const { c, orgSettings } = controller();
        await expect(c.updateSmtpConfig(req, dto(host))).rejects.toBeInstanceOf(BadRequestException);
        expect(orgSettings.setJson).not.toHaveBeenCalled();
      },
    );

    it('self-hosted saves an internal relay', async () => {
      const { c, orgSettings } = controller(null, false);
      await c.updateSmtpConfig(req, dto('10.0.0.25'));
      expect(orgSettings.setJson.mock.calls[0][2].host).toBe('10.0.0.25');
    });

    it('saves a public host with the password encrypted', async () => {
      const { c, orgSettings } = controller();
      await c.updateSmtpConfig(req, dto('93.184.216.34'));
      const saved = orgSettings.setJson.mock.calls[0][2];
      expect(saved.host).toBe('93.184.216.34');
      expect(saved.pass).not.toBe('secret-pass');
      expect(openSmtpPass(saved.pass, 'org1')).toBe('secret-pass');
    });

    it('re-encrypts a legacy plain password when the admin edits without retyping it', async () => {
      const { c, orgSettings } = controller({ host: 'old', pass: 'legacy-plain' });
      await c.updateSmtpConfig(req, { ...dto('93.184.216.34'), pass: undefined });
      const saved = orgSettings.setJson.mock.calls[0][2];
      expect(saved.pass).not.toBe('legacy-plain');
      expect(openSmtpPass(saved.pass, 'org1')).toBe('legacy-plain');
    });

    it('caps the SMTP test at 5 calls a minute', () => {
      const limit = Reflect.getMetadata(
        THROTTLER_LIMIT + 'default',
        (SiteSettingsAdminController.prototype as any).testSmtp,
      );
      expect(limit).toBe(5);
    });
  });

  describe('EmailService with a workspace SMTP', () => {
    function service(smtpConfig: any, cloud = true) {
      const siteSettings = { getSmtpConfig: jest.fn().mockResolvedValue(null), get: jest.fn() };
      const orgSettings = {
        getJson: jest.fn(async (_org: string, key: string) => (key === 'smtp_config' ? smtpConfig : null)),
      };
      const deployment = { isCloud: () => cloud, isSelfHosted: () => !cloud };
      const trustStats = { get: jest.fn().mockResolvedValue({}), peek: jest.fn().mockReturnValue({}) };
      return new EmailService(
        siteSettings as any,
        orgSettings as any,
        { license: { findFirst: jest.fn() }, user: { findMany: jest.fn() } } as any,
        deployment as any,
        trustStats as any,
      );
    }

    beforeEach(() => {
      delete process.env.SMTP_HOST;
    });

    it('a test against an internal host stored before this check never connects', async () => {
      const verify = jest.fn();
      (nodemailer.createTransport as jest.Mock).mockReturnValue({ verify });
      const result = await service({ host: '172.18.0.2', port: 6379, user: 'u', pass: 'p' }).testConnection('org1');
      expect(result.ok).toBe(false);
      expect(result.message).toContain('not allowed');
      expect(result.message).not.toContain('172.18');
      expect(nodemailer.createTransport).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
    });

    it('self-hosted tests an internal relay by its address', async () => {
      const verify = jest.fn().mockResolvedValue(true);
      (nodemailer.createTransport as jest.Mock).mockReturnValue({ verify });
      const result = await service({ host: '10.0.0.25', port: 25, user: 'u', pass: 'p' }, false).testConnection('org1');
      expect(result.ok).toBe(true);
      expect((nodemailer.createTransport as jest.Mock).mock.calls[0][0]).toMatchObject({
        host: '10.0.0.25',
        disableFileAccess: true,
        disableUrlAccess: true,
      });
    });

    it('a failed test shows the kind of failure, not the server reply', async () => {
      const verify = jest
        .fn()
        .mockRejectedValue(Object.assign(new Error('Invalid greeting. response=SSH-2.0-OpenSSH_9.6'), { code: 'EPROTOCOL' }));
      (nodemailer.createTransport as jest.Mock).mockReturnValue({ verify });
      const result = await service({ host: '93.184.216.34', port: 2525, user: 'u', pass: 'p' }).testConnection('org1');
      expect(result).toEqual({ ok: false, message: 'The server did not answer as an SMTP server' });
    });

    it('connects to the pinned address with file and URL access off, using the decrypted password', async () => {
      const verify = jest.fn().mockResolvedValue(true);
      (nodemailer.createTransport as jest.Mock).mockReturnValue({ verify });
      const spy = jest
        .spyOn(ssrf, 'resolveSafeOutboundHost')
        .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
      const stored = { host: 'smtp.example.com', port: 2525, user: 'u', pass: sealSmtpPass('p4ss', 'org1') };
      await expect(service(stored).testConnection('org1')).resolves.toEqual({
        ok: true,
        message: 'SMTP connection successful',
      });
      const options = (nodemailer.createTransport as jest.Mock).mock.calls[0][0];
      expect(options).toMatchObject({
        host: '93.184.216.34',
        disableFileAccess: true,
        disableUrlAccess: true,
        tls: { servername: 'smtp.example.com' },
        auth: { user: 'u', pass: 'p4ss' },
      });
      spy.mockRestore();
    });
  });
});
