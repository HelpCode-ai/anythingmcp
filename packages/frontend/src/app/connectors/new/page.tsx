'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useAuth } from '@/lib/auth-context';
import { adapters, connectors, isMachineGrant, planLimitOf, type CatalogUrlMatch, type OAuthGrant, type PlanLimitError } from '@/lib/api';
import { PlanLimitNotice } from '@/components/plan-swap-dialog';
import { ConnectorLogo } from '@/components/connector-logo';
import { AppShell } from '@/components/app-shell';
import { Card } from '@/components/ui/card';
import { McpAssignModal } from '@/components/mcp-assign-modal';
import { AppSelect } from '@/components/ui/select';
import { HeadersEditor, headerRowsToObject, type HeaderRow } from '@/components/headers-editor';
import {
  GrpcSourceFields, GrpcTlsFields, grpcCredentials, readGrpcSource, type GrpcSource, type GrpcTls,
} from '@/components/grpc-settings-fields';
import { CaCertificateField } from '@/components/ca-certificate-field';
import { caCertificateProblem, isPostgresUrl, refusedCaCertificate, showCaCertificateField, type CaCertificateProblem } from '@/lib/ca-certificate';
import { isTrialLimitMessage, TrialLimitNotice } from '@/lib/trial-limit';
import { cn } from '@/lib/utils';
import { missingLoginCredential, tokenPathFromInput } from '@/lib/login-token-form';
import { sessionStore } from '@/lib/storage';
import {
  EMPTY_EMAIL_FORM,
  EmailSettingsFields,
  emailBaseUrl,
  emailFormToAuthConfig,
  emailFormToConfig,
  type EmailFormState,
} from '@/components/email-settings-fields';

const DEFAULT_LOGIN_BODY = '{\n  "username": "${username}",\n  "password": "${password}"\n}';

/** Name and description of each type: `connectorNew.types.<id>`. */
const CONNECTOR_TYPES = [
  { id: 'REST', tone: 'bg-[var(--t-info-bg)] text-[var(--t-info-fg)]' },
  { id: 'SOAP', tone: 'bg-[var(--t-warn-bg)] text-[var(--t-warn-fg)]' },
  { id: 'GRAPHQL', tone: 'bg-[var(--t-pink-bg)] text-[var(--t-pink-fg)]' },
  { id: 'GRPC', tone: 'bg-[var(--t-emerald-bg)] text-[var(--t-emerald-fg)]' },
  { id: 'ODATA', tone: 'bg-[var(--t-success-bg)] text-[var(--t-success-fg)]' },
  { id: 'MCP', tone: 'bg-[var(--t-purple-bg)] text-[var(--t-purple-fg)]' },
  { id: 'DATABASE', tone: 'bg-[var(--t-emerald-bg)] text-[var(--t-emerald-fg)]' },
  { id: 'EMAIL', tone: 'bg-[var(--brand-tint)] text-[var(--brand)]' },
];

// Shared by the type buttons and the marketplace link. A native <button>
// centres its content vertically, so without flex-col + justify-start a card
// with a two-line description sat its header lower than its row neighbours.
const typeCardClass =
  'flex h-full flex-col items-start justify-start rounded-[13px] border bg-[var(--surface)] p-4 text-left transition-all';

const inputClass =
  'h-9 w-full rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[13.5px] text-[var(--text)] placeholder:text-[var(--text-3)] outline-none focus:border-[var(--border-strong)]';
const labelClass = 'mb-1.5 block text-[12.5px] font-medium text-[var(--text)]';

const TYPE_ICONS: Record<string, React.ReactNode> = {
  REST: <RestIcon />,
  SOAP: <SoapIcon />,
  GRAPHQL: <GraphqlIcon />,
  GRPC: <McpIcon />,
  ODATA: <ODataIcon />,
  MCP: <McpIcon />,
  DATABASE: <DatabaseIcon />,
  EMAIL: <MailIcon />,
};

