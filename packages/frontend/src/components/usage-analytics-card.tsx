'use client';

import { useEffect, useId, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useAuth } from '@/lib/auth-context';
import { usageAnalytics, type UsageAnalyticsConnector, type UsageAnalyticsSettings, type UsageSplit } from '@/lib/api';
import { useScrollToHash } from '@/lib/use-scroll-to-hash';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

const linkClass =
  'inline-flex h-9 items-center rounded-[9px] border border-[var(--border)] px-3.5 text-[13px] font-semibold text-[var(--text-2)] hover:text-[var(--text)]';

/**
 * The switches of usage reports and the built-in connector that serves them
 * (#2249). For administrators: the API refuses anyone else.
 */
export function UsageAnalyticsCard() {
  const { token } = useAuth();
  const t = useTranslations('analytics.usageConnector');
  const [settings, setSettings] = useState<UsageAnalyticsSettings | null>(null);
  const [connector, setConnector] = useState<UsageAnalyticsConnector | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<'addedNow' | 'takenOver' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    Promise.all([usageAnalytics.settings(token), usageAnalytics.connector(token)])
      .then(([s, c]) => {
        if (cancelled) return;
        setConnector(c.connector ?? null);
        setSettings(s);
      })
      .catch(() => { if (!cancelled) setError(t('loadFailed')); });
    return () => { cancelled = true; };
  }, [token, t]);

  useScrollToHash('usage-reports-title', settings !== null);

  const run = async (action: (token: string) => Promise<void>, fallback: string) => {
    if (!token) return;
    setBusy(true);
    setError(null);
    try {
      await action(token);
    } catch (e) {
      setError((e as Error).message || fallback);
    } finally {
      setBusy(false);
    }
  };

  const save = (next: { enabled: boolean; names: boolean; split?: UsageSplit }) =>
    run(async (tk) => {
      setSettings(await usageAnalytics.saveSettings(tk, next));
      setDone(null);
      // Switching the feature also pauses or resumes the connector.
      setConnector((await usageAnalytics.connector(tk)).connector ?? null);
    }, t('saveFailed'));

  const add = () =>
    run(async (tk) => {
      const takeOver = !!connector;
      setConnector(await usageAnalytics.addConnector(tk));
      setDone(takeOver ? 'takenOver' : 'addedNow');
    }, t('addFailed'));

  const status = !connector
    ? null
    : connector.needsOwner
      ? t('needsOwner')
      : done
        ? t(done)
        : connector.isActive
          ? t('added')
          : t('paused');

  return (
    <Card className="p-5" role="region" aria-labelledby="usage-reports-title">
      <h2 id="usage-reports-title" className="text-sm font-semibold">{t('cardTitle')}</h2>
      {error && <p role="alert" className="mt-3 text-[13px] text-[var(--danger)]">{error}</p>}
      {settings && (
        <div className="mt-3 flex flex-col gap-4">
          {!settings.enabled && <p className="max-w-[80ch] text-[13px] text-[var(--text)]">{t('offNote')}</p>}
          <SwitchRow
            label={t('enabledLabel')}
            hint={t('enabledHint')}
            checked={settings.enabled}
            disabled={busy}
            onToggle={() => save({ enabled: !settings.enabled, names: false })}
          />
          <SwitchRow
            label={t('namesLabel')}
            hint={t('namesHint')}
            checked={settings.names}
            disabled={busy || !settings.enabled}
            onToggle={() => save({ enabled: true, names: !settings.names })}
          />
          {settings.enabled && (
            <fieldset disabled={busy}>
              <legend className="text-[13px] font-medium text-[var(--text)]">{t('splitLabel')}</legend>
              <p className="mt-0.5 max-w-[80ch] text-xs text-[var(--text-2)]">
                {t.rich('splitHint', { link: (chunks) => <Link href="/settings/users#usage-groups-title" className="font-medium text-[var(--brand)] hover:underline">{chunks}</Link> })}
              </p>
              {settings.split === null && <p role="alert" className="mt-2 max-w-[80ch] text-[13px] text-[var(--danger)]">{t('splitUnknown')}</p>}
              <div className="mt-2 flex flex-wrap gap-4">
                {(['role', 'group'] as const).map((split) => (
                  <label key={split} className="flex items-center gap-2 text-[13px] text-[var(--text)]">
                    <input
                      type="radio"
                      name="usage-split"
                      checked={settings.split === split}
                      onChange={() => save({ enabled: true, names: settings.names, split })}
                    />
                    {t(`splits.${split}`)}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <p className="max-w-[80ch] text-xs text-[var(--text-3)]">{t('privacy')}</p>
        </div>
      )}
      {settings?.enabled && (
        <div className="mt-4 border-t border-[var(--border)] pt-4">
          <h3 className="text-sm font-semibold">{t('title')}</h3>
          <p className="mt-1 max-w-[80ch] text-[13px] text-[var(--text-2)]">{t('body')}</p>
          <p className="mt-2 max-w-[80ch] text-xs text-[var(--text-3)]">{t('access')}</p>
          {status && <p role="status" className="mt-3 max-w-[80ch] text-[13px] font-medium text-[var(--text)]">{status}</p>}
          <div className="mt-3 flex flex-wrap gap-2">
            {(!connector || connector.needsOwner) && (
              <Button disabled={busy} onClick={add}>
                {busy ? t('adding') : connector ? t('takeOver') : t('add')}
              </Button>
            )}
            {connector && (
              <>
                <Link href={`/connectors/${connector.id}`} className={linkClass}>{t('open')}</Link>
                <Link href="/settings/roles" className={linkClass}>{t('roles')}</Link>
              </>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}

function SwitchRow({ label, hint, checked, disabled, onToggle }: {
  label: string;
  hint: string;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const id = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <p id={`${id}-label`} className="text-[13px] font-medium text-[var(--text)]">{label}</p>
        <p id={`${id}-hint`} className="mt-0.5 max-w-[80ch] text-xs text-[var(--text-2)]">{hint}</p>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-hint`}
        disabled={disabled}
        onClick={onToggle}
        className={`relative inline-flex h-6 w-11 flex-shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${
          checked ? 'bg-[var(--brand)]' : 'bg-[var(--border-strong)]'
        }`}
      >
        <span
          className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
            checked ? 'translate-x-6' : 'translate-x-1'
          }`}
        />
      </button>
    </div>
  );
}
