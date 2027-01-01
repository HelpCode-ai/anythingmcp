'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { downloadConnectors } from '@/lib/download-connectors';

/**
 * On the licence wall, for administrators: take the connectors and tools
 * along. Nothing behind the wall opens for it; without a running plan the
 * server leaves every stored credential out of the file and refuses everyone
 * who is not an administrator.
 */
export function WallExport({ token }: { token: string }) {
  const t = useTranslations('licenseWall.export');
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'failed'>('idle');

  const run = async () => {
    setState('busy');
    try {
      await downloadConnectors(token);
      setState('done');
    } catch {
      setState('failed');
    }
  };

  return (
    <div data-testid="wall-export" className="border-t border-[var(--border)] pt-3 text-xs text-[var(--text-3)]">
      <button
        type="button"
        onClick={run}
        disabled={state === 'busy'}
        className="text-[var(--brand)] hover:underline disabled:opacity-60"
      >
        {state === 'busy' ? t('busy') : t('action')}
      </button>
      <p role="status" className={state === 'failed' ? 'mt-1 text-[var(--danger)]' : 'mt-1'}>
        {state === 'done' ? t('done') : state === 'failed' ? t('failed') : t('note')}
      </p>
    </div>
  );
}
