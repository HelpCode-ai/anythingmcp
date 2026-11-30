'use client';

import { useCallback, useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useLocale, useTranslations } from 'next-intl';
import {
  connectors,
  type ConnectedUser,
  type CredentialScope,
  type MyConnectorCredential,
} from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { cn } from '@/lib/utils';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { StatusPill } from '@/components/ui/badge';

const inputClass =
  'w-full border border-[var(--border)] rounded-[9px] px-3 py-2 text-sm bg-[var(--surface)] focus:outline-none focus:border-[var(--border-strong)]';

/**
 * Who signs in for a connector: one shared credential, or every user with
 * their own (Enterprise). With per-user sign-in each call carries the
 * caller's own credential, so the provider's own permissions decide what each
 * user sees; a user who has not connected gets an error with a link here,
 * never someone else's data.
 *
 * Two ways for a user to connect: an OAuth2 connector sends them to the
 * provider's sign-in; a connector with an API key, a token or a login asks
 * them for their own values of some of its variables (per-user values, when
 * the server offers them). The owner or an admin switches the mode and sees
 * who has connected, never a value; every member connects their own account.
 * Enterprise is checked by the server, which answers 403 without it; without
 * it a shared connector shows no card at all, as before this feature.
 */
export function UserCredentialsCard({
  connectorId,
  credentialScope,
  canManage,
  isMcp,
  oauthCapable = true,
  variableNames = [],
  secretNames = [],
  onScopeChanged,
}: {
  connectorId: string;
  credentialScope: CredentialScope;
  canManage: boolean;
  isMcp: boolean;
  /** An OAuth2 connector users authorize in the browser. False: per-user values are the only way. */
  oauthCapable?: boolean;
  /** The connector's variables, offered when an admin switches to per-user values. */
  variableNames?: string[];
  /** The ones holding a secret: ticked by default in that choice. */
  secretNames?: string[];
  onScopeChanged: () => void;
}) {
  const { token } = useAuth();
  const t = useTranslations('userCredentials');
  const locale = useLocale();
  const [mine, setMine] = useState<MyConnectorCredential | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // The mode change waiting for confirmation: it signs people out either way.
  const [pendingScope, setPendingScope] = useState<CredentialScope | null>(null);
  // Per-user values: the admin's choice in the switch dialog.
  const [chosen, setChosen] = useState<string[]>([]);
  const [fallback, setFallback] = useState(false);
  // Per-user values: what the user is typing. Never filled from the server.
  const [values, setValues] = useState<Record<string, string>>({});
  const [users, setUsers] = useState<ConnectedUser[] | null>(null);
  const perUser = credentialScope === 'USER';
  const variablesMode = perUser && mine?.mode === 'variables';

  const loadMine = useCallback(() => {
    if (!token) return;
    connectors
      .getMyCredential(connectorId, token)
      .then(setMine)
      .catch(() => setMine(null));
  }, [token, connectorId]);

  const loadUsers = useCallback(() => {
    if (!token || !canManage || !perUser) return;
    connectors
      .listUserCredentials(connectorId, token)
      .then((r) => setUsers(r.users))
      .catch(() => setUsers(null));
  }, [token, connectorId, canManage, perUser]);

  // Read again after the mode changes: switching back to shared signs everyone out.
  useEffect(() => loadMine(), [loadMine, credentialScope]);
  useEffect(() => loadUsers(), [loadUsers]);

  const offerVariables = !oauthCapable && !!mine?.variablesEnabled && variableNames.length > 0;

  const openSwitch = (scope: CredentialScope) => {
    if (scope === 'USER' && !oauthCapable) {
      const secrets = variableNames.filter((n) => secretNames.includes(n));
      setChosen(secrets.length > 0 ? secrets : variableNames.slice(0, 1));
      setFallback(false);
    }
    setPendingScope(scope);
  };

  const switchScope = async () => {
    if (!token || !pendingScope) return;
    setBusy(true);
    setError('');
    try {
      if (pendingScope === 'USER' && !oauthCapable) {
        await connectors.setCredentialScope(connectorId, 'USER', token, {
          userVariables: chosen,
          sharedFallback: fallback,
        });
      } else {
        await connectors.setCredentialScope(connectorId, pendingScope, token);
      }
      setPendingScope(null);
      onScopeChanged();
    } catch (err: any) {
      setPendingScope(null);
      setError(err?.message || t('scopeError'));
    } finally {
      setBusy(false);
    }
  };

  const toggleFallback = async () => {
    if (!token || !mine?.variables) return;
    setBusy(true);
    setError('');
    try {
      await connectors.setCredentialScope(connectorId, 'USER', token, {
        userVariables: mine.variables.map((v) => v.name),
        sharedFallback: !mine.sharedFallback,
      });
      loadMine();
      onScopeChanged();
    } catch (err: any) {
      setError(err?.message || t('scopeError'));
    } finally {
      setBusy(false);
    }
  };

  const connect = async () => {
    if (!token) return;
    setBusy(true);
    setError('');
    try {
      const result = await connectors.oauthAuthorize(connectorId, token);
      if (result.authorizationUrl) {
        window.location.href = result.authorizationUrl;
        return;
      }
      if (result.error) setError(result.error);
    } catch (err: any) {
      setError(err?.message || t('connectError'));
    }
    setBusy(false);
  };

  const saveValues = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || !mine?.variables) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const status = await connectors.setMyCredential(connectorId, values, token);
      setValues({});
      setMine({ ...mine, ...status });
      setNotice(t('variables.saved'));
      loadUsers();
    } catch (err: any) {
      setError(err?.message || t('variables.saveError'));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!token) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await connectors.disconnectMyCredential(connectorId, token);
      loadMine();
      loadUsers();
    } catch (err: any) {
      setError(err?.message || t('disconnectError'));
    } finally {
      setBusy(false);
    }
  };

  // A shared connector of a workspace without Enterprise (or still loading),
  // or one with nothing to offer here: the page stays as it was.
  if (!perUser && !mine?.available) return null;
  if (!perUser && !oauthCapable && !(canManage && offerVariables)) return null;

  const allFilled = (mine?.variables ?? []).every((v) => (values[v.name] ?? '').trim() !== '');

  return (
    <Card className="p-[22px]">
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold mb-1 flex items-center gap-2">
            {t('title')}
            <StatusPill tone={perUser ? 'purple' : 'neutral'}>{perUser ? t('perUser') : t('shared')}</StatusPill>
          </h3>
          <p className="text-sm text-[var(--text-3)] max-w-prose">
            {perUser
              ? variablesMode
                ? t('variables.perUserBody')
                : t('perUserBody', { target: isMcp ? 'mcp' : 'provider' })
              : oauthCapable
                ? t('sharedBody')
                : t('variables.sharedBody')}
          </p>
        </div>
        {canManage && (
          <Button
            variant="secondary"
            size="md"
            onClick={() => openSwitch(perUser ? 'SHARED' : 'USER')}
            disabled={busy}
          >
            {perUser ? t('switchToShared') : oauthCapable ? t('switchToUser') : t('variables.switchToUser')}
          </Button>
        )}
      </div>

      {perUser && !variablesMode && (oauthCapable || mine) && (
        <div className="mt-4 flex items-center gap-3 flex-wrap">
          {mine?.connected ? (
            <>
              {mine.authStatus === 'needs_reauth' ? (
                <StatusPill tone="danger" dot="var(--danger)" title={mine.authStatusMessage ?? undefined}>
                  {t('expired')}
                </StatusPill>
              ) : (
                <StatusPill tone="success" dot="var(--success)">
                  {mine.authorizedAt
                    ? t('connectedSince', { date: new Date(mine.authorizedAt).toLocaleDateString(locale) })
                    : t('connected')}
                </StatusPill>
              )}
              <Button variant="primary" size="md" onClick={connect} disabled={busy}>
                {busy ? t('redirecting') : t('signInAgain')}
              </Button>
              <Button variant="outlineDanger" size="md" onClick={disconnect} disabled={busy}>
                {t('disconnect')}
              </Button>
            </>
          ) : (
            <Button variant="primary" size="lg" onClick={connect} disabled={busy}>
              {busy ? t('redirecting') : t('connect')}
            </Button>
          )}
        </div>
      )}

      {variablesMode && mine && (
        <div className="mt-4 space-y-3" data-testid="own-values">
          <div className="flex items-center gap-3 flex-wrap">
            {mine.connected ? (
              <StatusPill tone="success" dot="var(--success)">
                {mine.authorizedAt
                  ? t('variables.savedSince', { date: new Date(mine.authorizedAt).toLocaleDateString(locale) })
                  : t('variables.savedStatus')}
              </StatusPill>
            ) : (
              <StatusPill tone="neutral">{t('variables.notSaved')}</StatusPill>
            )}
            {mine.sharedFallback && (
              <StatusPill tone="neutral" title={t('variables.fallbackOnHint')}>
                {t('variables.fallbackOn')}
              </StatusPill>
            )}
          </div>
          {mine.variablesEnabled === false ? (
            <p className="text-sm text-[var(--text-3)]">{t('variables.disabled')}</p>
          ) : (
            <form onSubmit={saveValues} autoComplete="off" className="space-y-3 max-w-md">
              {(mine.variables ?? []).map((field) => (
                <div key={field.name}>
                  <label htmlFor={`own-${field.name}`} className="block text-xs font-medium mb-1">
                    {field.label}
                  </label>
                  <input
                    id={`own-${field.name}`}
                    type={field.secret ? 'password' : 'text'}
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={8192}
                    value={values[field.name] ?? ''}
                    onChange={(e) => setValues((prev) => ({ ...prev, [field.name]: e.target.value }))}
                    placeholder={mine.connected ? t('variables.keepPlaceholder') : field.example ?? ''}
                    className={inputClass}
                  />
                  {field.help && <p className="mt-1 text-xs text-[var(--text-3)]">{field.help}</p>}
                </div>
              ))}
              <div className="flex items-center gap-3 flex-wrap">
                <Button type="submit" variant="primary" size="md" disabled={busy || !allFilled}>
                  {busy ? t('variables.checking') : mine.connected ? t('variables.replace') : t('variables.save')}
                </Button>
                {mine.connected && (
                  <Button type="button" variant="outlineDanger" size="md" onClick={disconnect} disabled={busy}>
                    {t('variables.remove')}
                  </Button>
                )}
              </div>
              <p className="text-xs text-[var(--text-3)] max-w-prose">{t('variables.storageNote')}</p>
            </form>
          )}
        </div>
      )}

      {perUser && canManage && (
        <div className="mt-5 border-t border-[var(--border)] pt-4">
          <div className="flex items-center justify-between gap-3 flex-wrap mb-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-[var(--text-3)]">
              {t('users.title', { count: users?.length ?? 0 })}
            </h4>
            {variablesMode && (
              <Button variant="ghost" size="sm" onClick={toggleFallback} disabled={busy}>
                {mine?.sharedFallback ? t('variables.fallbackTurnOff') : t('variables.fallbackTurnOn')}
              </Button>
            )}
          </div>
          {users && users.length > 0 ? (
            <ul className="text-sm divide-y divide-[var(--border)]" data-testid="connected-users">
              {users.map((u) => (
                <li key={u.userId} className="py-1.5 flex items-center justify-between gap-3">
                  <span className="truncate">{u.name ? `${u.name} · ${u.email}` : u.email}</span>
                  <span className="text-xs text-[var(--text-3)] whitespace-nowrap">
                    {!u.complete
                      ? t('users.incomplete')
                      : u.authStatus === 'needs_reauth'
                        ? t('expired')
                        : t('users.since', { date: new Date(u.updatedAt).toLocaleDateString(locale) })}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-[var(--text-3)]">{t('users.none')}</p>
          )}
          <p className="mt-2 text-xs text-[var(--text-3)]">{t('users.note')}</p>
        </div>
      )}

      {notice && <p role="status" className="mt-3 text-sm text-[var(--success)]">{notice}</p>}
      {error && <p role="alert" className="mt-3 text-sm text-[var(--danger)]">{error}</p>}

      <Dialog.Root open={!!pendingScope} onOpenChange={(open) => { if (!open && !busy) setPendingScope(null); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[85dvh] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[14px] border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--shadow)]">
            <Dialog.Title className="mb-2 text-lg font-semibold text-[var(--text)]">
              {pendingScope === 'USER'
                ? oauthCapable
                  ? t('dialog.titleUser')
                  : t('variables.dialogTitle')
                : t('dialog.titleShared')}
            </Dialog.Title>
            <Dialog.Description className="mb-4 text-sm text-[var(--text-3)]">
              {pendingScope === 'USER'
                ? oauthCapable
                  ? t('dialog.bodyUser')
                  : t('variables.dialogBody')
                : t('dialog.bodyShared')}
            </Dialog.Description>
            {pendingScope === 'USER' && !oauthCapable && (
              <div className="mb-5 space-y-3">
                <fieldset>
                  <legend className="text-xs font-medium mb-1.5">{t('variables.dialogWhich')}</legend>
                  <div className="space-y-1">
                    {variableNames.map((name) => (
                      <label key={name} className="flex items-center gap-2 text-sm font-mono">
                        <input
                          type="checkbox"
                          checked={chosen.includes(name)}
                          onChange={(e) =>
                            setChosen((prev) => (e.target.checked ? [...prev, name] : prev.filter((n) => n !== name)))
                          }
                        />
                        {name}
                      </label>
                    ))}
                  </div>
                </fieldset>
                <label className="flex items-start gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={fallback}
                    onChange={(e) => setFallback(e.target.checked)}
                  />
                  <span>
                    {t('variables.dialogFallback')}
                    <span className="block text-xs text-[var(--text-3)]">{t('variables.dialogFallbackHint')}</span>
                  </span>
                </label>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <Dialog.Close className={cn(buttonVariants({ variant: 'secondary', size: 'md' }))} disabled={busy}>
                {t('dialog.cancel')}
              </Dialog.Close>
              <Button
                variant="primary"
                size="md"
                onClick={switchScope}
                disabled={busy || (pendingScope === 'USER' && !oauthCapable && chosen.length === 0)}
              >
                {busy ? t('dialog.saving') : t('dialog.switch')}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </Card>
  );
}