export default function NewConnectorPage() {
  const { token, deploymentMode } = useAuth();
  const isCloud = deploymentMode === 'cloud';
  const t = useTranslations('connectorNew');
  const tg = useTranslations('grpc');
  const tfs = useTranslations('fileSearch');
  // What to register in the provider's app, as the server will send it.
  const [oauthRedirectUri, setOauthRedirectUri] = useState<string | null>(null);
  useEffect(() => {
    if (!token) return;
    connectors
      .oauthRedirectUri(token)
      .then((r) => setOauthRedirectUri(r.redirectUri))
      .catch(() => setOauthRedirectUri(null));
  }, [token]);
  const router = useRouter();
  const [selectedType, setSelectedType] = useState<string | null>(null);
  // OData: SAP Gateway mode (catalog, sap-client) and its settings.
  const [odataSap, setOdataSap] = useState(true);
  const [odataSapClient, setOdataSapClient] = useState('');
  const [odataSapLanguage, setOdataSapLanguage] = useState('EN');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [specUrl, setSpecUrl] = useState('');
  const [grpcTls, setGrpcTls] = useState<GrpcTls>({});
  const [grpcSource, setGrpcSource] = useState<GrpcSource>({ mode: 'reflection' });
  const [authType, setAuthType] = useState('NONE');
  const [authKey, setAuthKey] = useState('');
  const [authValue, setAuthValue] = useState('');
  // WS_SECURITY (SOAP only): how the UsernameToken carries the password.
  const [wsPasswordType, setWsPasswordType] = useState('PasswordText');
  const [oauthClientId, setOauthClientId] = useState('');
  const [oauthClientSecret, setOauthClientSecret] = useState('');
  const [oauthAuthUrl, setOauthAuthUrl] = useState('');
  const [oauthTokenUrl, setOauthTokenUrl] = useState('');
  const [oauthScopes, setOauthScopes] = useState('');
  // How client credentials reach the token endpoint. Some providers (Datto RMM,
  // DATEV) reject body-supplied credentials and require an HTTP Basic header.
  const [oauthTokenAuthMethod, setOauthTokenAuthMethod] = useState('client_secret_post');
  // How the connector gets its tokens: a sign-in at the provider, or a grant
  // that asks the token URL by itself (Datto RMM: password grant).
  const [oauthGrant, setOauthGrant] = useState<OAuthGrant>('authorization_code');
  const [oauthUsername, setOauthUsername] = useState('');
  const [oauthPassword, setOauthPassword] = useState('');
  // LOGIN_TOKEN (credentials → short-lived token, auto-refreshed) fields
  const [ltLoginUrl, setLtLoginUrl] = useState('');
  const [ltMethod, setLtMethod] = useState('POST');
  const [ltUsername, setLtUsername] = useState('');
  const [ltPassword, setLtPassword] = useState('');
  const [ltLoginBody, setLtLoginBody] = useState(DEFAULT_LOGIN_BODY);
  // Empty: the whole response body is the token (plain text or a JSON string).
  const [ltTokenPath, setLtTokenPath] = useState('token');
  // Headers sent with the login request only (authConfig.loginHeaders).
  const [ltHeaderRows, setLtHeaderRows] = useState<HeaderRow[]>([]);
  const [ltTtl, setLtTtl] = useState('');
  const [ltRefreshOn401, setLtRefreshOn401] = useState(true);
  const [headerRows, setHeaderRows] = useState<HeaderRow[]>([]);
  const [dbReadOnly, setDbReadOnly] = useState(true);
  // PostgreSQL only: verifies a server whose certificate comes from a private CA.
  const [caCertificate, setCaCertificate] = useState('');
  const [caProblem, setCaProblem] = useState<CaCertificateProblem | null>(null);
  const usesCaCertificate = selectedType === 'DATABASE' && isPostgresUrl(baseUrl);
  // EMAIL: servers, login and sender (IMAP + SMTP).
  const [emailForm, setEmailForm] = useState<EmailFormState>(EMPTY_EMAIL_FORM);
  const [error, setError] = useState('');
  // A create refused at the plan's limit (Cloud): "Pause one or upgrade".
  const [planLimit, setPlanLimit] = useState<PlanLimitError | null>(null);
  const [loading, setLoading] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    kind?: 'ok' | 'auth_failed' | 'not_found' | 'unreachable' | 'unsupported' | 'error';
    httpStatus?: number;
    suggestedFix?: { action: string; hostname?: string; url?: string };
  } | null>(null);
  const [createdConnector, setCreatedConnector] = useState<{ id: string; name: string } | null>(null);
  // Catalog connectors for the API at the typed base URL. People kept
  // building by hand connectors the catalog already had (Printify, Fatture in
  // Cloud, Pinterest…), most with fewer tools than the ready-made one.
  const [catalogMatches, setCatalogMatches] = useState<CatalogUrlMatch[]>([]);
  useEffect(() => {
    const url = baseUrl.trim();
    if (!token || !url || selectedType === 'DATABASE' || selectedType === 'EMAIL' || selectedType === 'GRPC' || !url.includes('.')) {
      setCatalogMatches([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      adapters
        .matchUrl(url, token)
        .then((res) => {
          if (!cancelled) setCatalogMatches(res.matches);
        })
        .catch(() => {
          if (!cancelled) setCatalogMatches([]);
        });
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [baseUrl, selectedType, token]);

  const buildAuthConfig = () => {
    switch (authType) {
      case 'API_KEY':
        return { headerName: authKey || 'X-API-Key', apiKey: authValue };
      case 'BEARER_TOKEN':
        return { token: authValue };
      case 'BASIC_AUTH':
        return { username: authKey, password: authValue };
      case 'WS_SECURITY':
        return { username: authKey, password: authValue, passwordType: wsPasswordType };
      case 'LOGIN_TOKEN': {
        let loginBody: unknown;
        const raw = ltLoginBody.trim();
        if (raw) {
          try {
            loginBody = JSON.parse(raw);
          } catch {
            throw new Error(t('loginToken.invalidJson'));
          }
        }
        if (!ltLoginUrl.trim()) throw new Error(t('loginToken.urlRequired'));
        const loginHeaders = headerRowsToObject(ltHeaderRows);
        // Username and password are needed only when the login uses them: a
        // key-only token exchange leaves both empty.
        const missing = missingLoginCredential({
          texts: [raw, ...Object.values(loginHeaders)],
          hasBody: loginBody !== undefined,
          hasUsername: !!ltUsername,
          hasPassword: !!ltPassword,
        });
        if (missing === 'username') throw new Error(t('loginToken.usernameRequired', { user: '${username}' }));
        if (missing === 'password') throw new Error(t('loginToken.passwordRequired', { pass: '${password}' }));
        const tokenJsonPath = tokenPathFromInput(ltTokenPath);
        return {
          loginUrl: ltLoginUrl.trim(),
          loginMethod: ltMethod || 'POST',
          ...(loginBody !== undefined ? { loginBody } : {}),
          ...(Object.keys(loginHeaders).length > 0 ? { loginHeaders } : {}),
          ...(ltUsername ? { username: ltUsername } : {}),
          ...(ltPassword ? { password: ltPassword } : {}),
          // Left out when empty: the whole response body is the token.
          ...(tokenJsonPath !== '' ? { tokenJsonPath } : {}),
          ...(ltTtl.trim() ? { tokenTTLSeconds: Number(ltTtl) } : {}),
          refreshOn401: ltRefreshOn401,
        };
      }
      case 'OAUTH2':
        if (selectedType !== 'MCP') {
          if (isMachineGrant(oauthGrant)) {
            return {
              grant: oauthGrant,
              clientId: oauthClientId || undefined,
              clientSecret: oauthClientSecret || undefined,
              ...(oauthGrant === 'password'
                ? { username: oauthUsername, password: oauthPassword }
                : {}),
              tokenUrl: oauthTokenUrl,
              scopes: oauthScopes || undefined,
              // Basic is these grants' default, so "in body" is stored as such.
              tokenAuthMethod: oauthTokenAuthMethod,
            };
          }
          return {
            clientId: oauthClientId,
            clientSecret: oauthClientSecret || undefined,
            authorizationUrl: oauthAuthUrl,
            tokenUrl: oauthTokenUrl,
            scopes: oauthScopes || undefined,
            tokenAuthMethod:
              oauthTokenAuthMethod === 'client_secret_basic'
                ? 'client_secret_basic'
                : undefined,
          };
        }
        return undefined;
      default:
        return undefined;
    }
  };

  const buildODataConfig = () => ({
    odata: odataSap
      ? {
          sap: true,
          ...(odataSapClient.trim() ? { sapClient: odataSapClient.trim() } : {}),
          ...(odataSapLanguage.trim() ? { sapLanguage: odataSapLanguage.trim() } : {}),
        }
      : {},
  });

  const emailConnectorData = () => ({
    name,
    type: 'EMAIL',
    baseUrl: emailBaseUrl(emailForm),
    authType: 'BASIC_AUTH',
    authConfig: emailFormToAuthConfig(emailForm),
    config: { email: emailFormToConfig(emailForm) },
  });

  const connectionData = () => {
    if (selectedType === 'EMAIL') return emailConnectorData();
    const data: Record<string, unknown> = { name, type: selectedType, baseUrl, authType };
    if (selectedType === 'GRPC') {
      Object.assign(data, grpcCredentials(grpcTls, tg('pairError')));
    } else {
      const authConfig = buildAuthConfig();
      if (authConfig) data.authConfig = authConfig;
    }
    const headers = headerRowsToObject(headerRows);
    if (Object.keys(headers).length > 0) data.headers = headers;
    if (selectedType === 'ODATA') data.config = buildODataConfig();
    if (usesCaCertificate && caCertificate.trim()) data.caCertificate = caCertificate;
    return data;
  };

  /** False, with the message next to the field, when the pasted certificate cannot be one. */
  const checkCaCertificate = () => {
    const problem = usesCaCertificate ? caCertificateProblem(caCertificate) : null;
    setCaProblem(problem);
    if (problem) showCaCertificateField();
    return !problem;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !selectedType) return;
    setError('');
    setPlanLimit(null);
    if (!checkCaCertificate()) return;
    if (
      authType === 'OAUTH2' &&
      selectedType !== 'MCP' &&
      oauthGrant === 'password' &&
      (!oauthUsername.trim() || !oauthPassword)
    ) {
      setError(t('oauth.passwordRequired'));
      return;
    }
    setLoading(true);

    try {
      const data: Record<string, unknown> = connectionData();
      if (specUrl && selectedType !== 'EMAIL' && selectedType !== 'GRPC') data.specUrl = specUrl;
      if (selectedType === 'DATABASE') {
        data.config = { readOnly: dbReadOnly };
      }

      const grpcImport = selectedType === 'GRPC' && await readGrpcSource(grpcSource, tg('fileError'));
      const created = await connectors.create(data, token);
      // Shown on the connector's page: this form navigates away right after.
      if (created.secretsNotice) {
        sessionStore.set(`amcp:secretsNotice:${created.id}`, created.secretsNotice);
      }

      if (grpcImport) {
        try {
          const result = await connectors.importTools(created.id, grpcImport, token);
          if ('error' in result) throw new Error(String(result.error));
        } catch (err: any) {
          // The connector already exists. Retry from its own page, so submitting
          // again after a failed import cannot create a duplicate connector.
          sessionStore.set(`amcp:grpcImportError:${created.id}`, err.message);
          router.push(`/connectors/${created.id}`);
          return;
        }
      } else if (specUrl && (selectedType === 'REST' || selectedType === 'SOAP' || selectedType === 'GRAPHQL')) {
        try {
          await connectors.importSpec(created.id, token);
        } catch {}
      }

      // Check if the connector has tools — only show MCP assignment if it does
      const full = await connectors.get(created.id, token);
      const hasTools = (full.tools?.length || 0) > 0;

      if (!hasTools) {
        router.push(`/connectors/${created.id}`);
      } else if (created.attachedToServer) {
        // Already on a server, so there is no choice left to make here. Go
        // straight to that server: its page carries the URL to paste into
        // Claude, which is the next thing anyone needs. The modal this
        // replaces offered "Skip for now", and most people took it — 49 of the
        // 84 workspaces that imported a working connector in the fortnight to
        // 11 Sep 2026 left it attached to nothing, reachable by no agent.
        // Reassigning is still one click from the connector page.
        router.push(`/mcp-server/${created.attachedToServer.id}`);
      } else {
        setCreatedConnector({ id: created.id, name: name || created.name });
      }
    } catch (err: any) {
      const refused = refusedCaCertificate(err);
      if (refused) {
        setCaProblem(refused);
        showCaCertificateField();
        return;
      }
      setPlanLimit(planLimitOf(err));
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleTest = async () => {
    if (!token || !selectedType) return;
    setTestResult(null);
    if (!checkCaCertificate()) return;
    setLoading(true);

    try {
      const created = await connectors.create({ ...connectionData(), name: name || 'Test' }, token);
      try {
        setTestResult(await connectors.test(created.id, token));
      } finally {
        await connectors.delete(created.id, token);
      }
    } catch (err: any) {
      const refused = refusedCaCertificate(err);
      if (refused) {
        setCaProblem(refused);
        showCaCertificateField();
      } else setTestResult({ ok: false, message: err.message });
    } finally {
      setLoading(false);
    }
  };


  const fileSearchCard = (
    <Link
      key="FILE_SEARCH"
      href="/connectors/new/file-search?from=connectors_new"
      className={cn(
        typeCardClass,
        'group border-[var(--border)] hover:border-[var(--brand)] hover:bg-[var(--brand-tint)]'
      )}
    >
      <div className="mb-[9px] flex w-full items-center gap-[11px]">
        <span className="flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-[10px] bg-[var(--t-info-bg)] text-[var(--t-info-fg)]">
          <FolderSearchIcon />
        </span>
        <span className="text-[14px] font-semibold text-[var(--text)]">{tfs('card.title')}</span>
        <span className="ml-auto text-[var(--text-3)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--brand)]">
          <ArrowRightIcon />
        </span>
      </div>
      <p className="text-[12px] leading-[1.5] text-[var(--text-3)]">{tfs('card.description')}</p>
    </Link>
  );

  return (
    <AppShell
      backTo={{ label: t('back'), href: '/connectors' }}
      title={t('title')}
      maxWidth={880}
    >
      <div className="mx-auto w-full max-w-[880px]">
        <h2 className="mb-[3px] text-[15px] font-semibold text-[var(--text)]">{t('chooseType')}</h2>
        <p className="mb-4 text-[13px] text-[var(--text-3)]">{t('chooseTypeHint')}</p>

        <div className="mb-6 grid grid-cols-[repeat(auto-fill,minmax(250px,1fr))] gap-3">
          {/* Most services people add already have a ready-made adapter, so the
              marketplace sits in the grid as a peer of the custom types rather
              than behind a sidebar link. It navigates away instead of opening
              the form below, hence the arrow. */}
          <Link
            href="/connectors/store"
            className={cn(
              typeCardClass,
              'group border-[var(--border)] hover:border-[var(--brand)] hover:bg-[var(--brand-tint)]'
            )}
          >
            <div className="mb-[9px] flex w-full items-center gap-[11px]">
              <span className="flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-[10px] bg-[var(--t-success-bg)] text-[var(--t-success-fg)]">
                <StoreIcon />
              </span>
              <span className="text-[14px] font-semibold text-[var(--text)]">{t('marketplace.title')}</span>
              <span className="ml-auto text-[var(--text-3)] transition-transform group-hover:translate-x-0.5 group-hover:text-[var(--brand)]">
                <ArrowRightIcon />
              </span>
            </div>
            <p className="text-[12px] leading-[1.5] text-[var(--text-3)]">
              {t('marketplace.description')}
            </p>
          </Link>
          {CONNECTOR_TYPES.map((type) => [
            <button
              key={type.id}
              type="button"
              onClick={() => {
                if (type.id !== selectedType && (type.id === 'GRPC' || selectedType === 'GRPC')) {
                  setAuthType('NONE');
                  setGrpcTls({});
                  setGrpcSource({ mode: 'reflection' });
                  setHeaderRows([]);
                }
                setSelectedType(type.id);
                // WS-Security is only offered for SOAP.
                if (type.id !== 'SOAP' && authType === 'WS_SECURITY') setAuthType('NONE');
              }}
              className={cn(
                typeCardClass,
                selectedType === type.id
                  ? 'border-[var(--brand)] bg-[var(--brand-tint)]'
                  : 'border-[var(--border)] hover:border-[var(--brand)] hover:bg-[var(--brand-tint)]'
              )}
            >
              <div className="mb-[9px] flex items-center gap-[11px]">
                <span className={cn('flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-[10px]', type.tone)}>
                  {TYPE_ICONS[type.id]}
                </span>
                <span className="text-[14px] font-semibold text-[var(--text)]">{t(`types.${type.id}.name`)}</span>
              </div>
              <p className="text-[12px] leading-[1.5] text-[var(--text-3)]">{t(`types.${type.id}.description`)}</p>
            </button>,
            // File Search sits next to Database, its closest relative. It runs its
            // own guided setup (test, scan, describe), so it navigates away like
            // the marketplace card instead of opening the form below.
            type.id === 'DATABASE' ? fileSearchCard : null,
          ])}
        </div>

        {selectedType && (
          <Card className="rounded-[14px] p-[22px] shadow-[var(--shadow-sm)]">
            <h3 className="mb-4 text-[14px] font-semibold text-[var(--text)]">
              {t('configure', { type: t(`types.${selectedType}.name`) })}
            </h3>

            {planLimit ? (
              <div className="mb-4">
                <PlanLimitNotice limit={planLimit} />
              </div>
            ) : error && isTrialLimitMessage(error) ? (
              <div className="mb-4">
                <TrialLimitNotice message={error} />
              </div>
            ) : error ? (
              <div className="mb-4 rounded-[9px] border border-[var(--danger)]/30 bg-[var(--t-danger-bg)] p-3 text-sm text-[var(--t-danger-fg)]">{error}</div>
            ) : null}
            {testResult && (
              <div
                className={cn(
                  'mb-4 rounded-[9px] border p-3 text-sm',
                  testResult.ok
                    ? 'border-[var(--ok)]/30 bg-[var(--t-success-bg)] text-[var(--t-success-fg)]'
                    : testResult.kind === 'auth_failed'
                      ? 'border-[var(--warn)]/30 bg-[var(--t-warn-bg)] text-[var(--t-warn-fg)]'
                      : 'border-[var(--danger)]/30 bg-[var(--t-danger-bg)] text-[var(--t-danger-fg)]'
                )}
              >
                {testResult.kind && testResult.kind !== 'ok' && (
                  <span className="font-semibold mr-1">
                    {testResult.kind === 'auth_failed' &&
                      (testResult.httpStatus
                        ? t('test.rejectedStatus', { status: testResult.httpStatus })
                        : t('test.rejected'))}
                    {testResult.kind === 'not_found' && t('test.notFound')}
                    {testResult.kind === 'unreachable' && t('test.unreachable')}
                    {testResult.kind === 'error' && t('test.error')}
                  </span>
                )}
                {testResult.message}
                {testResult.kind === 'auth_failed' && (
                  <div className="mt-1 opacity-90">
                    {t('test.checkCredentials')}
                  </div>
                )}
                {testResult.suggestedFix?.action === 'add-to-ssrf-allowlist' &&
                  testResult.suggestedFix.hostname && (
                    <div className="mt-2 pt-2 border-t border-current/20">
                      <a
                        href={testResult.suggestedFix.url || '/settings/admin#ssrf'}
                        className="underline text-sm font-medium hover:no-underline"
                      >
                        {t.rich('test.ssrf', {
                          host: testResult.suggestedFix.hostname,
                          code: (chunks) => <code>{chunks}</code>,
                        })}
                      </a>
                    </div>
                  )}
              </div>
            )}

            <form className="flex max-w-[560px] flex-col gap-[15px]" onSubmit={handleSubmit}>
              <div>
                <label className={labelClass}>{t('fields.name')}</label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('fields.namePlaceholder')}
                  className={inputClass}
                  required
                />
              </div>

              {selectedType === 'EMAIL' ? (
                <EmailSettingsFields value={emailForm} onChange={setEmailForm} isCloud={isCloud} />
              ) : (
              <>
              <div>
                <label className={labelClass}>
                  {selectedType === 'DATABASE' ? t('fields.connectionString') : selectedType === 'GRPC' ? tg('endpoint') : t('fields.baseUrl')}
                </label>
                <input
                  type="text"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder={
                    selectedType === 'DATABASE'
                      ? 'postgresql://user:pass@host:5432/db  or  hana://host:30015/?currentSchema=SAPHANADB'
                      : selectedType === 'MCP'
                        ? 'https://mcp.example.com/mcp'
                        : selectedType === 'GRPC'
                          ? 'https://grpc.example.com:50051'
                        : selectedType === 'ODATA'
                          ? odataSap
                            ? 'https://s4.example.com:44300'
                            : 'https://services.example.com/odata/v4/Service'
                        : 'https://api.example.com/v1'
                  }
                  className={cn(inputClass, 'font-mono text-[13px]')}
                  required
                />
                {catalogMatches.length > 0 && (
                  <div
                    className="mt-2 rounded-[11px] border border-[var(--t-info-fg)]/25 bg-[var(--t-info-bg)] p-3"
                    data-testid="catalog-url-match"
                  >
                    <p className="text-[12.5px] font-medium text-[var(--text)]">
                      {t('catalogMatch.title', { count: catalogMatches.length })}
                    </p>
                    <p className="mt-0.5 text-xs text-[var(--text-2)]">
                      {t('catalogMatch.description')}
                    </p>
                    <ul className="mt-2 space-y-1.5">
                      {catalogMatches.map((m) => (
                        <li key={m.slug}>
                          <Link
                            href={`/connectors/setup/${m.slug}`}
                            className="flex items-center gap-2.5 rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-[13px] text-[var(--text)] hover:border-[var(--border-strong)]"
                          >
                            <ConnectorLogo icon={m.icon} name={m.name} small />
                            <span className="min-w-0 flex-1 truncate">
                              <span className="font-medium">{m.name}</span>
                              <span className="text-[var(--text-3)]">
                                {' '}
                                · {t('catalogMatch.tools', { count: m.toolCount })}
                              </span>
                            </span>
                            <span className="shrink-0 text-xs font-medium text-[var(--t-info-fg)]">
                              {t('catalogMatch.setUp')}
                            </span>
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {selectedType === 'MCP' && (
                  <p className="mt-1 text-xs text-[var(--text-3)]">
                    {t.rich('mcpUrlHint', {
                      example: '/api/v2/databases/db/schemas/public/mcp-servers/srv',
                      fallback: '/mcp',
                      mono: (chunks) => <span className="font-mono">{chunks}</span>,
                    })}
                  </p>
                )}
              </div>

              {selectedType === 'ODATA' && (
                <div className="space-y-3">
                  <label className="flex items-start gap-2 text-[13px] text-[var(--text)]">
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={odataSap}
                      onChange={(e) => setOdataSap(e.target.checked)}
                    />
                    <span>
                      SAP Gateway (S/4HANA, ECC, BW)
                      <span className="block text-[11.5px] text-[var(--text-3)]">
                        {t('odata.sapHint')}
                      </span>
                    </span>
                  </label>
                  {odataSap && (
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className={labelClass}>{t('odata.sapClient')}</label>
                        <input
                          type="text"
                          value={odataSapClient}
                          onChange={(e) => setOdataSapClient(e.target.value)}
                          placeholder={t('odata.sapClientPlaceholder')}
                          maxLength={3}
                          className={cn(inputClass, 'font-mono')}
                        />
                      </div>
                      <div>
                        <label className={labelClass}>{t('odata.sapLanguage')}</label>
                        <input
                          type="text"
                          value={odataSapLanguage}
                          onChange={(e) => setOdataSapLanguage(e.target.value)}
                          placeholder="EN"
                          maxLength={2}
                          className={cn(inputClass, 'font-mono')}
                        />
                      </div>
                    </div>
                  )}
                  <p className="text-[11.5px] text-[var(--text-3)]">
                    {t('odata.toolsHint')}
                  </p>
                </div>
              )}

              {usesCaCertificate && (
                <CaCertificateField
                  value={caCertificate}
                  onChange={(v) => {
                    setCaCertificate(v);
                    setCaProblem(null);
                  }}
                  problem={caProblem}
                />
              )}

              {selectedType === 'DATABASE' && (
                <div>
                  <label className={labelClass}>{t('database.accessMode')}</label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setDbReadOnly(true)}
                      className={cn(
                        'rounded-[9px] px-[13px] py-[7px] text-[13px] font-semibold transition-all',
                        dbReadOnly
                          ? 'bg-[var(--brand)] text-[var(--primary-foreground)]'
                          : 'border border-[var(--border)] text-[var(--text-2)] hover:border-[var(--border-strong)]'
                      )}
                    >
                      {t('database.readOnly')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setDbReadOnly(false)}
                      className={cn(
                        'rounded-[9px] px-[13px] py-[7px] text-[13px] font-semibold transition-all',
                        !dbReadOnly
                          ? 'bg-[var(--brand)] text-[var(--primary-foreground)]'
                          : 'border border-[var(--border)] text-[var(--text-2)] hover:border-[var(--border-strong)]'
                      )}
                    >
                      {t('database.readWrite')}
                    </button>
                  </div>
                  <p className="mt-2 text-[11.5px] text-[var(--text-3)]">
                    {dbReadOnly
                      ? t('database.readOnlyHint')
                      : t('database.readWriteHint')}
                  </p>
                </div>
              )}

              {(selectedType === 'REST' || selectedType === 'SOAP' || selectedType === 'GRAPHQL') && (
                <div>
                  <label className={labelClass}>
                    {selectedType === 'REST'
                      ? t('spec.openapi')
                      : selectedType === 'GRAPHQL'
                        ? t('spec.graphql')
                        : t('spec.wsdl')}
                  </label>
                  <input
                    type="text"
                    value={specUrl}
                    onChange={(e) => setSpecUrl(e.target.value)}
                    placeholder={
                      selectedType === 'REST'
                        ? 'https://api.example.com/openapi.json'
                        : selectedType === 'GRAPHQL'
                          ? 'https://api.example.com/graphql'
                          : 'https://service.example.com?wsdl'
                    }
                    className={cn(inputClass, 'font-mono text-[13px]')}
                  />
                  <p className="mt-1.5 text-[11.5px] text-[var(--text-3)]">
                    {t('spec.hint')}
                  </p>
                </div>
              )}

              {selectedType === 'GRPC' ? (
                <>
                  <GrpcSourceFields value={grpcSource} onChange={setGrpcSource} allowLater />
                  <GrpcTlsFields value={grpcTls} onChange={setGrpcTls} />
                </>
              ) : (
              <>
              <div>
                <label className={labelClass}>{t('auth.label')}</label>
                <AppSelect
                  value={authType}
                  onValueChange={setAuthType}
                  className={inputClass}
                  options={[
                    { value: 'NONE', label: t('auth.none') },
                    { value: 'API_KEY', label: t('auth.apiKey') },
                    { value: 'BEARER_TOKEN', label: 'Bearer Token' },
                    { value: 'BASIC_AUTH', label: 'Basic Auth' },
                    // A SOAP header: implemented by the SOAP engine only.
                    ...(selectedType === 'SOAP'
                      ? [{ value: 'WS_SECURITY', label: 'WS-Security (UsernameToken)' }]
                      : []),
                    { value: 'OAUTH2', label: 'OAuth 2.0' },
                    { value: 'LOGIN_TOKEN', label: t('auth.loginToken') },
                  ]}
                />
              </div>

              {selectedType === 'MCP' && authType === 'OAUTH2' && (
                <div className="rounded-[9px] border border-[var(--t-info-fg)]/20 bg-[var(--t-info-bg)] p-3 text-sm text-[var(--t-info-fg)]">
                  {t('oauth.mcpHint')}
                </div>
              )}

              {authType === 'OAUTH2' && selectedType !== 'MCP' && (
                <div className="flex flex-col gap-3">
                  <div>
                    <label htmlFor="oauth-grant" className={labelClass}>{t('oauth.grant')}</label>
                    <select
                      id="oauth-grant"
                      value={oauthGrant}
                      onChange={(e) => {
                        const grant = e.target.value as OAuthGrant;
                        setOauthGrant(grant);
                        // Each grant's own default for how the client reaches the token URL.
                        setOauthTokenAuthMethod(isMachineGrant(grant) ? 'client_secret_basic' : 'client_secret_post');
                      }}
                      className={inputClass}
                    >
                      <option value="authorization_code">{t('oauth.grantCode')}</option>
                      <option value="client_credentials">{t('oauth.grantClient')}</option>
                      <option value="password">{t('oauth.grantPassword')}</option>
                    </select>
                    {oauthGrant === 'password' && (
                      <p className="mt-1 text-xs text-[var(--text-3)]">
                        {t('oauth.passwordHint')}
                      </p>
                    )}
                  </div>
                  {oauthGrant === 'password' && (
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label htmlFor="oauth-username" className={labelClass}>{t('fields.username')}</label>
                        <input id="oauth-username" type="text" autoComplete="off" value={oauthUsername} onChange={(e) => setOauthUsername(e.target.value)} className={cn(inputClass, 'font-mono text-[13px]')} />
                      </div>
                      <div>
                        <label htmlFor="oauth-password" className={labelClass}>{t('fields.password')}</label>
                        <input id="oauth-password" type="password" autoComplete="new-password" value={oauthPassword} onChange={(e) => setOauthPassword(e.target.value)} className={cn(inputClass, 'font-mono text-[13px]')} />
                      </div>
                    </div>
                  )}
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelClass}>Client ID</label>
                      <input type="text" value={oauthClientId} onChange={(e) => setOauthClientId(e.target.value)} placeholder="your-client-id" className={cn(inputClass, 'font-mono text-[13px]')} />
                    </div>
                    <div>
                      <label className={labelClass}>Client Secret</label>
                      <input type="password" value={oauthClientSecret} onChange={(e) => setOauthClientSecret(e.target.value)} placeholder={t('fields.optional')} className={cn(inputClass, 'font-mono text-[13px]')} />
                    </div>
                  </div>
                  {!isMachineGrant(oauthGrant) && (
                    <div>
                      <label className={labelClass}>{t('oauth.authorizationUrl')}</label>
                      <input type="text" value={oauthAuthUrl} onChange={(e) => setOauthAuthUrl(e.target.value)} placeholder="https://provider.com/oauth/authorize" className={cn(inputClass, 'font-mono text-[13px]')} />
                    </div>
                  )}
                  <div>
                    <label className={labelClass}>Token URL</label>
                    <input type="text" value={oauthTokenUrl} onChange={(e) => setOauthTokenUrl(e.target.value)} placeholder="https://provider.com/oauth/token" className={cn(inputClass, 'font-mono text-[13px]')} />
                  </div>
                  <div>
                    <label className={labelClass}>Scopes</label>
                    <input type="text" value={oauthScopes} onChange={(e) => setOauthScopes(e.target.value)} placeholder={t('oauth.scopesPlaceholder')} className={cn(inputClass, 'font-mono text-[13px]')} />
                  </div>
                  <div>
                    <label className={labelClass}>{t('oauth.tokenAuth')}</label>
                    <select
                      value={oauthTokenAuthMethod}
                      onChange={(e) => setOauthTokenAuthMethod(e.target.value)}
                      className={inputClass}
                    >
                      <option value="client_secret_post">
                        {isMachineGrant(oauthGrant) ? t('oauth.secretInBody') : t('oauth.secretInBodyDefault')}
                      </option>
                      <option value="client_secret_basic">
                        {isMachineGrant(oauthGrant) ? t('oauth.basicHeaderDefault') : t('oauth.basicHeader')}
                      </option>
                    </select>
                    <p className="mt-1 text-xs text-[var(--text-3)]">
                      {isMachineGrant(oauthGrant)
                        ? t('oauth.tokenAuthMachineHint')
                        : t('oauth.tokenAuthHint')}
                    </p>
                  </div>
                  {isMachineGrant(oauthGrant) ? (
                  <div className="rounded-[9px] border border-[var(--t-info-fg)]/20 bg-[var(--t-info-bg)] p-3 text-sm text-[var(--t-info-fg)]">
                    <p>{t('oauth.machineHint')}</p>
                  </div>
                  ) : (
                  <div className="rounded-[9px] border border-[var(--t-info-fg)]/20 bg-[var(--t-info-bg)] p-3 text-sm text-[var(--t-info-fg)]">
                    <p>{t('oauth.redirectHint')}</p>
                    <p className="mt-1.5 text-xs opacity-90">
                      {t.rich('oauth.callback', { b: (chunks) => <strong>{chunks}</strong> })}{' '}
                      <code className="rounded bg-[var(--surface-2)] px-1 py-0.5 font-mono">{oauthRedirectUri ?? '…'}</code>
                    </p>
                  </div>
                  )}
                </div>
              )}

              {authType === 'API_KEY' && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={labelClass}>{t('apiKey.header')}</label>
                    <input type="text" value={authKey} onChange={(e) => setAuthKey(e.target.value)} placeholder="X-API-Key" className={cn(inputClass, 'font-mono text-[13px]')} />
                    {authKey && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(authKey) && (
                      <p className="mt-1 text-[12px]" style={{ color: 'var(--danger)' }}>
                        {t('apiKey.headerInvalid')}
                      </p>
                    )}
                  </div>
                  <div>
                    <label className={labelClass}>{t('apiKey.key')}</label>
                    <input type="password" value={authValue} onChange={(e) => setAuthValue(e.target.value)} placeholder="sk-..." className={cn(inputClass, 'font-mono text-[13px]')} />
                  </div>
                </div>
              )}
              {authType === 'BEARER_TOKEN' && (
                <div>
                  <label className={labelClass}>Bearer Token</label>
                  <input type="password" value={authValue} onChange={(e) => setAuthValue(e.target.value)} placeholder="eyJ..." className={cn(inputClass, 'font-mono text-[13px]')} />
                </div>
              )}
              {authType === 'BASIC_AUTH' && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={labelClass}>{t('fields.username')}</label>
                    <input type="text" value={authKey} onChange={(e) => setAuthKey(e.target.value)} className={inputClass} />
                  </div>
                  <div>
                    <label className={labelClass}>{t('fields.password')}</label>
                    <input type="password" value={authValue} onChange={(e) => setAuthValue(e.target.value)} className={inputClass} />
                  </div>
                </div>
              )}
              {authType === 'WS_SECURITY' && (
                <div className="flex flex-col gap-3">
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelClass}>{t('fields.username')}</label>
                      <input type="text" value={authKey} onChange={(e) => setAuthKey(e.target.value)} className={inputClass} />
                    </div>
                    <div>
                      <label className={labelClass}>{t('fields.password')}</label>
                      <input type="password" value={authValue} onChange={(e) => setAuthValue(e.target.value)} className={inputClass} />
                    </div>
                  </div>
                  <div>
                    <label className={labelClass}>{t('wsSecurity.passwordType')}</label>
                    <AppSelect
                      value={wsPasswordType}
                      onValueChange={setWsPasswordType}
                      className={inputClass}
                      options={[
                        { value: 'PasswordText', label: t('wsSecurity.passwordTextDefault') },
                        { value: 'PasswordDigest', label: 'PasswordDigest' },
                      ]}
                    />
                    <p className="mt-1.5 text-[11.5px] text-[var(--text-3)]">
                      {t('wsSecurity.hint')}
                    </p>
                  </div>
                </div>
              )}
              {authType === 'LOGIN_TOKEN' && (
                <div className="flex flex-col gap-3">
                  <div className="rounded-[9px] border border-[var(--t-info-fg)]/20 bg-[var(--t-info-bg)] p-3 text-[12.5px] text-[var(--t-info-fg)]">
                    {t('loginToken.intro')}
                  </div>
                  <div>
                    <label className={labelClass}>{t('loginToken.url')}</label>
                    <input type="text" value={ltLoginUrl} onChange={(e) => setLtLoginUrl(e.target.value)} placeholder="https://api.hrworks.de/v2/authentication" className={cn(inputClass, 'font-mono text-[13px]')} />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelClass}>{t('loginToken.username')}</label>
                      <input type="text" value={ltUsername} onChange={(e) => setLtUsername(e.target.value)} placeholder={t('loginToken.usernamePlaceholder')} className={cn(inputClass, 'font-mono text-[13px]')} />
                    </div>
                    <div>
                      <label className={labelClass}>{t('loginToken.password')}</label>
                      <input type="password" value={ltPassword} onChange={(e) => setLtPassword(e.target.value)} placeholder={t('loginToken.passwordPlaceholder')} className={cn(inputClass, 'font-mono text-[13px]')} />
                    </div>
                    <p className="col-span-2 -mt-1 text-[11.5px] text-[var(--text-3)]">
                      {t.rich('loginToken.credentialsHint', {
                        user: '${username}',
                        pass: '${password}',
                        code: (chunks) => <code>{chunks}</code>,
                      })}
                    </p>
                  </div>
                  <div>
                    <label className={labelClass}>{t('loginToken.body')}</label>
                    <textarea value={ltLoginBody} onChange={(e) => setLtLoginBody(e.target.value)} rows={4} className={cn(inputClass, 'h-auto py-2 font-mono text-[13px]')} />
                    <p className="mt-1.5 text-[11.5px] text-[var(--text-3)]">
                      {t.rich('loginToken.bodyHint', {
                        user: '${username}',
                        pass: '${password}',
                        example: '{ "accessKey": "${username}", "secretAccessKey": "${password}" }',
                        code: (chunks) => <code>{chunks}</code>,
                      })}
                    </p>
                  </div>
                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className={labelClass}>{t('loginToken.method')}</label>
                      <AppSelect
                        value={ltMethod}
                        onValueChange={setLtMethod}
                        className={inputClass}
                        options={[{ value: 'POST', label: 'POST' }, { value: 'GET', label: 'GET' }]}
                      />
                    </div>
                    <div>
                      <label className={labelClass}>{t('loginToken.tokenPath')}</label>
                      <input type="text" value={ltTokenPath} onChange={(e) => setLtTokenPath(e.target.value)} placeholder={t('loginToken.tokenPathPlaceholder')} className={cn(inputClass, 'font-mono text-[13px]')} />
                    </div>
                    <div>
                      <label className={labelClass}>{t('loginToken.ttl')}</label>
                      <input type="number" value={ltTtl} onChange={(e) => setLtTtl(e.target.value)} placeholder="900" className={cn(inputClass, 'font-mono text-[13px]')} />
                    </div>
                    <p className="col-span-3 -mt-1 text-[11.5px] text-[var(--text-3)]">{t('loginToken.tokenPathHint')}</p>
                  </div>
                  <HeadersEditor
                    rows={ltHeaderRows}
                    onChange={setLtHeaderRows}
                    label={t('loginToken.loginHeaders')}
                    hint={t('loginToken.loginHeadersHint', { variable: '{{API_KEY}}', pass: '${password}' })}
                  />
                  <label className="flex items-center gap-2 text-[12.5px] text-[var(--text-2)]">
                    <input type="checkbox" checked={ltRefreshOn401} onChange={(e) => setLtRefreshOn401(e.target.checked)} />
                    {t('loginToken.refreshOn401')}
                  </label>
                </div>
              )}

              </>
              )}
              {selectedType !== 'DATABASE' && selectedType !== 'MCP' && (
                <HeadersEditor
                  rows={headerRows}
                  onChange={setHeaderRows}
                  label={selectedType === 'GRPC' ? tg('metadata') : undefined}
                  hint={selectedType === 'GRPC' ? tg('metadataHint', { variable: '{{TOKEN}}' }) : undefined}
                />
              )}
              </>
              )}

              <div className="flex gap-[10px] pt-1">
                <button
                  type="submit"
                  disabled={loading}
                  className="h-10 rounded-[9px] bg-[var(--brand)] px-[18px] text-[13px] font-semibold text-[var(--primary-foreground)] hover:bg-[var(--brand-strong)] disabled:opacity-50"
                >
                  {loading ? t('creating') : t('create')}
                </button>
                <button
                  type="button"
                  onClick={handleTest}
                  disabled={loading || (selectedType === 'EMAIL' ? !emailForm.imapHost.trim() : !baseUrl)}
                  className="h-10 rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-4 text-[13px] font-medium text-[var(--text-2)] hover:border-[var(--border-strong)] disabled:opacity-50"
                >
                  {t('testConnection')}
                </button>
              </div>
            </form>
          </Card>
        )}
      </div>

      {/* MCP Server Assignment Modal */}
      {createdConnector && token && (
        <McpAssignModal
          connectorId={createdConnector.id}
          connectorName={createdConnector.name}
          token={token}
          onDone={(mcpServerId) => {
            setCreatedConnector(null);
            if (mcpServerId) {
              router.push(`/mcp-server/${mcpServerId}`);
            } else {
              router.push(`/connectors/${createdConnector.id}`);
            }
          }}
          onClose={() => {
            setCreatedConnector(null);
            router.push(`/connectors/${createdConnector.id}`);
          }}
        />
      )}
    </AppShell>
  );
}

/* Connector type SVG icons */
function RestIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 7c0-1.1.9-2 2-2h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7z" />
      <path d="M9 12h6" />
      <path d="M12 9v6" />
    </svg>
  );
}
function SoapIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m18 16 4-4-4-4" />
      <path d="m6 8-4 4 4 4" />
      <path d="m14.5 4-5 16" />
    </svg>
  );
}
function GraphqlIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polygon points="12 2 22 8.5 22 15.5 12 22 2 15.5 2 8.5" />
      <line x1="12" y1="22" x2="12" y2="15.5" />
      <polyline points="22 8.5 12 15.5 2 8.5" />
    </svg>
  );
}
function McpIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="6" width="8" height="8" rx="1" />
      <rect x="14" y="6" width="8" height="8" rx="1" />
      <path d="M10 10h4" />
    </svg>
  );
}
function ODataIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="7" cy="12" r="4" />
      <path d="M14 7h7M14 12h7M14 17h7" />
    </svg>
  );
}
function MailIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="m22 7-10 6L2 7" />
    </svg>
  );
}
function DatabaseIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <ellipse cx="12" cy="5" rx="9" ry="3" />
      <path d="M3 5v14c0 1.66 4.03 3 9 3s9-1.34 9-3V5" />
      <path d="M3 12c0 1.66 4.03 3 9 3s9-1.34 9-3" />
    </svg>
  );
}
function StoreIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m2 7 4.41-4.41A2 2 0 0 1 7.83 2h8.34a2 2 0 0 1 1.42.59L22 7" />
      <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
      <path d="M15 22v-4a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v4" />
      <path d="M2 7h20" />
      <path d="M22 7v3a2 2 0 0 1-2 2a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 16 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 12 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 8 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 4 12a2 2 0 0 1-2-2V7" />
    </svg>
  );
}
function ArrowRightIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </svg>
  );
}

function FolderSearchIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M10.7 20H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H20a2 2 0 0 1 2 2v4.1" />
      <circle cx="17" cy="17" r="3" />
      <path d="m21 21-1.9-1.9" />
    </svg>
  );
}
