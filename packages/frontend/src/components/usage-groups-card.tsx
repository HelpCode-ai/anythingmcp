'use client';

import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { usageAnalytics, type UsageGroup, type UsageGroupImport } from '@/lib/api';
import type { UsageGroups } from '@/lib/use-usage-groups';
import { useScrollToHash } from '@/lib/use-scroll-to-hash';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';

const inputClass =
  'h-9 rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-3 text-sm text-[var(--text)] outline-none focus:border-[var(--brand)]';
/** The API takes a million characters. */
const MAX_FILE_BYTES = 1_000_000;
const PREVIEW_ROWS = 10;

/** The groups for usage reports (#2249): list and import. The group of one person is in their edit dialog. */
export function UsageGroupsCard({ token, data, reload }: { token: string; data: UsageGroups; reload: () => Promise<void> }) {
  const t = useTranslations('settingsUsers.usageGroups');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [renaming, setRenaming] = useState<UsageGroup | null>(null);

  useScrollToHash('usage-groups-title', true);

  const count = (id: string) => [...data.groupOf.values()].filter((g) => g === id).length;
  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await reload();
      return true;
    } catch (e) {
      setError((e as Error).message || t('failed'));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="p-[22px]" role="region" aria-labelledby="usage-groups-title">
      <h3 id="usage-groups-title" className="text-sm font-semibold text-[var(--text)]">{t('title')}</h3>
      <p className="mt-1 max-w-[80ch] text-[13px] text-[var(--text-2)]">{t('body')}</p>
      <p className="mt-1 max-w-[80ch] text-xs text-[var(--text-3)]">{t('counts')}</p>
      {error && <p role="alert" className="mt-3 text-[13px] text-[var(--danger)]">{error}</p>}

      {data.groups.length === 0 ? (
        <p className="mt-4 text-[13px] text-[var(--text-3)]">{t('none')}</p>
      ) : (
        <ul className="mt-4 max-w-xl divide-y divide-[var(--border)] border-y border-[var(--border)]">
          {data.groups.map((g) => (
            <li key={g.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
              {renaming?.id === g.id ? (
                <form
                  className="flex flex-1 flex-wrap gap-2"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    if (await run(() => usageAnalytics.renameGroup(token, g.id, renaming.name))) setRenaming(null);
                  }}
                >
                  <input
                    aria-label={t('renameLabel', { name: g.name })}
                    className={`${inputClass} min-w-0 flex-1`}
                    value={renaming.name}
                    maxLength={80}
                    autoFocus
                    onChange={(e) => setRenaming({ ...renaming, name: e.target.value })}
                  />
                  <Button type="submit" size="sm" disabled={busy || !renaming.name.trim()}>{t('save')}</Button>
                  <Button type="button" size="sm" variant="secondary" onClick={() => setRenaming(null)}>{t('cancel')}</Button>
                </form>
              ) : (
                <>
                  <span className="min-w-0 break-words text-[13px] text-[var(--text)]">
                    {g.name} <span className="text-xs text-[var(--text-3)]">{t('people', { count: count(g.id) })}</span>
                  </span>
                  <span className="flex gap-2">
                    <Button size="sm" variant="secondary" disabled={busy} aria-label={t('renameLabel', { name: g.name })} onClick={() => setRenaming(g)}>
                      {t('rename')}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      className="text-[var(--danger)]"
                      disabled={busy}
                      aria-label={t('deleteLabel', { name: g.name })}
                      onClick={() => { if (confirm(t('confirmDelete', { name: g.name }))) void run(() => usageAnalytics.deleteGroup(token, g.id)); }}
                    >
                      {t('delete')}
                    </Button>
                  </span>
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      {data.enabled ? (
        <form
          className="mt-3 flex max-w-xl flex-wrap gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await run(() => usageAnalytics.createGroup(token, newName))) setNewName('');
          }}
        >
          <input
            aria-label={t('newLabel')}
            placeholder={t('newPlaceholder')}
            className={`${inputClass} min-w-0 flex-1`}
            value={newName}
            maxLength={80}
            onChange={(e) => setNewName(e.target.value)}
          />
          <Button type="submit" variant="secondary" disabled={busy || !newName.trim()}>{t('add')}</Button>
        </form>
      ) : (
        <p className="mt-4 max-w-[80ch] text-[13px] text-[var(--text-2)]">{t('off')}</p>
      )}

      {data.enabled && <GroupImport token={token} names={data.names} busy={busy} run={run} />}
    </Card>
  );
}

function GroupImport({ token, names, busy, run }: {
  token: string;
  names: boolean;
  busy: boolean;
  run: (action: () => Promise<unknown>) => Promise<boolean>;
}) {
  const t = useTranslations('settingsUsers.usageGroups');
  const input = useRef<HTMLInputElement>(null);
  const [earlierMonths, setEarlierMonths] = useState(false);
  const [file, setFile] = useState<{ name: string; csv: string } | null>(null);
  const [preview, setPreview] = useState<UsageGroupImport | null>(null);
  const [done, setDone] = useState<number | null>(null);

  const look = async (next: { name: string; csv: string }, earlier: boolean) => {
    setPreview(null);
    setPreview(await usageAnalytics.importGroups(token, { csv: next.csv, apply: false, earlierMonths: earlier }));
    setFile(next);
  };

  const choose = (chosen: File) => {
    setDone(null);
    setFile(null);
    setPreview(null);
    return run(async () => {
      if (chosen.size > MAX_FILE_BYTES) throw new Error(t('tooLarge'));
      let csv: string;
      try {
        csv = new TextDecoder('utf-8', { fatal: true }).decode(await chosen.arrayBuffer());
      } catch {
        throw new Error(t('notUtf8'));
      }
      await look({ name: chosen.name, csv }, names && earlierMonths);
    });
  };

  return (
    <div className="mt-6 border-t border-[var(--border)] pt-4">
      <h4 className="text-[13px] font-semibold text-[var(--text)]">{t('importTitle')}</h4>
      <p className="mt-1 max-w-[80ch] text-xs text-[var(--text-2)]">{t('importBody')}</p>
      <input
        ref={input}
        type="file"
        accept=".csv,text/csv"
        aria-label={t('choose')}
        className="sr-only"
        tabIndex={-1}
        onChange={(e) => {
          const chosen = e.target.files?.[0];
          // The same file can be chosen again after it was corrected.
          e.target.value = '';
          if (chosen) void choose(chosen);
        }}
      />
      <div className="mt-3 flex flex-wrap items-center gap-4">
        <Button variant="secondary" disabled={busy} onClick={() => input.current?.click()}>{t('choose')}</Button>
        {names && (
          <EarlierMonths
            checked={earlierMonths}
            disabled={busy}
            onChange={(on) => {
              setEarlierMonths(on);
              if (file) void run(() => look(file, on));
            }}
          />
        )}
      </div>
      {done !== null && <p role="status" className="mt-3 text-[13px] font-medium text-[var(--text)]">{t('done', { count: done })}</p>}
      {file && preview && (
        <div className="mt-4 max-w-xl rounded-[11px] border border-[var(--border)] p-4 text-[13px] text-[var(--text-2)]" data-testid="usage-groups-preview">
          <p className="break-words font-medium text-[var(--text)]">{t('previewTitle', { file: file.name })}</p>
          {preview.header !== null && <p className="mt-2 break-words">{t('header', { line: preview.header })}</p>}
          {preview.newGroups.length > 0 && <p className="mt-2 break-words">{t('newGroups', { names: preview.newGroups.join(', ') })}</p>}
          <p className="mt-2">{t('changes', { count: preview.changes.length })}</p>
          <Lines lines={preview.changes.map(({ email, from, to }) =>
              // The right group today, but not in every earlier month.
              from === to
                ? t('changeEarlier', { email, to: to ?? t('noGroup') })
                : t('change', { email, from: from ?? t('noGroup'), to: to ?? t('noGroup') }),
            )} />
          {preview.unchanged > 0 && <p className="mt-2">{t('unchanged', { count: preview.unchanged })}</p>}
          {preview.unknown.length > 0 && (
            <>
              <p className="mt-2">{t('unknown', { count: preview.unknown.length })}</p>
              <Lines lines={preview.unknown} />
            </>
          )}
          <div className="mt-3 flex gap-2">
            <Button
              disabled={busy || preview.changes.length === 0}
              onClick={() =>
                run(async () => {
                  const result = await usageAnalytics.importGroups(token, { csv: file.csv, apply: true, earlierMonths: names && earlierMonths });
                  setDone(result.changes.length);
                  setFile(null);
                  setPreview(null);
                })
              }
            >
              {busy ? t('applying') : t('apply')}
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => { setFile(null); setPreview(null); }}>{t('cancel')}</Button>
          </div>
        </div>
      )}
    </div>
  );
}

function Lines({ lines }: { lines: string[] }) {
  const t = useTranslations('settingsUsers.usageGroups');
  const [all, setAll] = useState(false);
  if (!lines.length) return null;
  return (
    <>
      <ul className="mt-1 max-h-72 list-disc overflow-y-auto pl-5 text-xs">
        {(all ? lines : lines.slice(0, PREVIEW_ROWS)).map((line) => <li key={line} className="break-words">{line}</li>)}
      </ul>
      {!all && lines.length > PREVIEW_ROWS && (
        <button type="button" onClick={() => setAll(true)} className="mt-1 pl-5 text-xs font-medium text-[var(--brand)] hover:underline">
          {t('showAll', { count: lines.length })}
        </button>
      )}
    </>
  );
}

export function EarlierMonths({ checked, disabled, onChange }: { checked: boolean; disabled?: boolean; onChange: (on: boolean) => void }) {
  const t = useTranslations('settingsUsers.usageGroups');
  return (
    <label className="flex items-start gap-2 text-xs text-[var(--text)]">
      <input type="checkbox" className="mt-0.5" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {t('earlier')}
        <span className="block text-[var(--text-3)]">{t('earlierHint')}</span>
      </span>
    </label>
  );
}
