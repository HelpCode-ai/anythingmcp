'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useAuth } from '@/lib/auth-context';
import {
  usageAnalytics,
  type UsageAnalyticsSettings,
  type UsageReport,
  type UsageReportFilter,
  type UsageReportOptions,
  type UsageReportRow,
  type UsageReportView,
} from '@/lib/api';
import { PERIOD_PRESETS, chartBars, coversWholeMonths, isValidPeriod, monthsOf, presetPeriod, type PeriodPreset } from '@/lib/usage-period';
import { AnalyticsTabs } from '@/components/analytics-tabs';
import { AppShell } from '@/components/app-shell';
import { DailyTimeline } from '@/components/daily-timeline';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { MultiSelect } from '@/components/ui/multi-select';
import { AppSelect } from '@/components/ui/select';
import { cn } from '@/lib/utils';

const PAGE_ROWS = 50;
const VIEWS: UsageReportView[] = ['person', 'group', 'connector', 'detail'];
const fieldClass =
  'h-9 w-full rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-3 text-sm text-[var(--text)] outline-none focus:border-[var(--brand)]';

export default function UsageReportPage() {
  const { token, user } = useAuth();
  const t = useTranslations('analytics.usageReport');
  const isAdmin = user?.role === 'ADMIN';
  // null: not known yet.
  const [settings, setSettings] = useState<UsageAnalyticsSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token || !isAdmin) return;
    let cancelled = false;
    usageAnalytics
      .settings(token)
      .then((s) => { if (!cancelled) setSettings(s); })
      .catch(() => { if (!cancelled) setError(t('loadFailed')); });
    return () => { cancelled = true; };
  }, [token, isAdmin, t]);

  return (
    <AppShell title={t('title')} subtitle={t('subtitle')}>
      <div className="flex flex-col gap-[18px]">
        {isAdmin && <AnalyticsTabs active="report" />}
        {user && !isAdmin && <p className="text-sm text-[var(--text-2)]">{t('adminsOnly')}</p>}
        {error && <ErrorNote>{error}</ErrorNote>}
        {isAdmin && settings?.enabled === false && (
          <Card className="p-5 text-sm">
            <p className="text-[var(--text-2)]">{t('off')}</p>
            <Link href="/analytics#usage-reports-title" className="mt-2 inline-block font-semibold text-[var(--brand)] hover:underline">
              {t('offLink')}
            </Link>
          </Card>
        )}
        {isAdmin && settings?.enabled && token && <Report token={token} initial={settings} onSettings={setSettings} />}
      </div>
    </AppShell>
  );
}

type Shown = Pick<UsageAnalyticsSettings, 'names' | 'splits'>;

/** The first month of a period that is not reported by group, or `undefined` when all are by group. */
const monthWithoutGroups = ({ from, to }: { from: string; to: string }, splits: Shown['splits']) =>
  monthsOf({ from, to }).find((month) => (splits.filter((s) => s.from <= month).at(-1)?.split ?? 'role') !== 'group');

/**
 * While user names are off, the lists of people and groups are there for
 * complete months and all connectors only, and groups only for months in which
 * the workspace reports by group.
 */
const offers = (view: UsageReportView, filter: UsageReportFilter, { names, splits }: Shown) =>
  names || (view !== 'person' && view !== 'group') ||
  (filter.connectors.length === 0 && coversWholeMonths(filter) && (view === 'person' || !monthWithoutGroups(filter, splits)));

