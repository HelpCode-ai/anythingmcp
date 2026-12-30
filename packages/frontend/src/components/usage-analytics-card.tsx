'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useAuth } from '@/lib/auth-context';
import { usageAnalytics, type UsageAnalyticsConnector } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

const linkClass =
  'inline-flex h-9 items-center rounded-[9px] border border-[var(--border)] px-3.5 text-[13px] font-semibold text-[var(--text-2)] hover:text-[var(--text)]';

/** Adds the built-in Usage Analytics connector (#2249). For administrators: the API refuses anyone else. */
export function UsageAnalyticsCard() {
  const { token } = useAuth();
  const t = useTranslations('analytics.usageConnector');
  // undefined: not loaded yet. null: the workspace has no such connector.
  const [connector, setConnector] = useState<UsageAnalyticsConnector | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<'addedNow' | 'takenOver' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    usageAnalytics
      .connector(token)
      .then((r) => { if (!cancelled) setConnector(r.connector ?? null); })
      .catch(() => { if (!cancelled) setError(t('loadFailed')); });
    return () => { cancelled = true; };
  }, [token, t]);

  const add = async () => {
    if (!token) return;
    setBusy(true);
    setError(null);
    try {
      const takeOver = !!connector;
      setConnector(await usageAnalytics.addConnector(token));
      setDone(takeOver ? 'takenOver' : 'addedNow');
    } catch (e) {
      setError((e as Error).message || t('addFailed'));
    } finally {
      setBusy(false);
    }
  };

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
    <Card className="p-5" role="region" aria-labelledby="usage-connector-title">
      <h2 id="usage-connector-title" className="text-sm font-semibold">{t('title')}</h2>
      <p className="mt-1 max-w-[80ch] text-[13px] text-[var(--text-2)]">{t('body')}</p>
      <p className="mt-2 max-w-[80ch] text-xs text-[var(--text-3)]">{t('access')}</p>
      {status && <p role="status" className="mt-3 max-w-[80ch] text-[13px] font-medium text-[var(--text)]">{status}</p>}
      {error && <p role="alert" className="mt-3 text-[13px] text-[var(--danger)]">{error}</p>}
      {connector !== undefined && (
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
      )}
    </Card>
  );
}