function Report({ token, initial, onSettings }: {
  token: string;
  initial: Shown;
  onSettings: (settings: UsageAnalyticsSettings) => void;
}) {
  const t = useTranslations('analytics.usageReport');
  const format = useFormatter();
  const [preset, setPreset] = useState<PeriodPreset | 'custom'>(initial.names ? '30' : 'lastMonth');
  const [filter, setFilter] = useState<UsageReportFilter & { offset: number }>(() => ({
    ...presetPeriod(initial.names ? '30' : 'lastMonth'), view: 'person', people: [], connectors: [], groups: [], offset: 0,
  }));
  const [options, setOptions] = useState<UsageReportOptions | null>(null);
  const [report, setReport] = useState<UsageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [names, setNames] = useState(initial.names);
  const [splits, setSplits] = useState(initial.splits);
  const { from, to, offset } = filter;
  const valid = isValidPeriod(filter);
  const change = (next: Partial<UsageReportFilter>) => {
    setFilter((f) => {
      const changed = { ...f, ...next, offset: 0 };
      return offers(changed.view, changed, { names, splits }) ? changed : { ...changed, view: 'connector' };
    });
  };

  /** Somebody can change the settings while the page is open. Without names the API refuses people and groups, and lists of them for any other period. */
  const known = useRef<Shown>(initial);
  const learn = useCallback((now: Shown) => {
    if (now.names === known.current.names && JSON.stringify(now.splits) === JSON.stringify(known.current.splits)) return;
    known.current = now;
    setNames(now.names);
    setSplits(now.splits);
    // Every table has other rows now, so it starts again.
    setFilter((f) => (now.names ? { ...f, offset: 0 } : { ...f, people: [], groups: [], view: offers(f.view, f, now) ? f.view : 'connector', offset: 0 }));
  }, []);

  useEffect(() => {
    if (!isValidPeriod({ from, to })) return;
    let cancelled = false;
    usageAnalytics
      .reportOptions(token, { from, to })
      .then((o) => {
        if (cancelled) return;
        setOptions(o);
        learn(o);
      })
      .catch(() => { /* The report below says what is wrong. */ });
    return () => { cancelled = true; };
  }, [token, from, to, learn]);

  useEffect(() => {
    if (!isValidPeriod(filter)) return;
    let cancelled = false;
    setLoading(true);
    usageAnalytics
      .report(token, filter, { limit: PAGE_ROWS, offset: filter.offset })
      .then((r) => {
        if (cancelled) return;
        setReport(r);
        setError(null);
        learn(r);
      })
      .catch(async (e) => {
        if (cancelled) return;
        // Never old figures under new filters.
        setReport(null);
        setError((e as Error).message || t('loadFailed'));
        // Refused perhaps because somebody changed a switch.
        const settings = await usageAnalytics.settings(token).catch(() => null);
        if (cancelled || !settings) return;
        learn(settings);
        if (!settings.enabled) onSettings(settings);
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [token, filter, t, learn, onSettings]);

  const download = async (separator: 'comma' | 'semicolon') => {
    setExporting(true);
    setError(null);
    try {
      const file = await usageAnalytics.exportReport(token, filter, separator);
      // response.text() drops the byte order mark Excel needs to read UTF-8.
      const url = URL.createObjectURL(new Blob(['\uFEFF', file.text.replace(/^\uFEFF/, '')], { type: file.contentType }));
      const a = document.createElement('a');
      a.href = url;
      a.download = file.filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) {
      setError((e as Error).message || t('exportFailed'));
    } finally {
      setExporting(false);
    }
  };

  const chart = useMemo(() => chartBars(report?.daily ?? []), [report]);
  const { totals } = report ?? {};
  const groups = options?.groups ?? [];
  const now = splits.at(-1);
  const notByGroup = valid ? monthWithoutGroups(filter, splits) : undefined;
  const whyNot = (view: UsageReportView) => {
    if (view !== 'group' || !notByGroup) return t('personNeedsNames');
    if (now?.split === 'none') return t('groupNeedsChoice');
    return now?.split === 'group' ? t('groupFromMonth', { month: monthName(now.from) }) : t('groupNeedsSplit');
  };
  const monthName = (month: string) => format.dateTime(new Date(`${month}-01T00:00:00Z`), { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const views = VIEWS.filter((view) => view !== 'group' || groups.length > 0 || filter.view === 'group');

  return (
    <>
      <Card className="p-5">
        <div className={cn('grid grid-cols-1 gap-3 sm:grid-cols-2', names && groups.length > 0 ? 'lg:grid-cols-3' : 'lg:grid-cols-5')}>
          <Field label={t('period')}>
            <AppSelect
              aria-label={t('period')}
              className={fieldClass}
              value={preset}
              onValueChange={(v) => {
                setPreset(v as PeriodPreset | 'custom');
                if (v !== 'custom') change(presetPeriod(v as PeriodPreset));
              }}
              options={[...PERIOD_PRESETS, 'custom' as const].map((p) => ({ value: p, label: t(`presets.${p}`) }))}
            />
          </Field>
          {(['from', 'to'] as const).map((end) => (
            <Field key={end} label={t(end)}>
              <input
                type="date"
                aria-label={t(end)}
                className={fieldClass}
                value={filter[end]}
                onChange={(e) => {
                  setPreset('custom');
                  change({ [end]: e.target.value });
                }}
              />
            </Field>
          ))}
          {names && (
            <Field label={t('people')}>
              <MultiSelect
                value={filter.people}
                onValueChange={(people) => change({ people })}
                placeholder={t('allPeople')}
                options={(options?.people ?? []).map((p) => ({ value: p.id, label: p.name === p.email ? p.email : `${p.name} (${p.email})` }))}
              />
            </Field>
          )}
          {names && groups.length > 0 && (
            <Field label={t('groups')}>
              <MultiSelect
                value={filter.groups}
                onValueChange={(chosen) => change({ groups: chosen })}
                placeholder={t('allGroups')}
                options={[...groups.map((g) => ({ value: g.id, label: g.name })), { value: 'none', label: t('noGroup') }]}
              />
            </Field>
          )}
          <Field label={t('connectors')}>
            <MultiSelect
              value={filter.connectors}
              onValueChange={(connectors) => change({ connectors })}
              placeholder={t('allConnectors')}
              options={(options?.connectors ?? []).map((c) => ({ value: c.id, label: c.name }))}
            />
          </Field>
        </div>
        {!valid && <p role="alert" className="mt-3 text-[13px] text-[var(--danger)]">{t('badPeriod')}</p>}
        {!names && <p className="mt-3 text-xs text-[var(--text-3)]">{t('namesOff')}</p>}
        <p className="mt-3 text-xs text-[var(--text-3)]">{t('privacy')}</p>
      </Card>

      {error && <ErrorNote>{error}</ErrorNote>}
      {loading && !report && !error && valid && <p className="text-sm text-[var(--text-3)]">{t('loading')}</p>}

      {report && totals && valid && (
        <div className={cn('flex flex-col gap-[18px] transition-opacity', loading && 'opacity-60')} aria-busy={loading}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Figure label={t('calls')} value={format.number(totals.calls)} />
            <Figure
              label={t('errors')}
              value={format.number(totals.errors)}
              hint={t('errorShare', { percent: format.number(totals.calls ? (totals.errors / totals.calls) * 100 : 0, { maximumFractionDigits: 1 }) })}
            />
            <Figure
              label={t('activeUsers')}
              value={totals.activeUsers === null ? '–' : format.number(totals.activeUsers)}
              hint={totals.activeUsers === null ? t('activeUsersHidden') : undefined}
            />
          </div>

          <Card className="p-5">
            <h2 className="mb-4 text-sm font-semibold">{chart.weekly ? t('perWeek') : t('perDay')}</h2>
            <DailyTimeline daily={chart.bars} />
            {report.callsStoredSince && report.callsStoredSince > report.period.from && (
              <p className="mt-3 text-xs text-[var(--text-3)]">{t('storedSince', { day: report.callsStoredSince })}</p>
            )}
          </Card>

          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 p-5">
              <div role="group" aria-label={t('view')} className="flex gap-0.5 rounded-[9px] border border-[var(--border)] p-0.5">
                {views.map((view) => {
                  const blocked = !offers(view, filter, { names, splits });
                  return (
                    <button
                      key={view}
                      type="button"
                      aria-pressed={filter.view === view}
                      disabled={blocked}
                      title={blocked ? whyNot(view) : undefined}
                      onClick={() => change({ view })}
                      className={cn(
                        'rounded-[7px] px-3 py-1 text-[12.5px] font-semibold transition-colors disabled:opacity-50',
                        filter.view === view
                          ? 'bg-[var(--brand)] text-[var(--primary-foreground)]'
                          : 'text-[var(--text-2)] hover:text-[var(--text)]',
                      )}
                    >
                      {t(`views.${view}`)}
                    </button>
                  );
                })}
              </div>
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <Button disabled={exporting || loading || report.totalRows === 0}>{t('exportLabel')}</Button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content align="end" sideOffset={4} className="z-50 rounded-md border border-[var(--border)] bg-[var(--background)] p-1 shadow-md">
                    {([['comma', 'exportComma'], ['semicolon', 'exportSemicolon']] as const).map(([separator, label]) => (
                      <DropdownMenu.Item
                        key={separator}
                        onSelect={() => download(separator)}
                        className="cursor-pointer rounded-[6px] px-3 py-1.5 text-sm text-[var(--text)] outline-none focus:bg-[var(--surface-2)]"
                      >
                        {t(label)}
                      </DropdownMenu.Item>
                    ))}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>
            <ReportTable report={report} withGroups={groups.length > 0} />
            {report.totalRows > PAGE_ROWS && (
              <div className="flex items-center justify-between gap-3 border-t border-[var(--border)] px-5 py-3 text-xs text-[var(--text-2)]">
                <span>
                  {t('range', {
                    from: format.number(offset + 1),
                    to: format.number(offset + report.rows.length),
                    total: format.number(report.totalRows),
                  })}
                </span>
                <div className="flex gap-2">
                  <Button variant="secondary" disabled={loading || offset === 0} onClick={() => setFilter((f) => ({ ...f, offset: Math.max(0, offset - PAGE_ROWS) }))}>{t('previous')}</Button>
                  <Button variant="secondary" disabled={loading || offset + PAGE_ROWS >= report.totalRows} onClick={() => setFilter((f) => ({ ...f, offset: offset + PAGE_ROWS }))}>{t('next')}</Button>
                </div>
              </div>
            )}
          </Card>
        </div>
      )}
    </>
  );
}

function ReportTable({ report, withGroups }: { report: UsageReport; withGroups: boolean }) {
  const t = useTranslations('analytics.usageReport');
  const format = useFormatter();
  const { view, names, rows } = report;
  const groupLabel = ({ group }: UsageReportRow) => {
    if (group === undefined || (group === null && view === 'person')) return '–';
    if (!group || group.id === null) return t('smallGroups');
    return group.id === 'none' ? t('noGroup') : group.id === 'no-user' ? t('noUser') : group.name;
  };
  const columns: Array<{ id: 'day' | 'person' | 'group' | 'connector' | 'people' | 'calls' | 'errors' | 'activeDays' | 'averageDays' | 'activeUsers'; cell: (r: UsageReportRow) => React.ReactNode; number?: boolean }> = [
    ...(view === 'detail' ? [{ id: 'day' as const, cell: (r: UsageReportRow) => <span className="whitespace-nowrap">{r.day}</span> }] : []),
    ...(view === 'person' || (view === 'detail' && names)
      ? [{
          id: 'person' as const,
          cell: (r: UsageReportRow) =>
            r.person ? (
              <>
                <div className="text-[var(--text)]">{r.person.name}</div>
                {r.person.email && r.person.email !== r.person.name && <div className="mt-0.5 text-[var(--text-3)]">{r.person.email}</div>}
              </>
            ) : t('noUser'),
        }]
      : []),
    ...(view === 'group' || (view === 'person' && names && withGroups) ? [{ id: 'group' as const, cell: groupLabel }] : []),
    ...(view === 'connector' || view === 'detail' ? [{ id: 'connector' as const, cell: (r: UsageReportRow) => r.connector?.name }] : []),
    ...(view === 'group'
      ? [
          { id: 'people' as const, number: true, cell: (r: UsageReportRow) => format.number(r.people ?? 0) },
          { id: 'activeUsers' as const, number: true, cell: (r: UsageReportRow) => format.number(r.activeUsers ?? 0) },
        ]
      : []),
    { id: 'calls', number: true, cell: (r) => format.number(r.calls) },
    { id: 'errors', number: true, cell: (r) => format.number(r.errors) },
    ...(view === 'person' ? [{ id: 'activeDays' as const, number: true, cell: (r: UsageReportRow) => format.number(r.activeDays ?? 0) }] : []),
    ...(view === 'group'
      ? [{
          id: 'averageDays' as const,
          number: true,
          cell: (r: UsageReportRow) => (r.activeUsers ? format.number((r.activeDays ?? 0) / r.activeUsers, { maximumFractionDigits: 1 }) : '–'),
        }]
      : []),
    ...(view === 'connector' ? [{ id: 'activeUsers' as const, number: true, cell: (r: UsageReportRow) => format.number(r.activeUsers ?? 0) }] : []),
  ];
  if (rows.length === 0) return <p className="px-5 pb-5 text-sm text-[var(--text-3)]">{t('empty')}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[520px] text-left text-xs">
        <caption className="sr-only">{t(`views.${view}`)}</caption>
        <thead className="border-y border-[var(--border)] bg-[var(--surface-2)] text-[var(--text-3)]">
          <tr>
            {columns.map((c) => (
              <th key={c.id} scope="col" className={cn('px-5 py-3 font-medium', c.number && 'text-right')}>{t(`columns.${c.id}`)}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--border)]">
          {rows.map((r, i) => (
            <tr key={i}>
              {columns.map((c) => (
                <td key={c.id} className={cn('break-words px-5 py-2.5 align-top text-[var(--text-2)]', c.number && 'text-right tabular-nums')}>{c.cell(r)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="mb-1 text-xs font-medium text-[var(--text-2)]">{label}</div>
      {children}
    </div>
  );
}

function Figure({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <Card className="p-4">
      <div className="text-xs text-[var(--text-3)]">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums">{value}</div>
      {hint && <div className="mt-0.5 text-xs text-[var(--text-3)]">{hint}</div>}
    </Card>
  );
}

function ErrorNote({ children }: { children: React.ReactNode }) {
  return (
    <div role="alert" className="rounded-[11px] border border-[var(--danger)]/30 bg-[var(--t-danger-bg)] px-4 py-3 text-sm text-[var(--t-danger-fg)]">
      {children}
    </div>
  );
}
