'use client';

import Link from 'next/link';
import { useEffect, useState, useCallback } from 'react';
import { useAuth } from '@/lib/auth-context';
import { connectors, planLimitOf, withSecretsNotice, withImportNotice } from '@/lib/api';
import { atPlanCap, pausedByPlanSets, usePlanUsage } from '@/lib/use-plan-fit';
import { PausedByPlanBadge, PlanSwapDialog, type SwapAxis } from '@/components/plan-swap-dialog';
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslations } from 'next-intl';
import { AppSelect } from '@/components/ui/select';
import { AppShell } from '@/components/app-shell';
import { FirstSuccessOffer } from '@/components/first-success-offer';
import { Card } from '@/components/ui/card';
import { Badge, StatusPill, type Tone } from '@/components/ui/badge';
import { SetupStatusPill } from '@/components/setup-status';
import { AuthStatusPill } from '@/components/auth-status';
import { Button, buttonVariants } from '@/components/ui/button';
import { ActionMenu } from '@/components/ui/action-menu';
import { cn } from '@/lib/utils';
import { useAuthTypeLabel } from '@/lib/use-auth-type-label';
import { useMemberVisibility } from '@/lib/use-member-visibility';
import { useMemberAccess } from '@/lib/use-member-access';
import { useConnectorOwners } from '@/lib/use-connector-owners';
import { canManageConnector } from '@/lib/can-manage-connector';

type HealthStatus = { total: number; healthy: number; unhealthy: number; connectors: any[] } | null;

const TYPE_STYLES: Record<string, { text: string; bg: string; icon: string }> = {
  REST: { text: 'REST', bg: 'bg-blue-100 text-blue-700 dark:bg-blue-500/15 dark:text-blue-400', icon: '{ }' },
  SOAP: { text: 'SOAP', bg: 'bg-orange-100 text-orange-700 dark:bg-orange-500/15 dark:text-orange-400', icon: '</>' },
  GRAPHQL: { text: 'GraphQL', bg: 'bg-pink-100 text-pink-700 dark:bg-pink-500/15 dark:text-pink-400', icon: 'GQL' },
  GRPC: { text: 'gRPC', bg: 'bg-teal-100 text-teal-700 dark:bg-teal-500/15 dark:text-teal-400', icon: 'RPC' },
  MCP: { text: 'MCP', bg: 'bg-purple-100 text-purple-700 dark:bg-purple-500/15 dark:text-purple-400', icon: 'MCP' },
  DATABASE: { text: 'Database', bg: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-400', icon: 'DB' },
  ODATA: { text: 'OData', bg: 'bg-teal-100 text-teal-700 dark:bg-teal-500/15 dark:text-teal-400', icon: 'OD' },
  EMAIL: { text: 'Email', bg: 'bg-sky-100 text-sky-700 dark:bg-sky-500/15 dark:text-sky-400', icon: '@' },
};

/** Connector TYPE → redesign Badge tone. */
const TYPE_TONE: Record<string, Tone> = {
  REST: 'info',
  DATABASE: 'emerald',
  DB: 'emerald',
  SOAP: 'warn',
  GRAPHQL: 'pink',
  GRPC: 'emerald',
  MCP: 'purple',
  ODATA: 'success',
  EMAIL: 'brand',
};

/** First-letters of a connector name, for the square icon fallback. */
function initials(name: string): string {
  const words = (name || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return (words[0][0] + words[1][0]).toUpperCase();
}

/**
 * Brand logo for a connector, with initials fallback.
 *
 * The backend enriches every connector with `icon` resolved from the source
 * adapter (see `resolveAdapterIcon`). If the icon is set AND the file is
 * present under /logos/connectors/<icon>.svg, render the brand mark. If the
 * file 404s or the connector wasn't imported from an adapter, fall back to
 * a 42px rounded tile with the connector's initials.
 */
function ConnectorLogo({ icon, name }: { icon?: string | null; name: string }) {
  const [failed, setFailed] = useState(false);
  if (icon && !failed) {
    return (
      <span className="inline-flex h-[42px] w-[42px] flex-shrink-0 items-center justify-center rounded-[11px] bg-white p-1.5 ring-1 ring-black/5 dark:ring-white/10">
        <img
          src={`/logos/connectors/${icon}.svg`}
          alt={icon}
          className="h-full w-full object-contain"
          loading="lazy"
          onError={() => setFailed(true)}
        />
      </span>
    );
  }
  return (
    <span className="inline-flex h-[42px] w-[42px] flex-shrink-0 items-center justify-center rounded-[11px] bg-[var(--surface-2)] text-sm font-semibold text-[var(--text-2)]">
      {initials(name)}
    </span>
  );
}

const SUPPORTED_TYPES = [
  { type: 'REST', label: 'REST APIs' },
  { type: 'GRAPHQL', label: 'GraphQL' },
  { type: 'GRPC', label: 'gRPC' },
  { type: 'ODATA', label: 'OData' },
  { type: 'SOAP', label: 'SOAP' },
  { type: 'MCP', label: 'MCP' },
  { type: 'DATABASE', label: 'Database' },
  { type: 'EMAIL', label: 'Email (IMAP/SMTP)' },
];

export default function ConnectorsPage() {
  const { token, user, deploymentMode, deploymentModeLoaded } = useAuth();
  const t = useTranslations('connectors');
  // A VIEWER cannot create or import connectors (the API answers 403), so
  // the page does not offer it.
  const canCreate = user?.role !== 'VIEWER';
  // Restricted member visibility: an empty list means nothing was shared yet.
  const { restrictedForMe } = useMemberVisibility();
  // The catalog installs connectors: not offered to a member who may not open it.
  const canBrowseStore = useMemberAccess().can('/connectors/store');
  const authTypeLabel = useAuthTypeLabel();
  // Only "Database" and "Email" are words; the other type names are the same everywhere.
  const typeLabel = (type: string) =>
    type === 'DATABASE'
      ? t('types.database')
      : type === 'EMAIL'
        ? t('types.email')
        : (TYPE_STYLES[type]?.text ?? type);
  const [list, setList] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [msg, setMsg] = useState('');
  const [showImportModal, setShowImportModal] = useState(false);
  const [importJson, setImportJson] = useState('');
  const [importingAll, setImportingAll] = useState(false);
  const [healthStatus, setHealthStatus] = useState<HealthStatus>(null);
  const [checkingHealth, setCheckingHealth] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<{ id: string; name: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  // Cloud: which connectors the last automatic downgrade paused, and the swap
  // dialog when activating one would go past the plan.
  const { usage, reload: reloadUsage } = usePlanUsage();
  // Admins of a workspace with several members see who owns each connector.
  // Cloud: the plan usage this page loads anyway says how many members there
  // are, so a single-member workspace asks for no members list. Self-hosted
  // has no such number for the workspace: the hook makes that one request.
  const memberCount = !deploymentModeLoaded
    ? null
    : deploymentMode === 'cloud'
      ? (usage ? usage.users.current : null)
      : undefined;
  const ownerOf = useConnectorOwners(memberCount);
  const pausedByPlan = pausedByPlanSets(usage).connectors;
  const tSwap = useTranslations('planSwap');
  const [swap, setSwap] = useState<{ id: string; name: string; axis: SwapAxis; max: number | null } | null>(null);
  const [activating, setActivating] = useState<string | null>(null);

  useEffect(() => {
    if (!token) return;
    connectors.list(token).then(setList).catch(() => {}).finally(() => setLoading(false));
  }, [token]);

  const refreshAfterSwap = useCallback(() => {
    if (!token) return;
    connectors.list(token).then(setList).catch(() => {});
    reloadUsage();
  }, [token, reloadUsage]);

  /** Activate a connector the plan paused; at the plan's cap, offer the swap. */
  const handleActivate = async (c: { id: string; name: string; type: string }) => {
    if (!token) return;
    const axis: SwapAxis = c.type === 'FILE_SEARCH' ? 'fileSearchConnectors' : 'connectors';
    if (axis === 'connectors' && atPlanCap(usage, 'connectors')) {
      setSwap({ id: c.id, name: c.name, axis, max: usage?.connectors.max ?? null });
      return;
    }
    setActivating(c.id);
    try {
      await connectors.update(c.id, { isActive: true }, token);
      refreshAfterSwap();
    } catch (err) {
      const limit = planLimitOf(err);
      if (limit && limit.axis !== 'users') setSwap({ id: c.id, name: c.name, axis: limit.axis, max: limit.max || null });
      else {
        setMsg((err as Error)?.message || String(err));
        setTimeout(() => setMsg(''), 5000);
      }
    } finally {
      setActivating(null);
    }
  };

  const handleDelete = useCallback(async () => {
    if (!token || !deleteConfirm) return;
    setDeleting(true);
    try {
      await connectors.delete(deleteConfirm.id, token);
      setList((prev) => prev.filter((c) => c.id !== deleteConfirm.id));
      setMsg(t('deleted'));
      setTimeout(() => setMsg(''), 3000);
    } catch {} finally {
      setDeleting(false);
      setDeleteConfirm(null);
    }
  }, [token, deleteConfirm, t]);

  const handleImportSpec = async (id: string) => {
    if (!token) return;
    setMsg(t('importingSpec'));
    try {
      const result = await connectors.importSpec(id, token);
      setMsg(withImportNotice(result.message, result));
      const updated = await connectors.list(token);
      setList(updated);
    } catch (err: any) {
      setMsg(t('importFailed', { error: err.message }));
    }
    setTimeout(() => setMsg(''), 5000);
  };

  const handleExportAll = async () => {
    if (!token) return;
    try {
      const data = await connectors.exportAll(token);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `anythingmcp-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      // Revoke later: some browsers start the download after click() returns.
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setMsg(
        data.secretsIncluded === false ? t('exportedWithoutSecrets') : t('exported'),
      );
      setTimeout(() => setMsg(''), data.secretsIncluded === false ? 6000 : 3000);
    } catch (err: any) {
      setMsg(t('exportFailed', { error: err.message }));
    }
  };

  const handleImportAll = async () => {
    if (!token || !importJson.trim()) return;
    setImportingAll(true);
    try {
      // JSON or YAML: the server parses and validates the file. A bare JSON
      // connector or array (accepted here before) is wrapped as before.
      const result = await connectors.importFile(importJson, token);
      // Per-connector failures (a trial limit, an invalid row) come back in
      // `errors` with a 201, so show them rather than only the counts.
      setMsg(
        withSecretsNotice(
          result.errors?.length ? `${result.message}. ${result.errors.join('; ')}` : result.message,
          result,
        ),
      );
      setShowImportModal(false);
      setImportJson('');
      const updated = await connectors.list(token);
      setList(updated);
    } catch (err: any) {
      setMsg(t('importFailed', { error: err.message }));
    } finally {
      setImportingAll(false);
    }
    setTimeout(() => setMsg(''), 5000);
  };

  const handleHealthCheck = async () => {
    if (!token) return;
    setCheckingHealth(true);
    setHealthStatus(null);
    try {
      const result = await connectors.healthCheck(token);
      setHealthStatus(result);
    } catch (err: any) {
      setMsg(t('healthCheckFailed', { error: err.message }));
    } finally {
      setCheckingHealth(false);
    }
  };

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (ev) => {
      setImportJson(ev.target?.result as string);
    };
    reader.readAsText(file);
  };

  const filtered = list.filter((c) => {
    // The reduced view of a connector shared with a restricted member has no address.
    if (search && !c.name.toLowerCase().includes(search.toLowerCase()) && !(c.baseUrl ?? '').toLowerCase().includes(search.toLowerCase())) return false;
    if (typeFilter && c.type !== typeFilter) return false;
    return true;
  });

  // Four utilities plus the primary action. From md up they all fit on the
  // header row; on a phone they would take two or three rows of their own, so
  // the four fold into an overflow menu where each still carries its label.
  const utilityActions = [
    { label: checkingHealth ? t('menu.checking') : t('menu.healthCheck'), icon: <HeartPulseIcon />, onSelect: handleHealthCheck, disabled: checkingHealth },
    { label: t('menu.exportAll'), icon: <DownloadIcon />, onSelect: handleExportAll },
    ...(canCreate ? [{ label: t('menu.importFromFile'), icon: <UploadIcon />, onSelect: () => setShowImportModal(true) }] : []),
    ...(canBrowseStore ? [{ label: t('menu.browseAdapters'), icon: <StoreIcon />, href: '/connectors/store' }] : []),
  ];

  const headerActions = (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="secondary"
        size="md"
        onClick={handleHealthCheck}
        disabled={checkingHealth}
        title={t('header.healthCheckTitle')}
        className="max-md:hidden"
      >
        <HeartPulseIcon />
        <span>{checkingHealth ? t('header.checking') : t('header.healthCheck')}</span>
      </Button>
      <Button variant="secondary" size="md" onClick={handleExportAll} title={t('header.exportTitle')} className="max-md:hidden">
        <DownloadIcon />
        <span>{t('header.export')}</span>
      </Button>
      {canCreate && (
        <Button variant="secondary" size="md" onClick={() => setShowImportModal(true)} title={t('header.importTitle')} className="max-md:hidden">
          <UploadIcon />
          <span>{t('header.import')}</span>
        </Button>
      )}
      {canBrowseStore && (
        <Link
          href="/connectors/store"
          title={t('header.adaptersTitle')}
          className={cn(buttonVariants({ variant: 'secondary', size: 'md' }), 'max-md:hidden')}
        >
          <StoreIcon />
          <span>{t('header.adapters')}</span>
        </Link>
      )}
      <ActionMenu items={utilityActions} className="md:hidden" />
      {canCreate && (
        <Link href="/connectors/new" className={cn(buttonVariants({ variant: 'primary', size: 'md' }))}>
          <PlusIcon />
          {t('add')}
        </Link>
      )}
    </div>
  );

  return (
    <AppShell title={t('title')} actions={headerActions}>
      <div className="mb-4 empty:hidden">
        <FirstSuccessOffer via="connectors" />
      </div>
      {msg && (
        <div className="mb-4 flex items-center justify-between rounded-[10px] border border-[var(--border)] bg-[var(--surface-2)] p-3 text-sm text-[var(--text-2)]">
          <span>{msg}</span>
          <button onClick={() => setMsg('')} className="ml-3 text-xs text-[var(--text-3)] underline hover:text-[var(--text)]">{t('dismiss')}</button>
        </div>
      )}

      {/* Import Modal (Radix Dialog) */}
      <Dialog.Root open={showImportModal} onOpenChange={(open) => { setShowImportModal(open); if (!open) setImportJson(''); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50 data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[85dvh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[14px] border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--shadow)]">
            <div className="mb-4 flex items-center justify-between">
              <Dialog.Title className="text-lg font-semibold text-[var(--text)]">{t('importModal.title')}</Dialog.Title>
              <Dialog.Close className="rounded-sm p-1 text-[var(--text-3)] hover:text-[var(--text)]">
                <CloseIcon />
              </Dialog.Close>
            </div>
            <Dialog.Description className="mb-4 text-sm text-[var(--text-3)]">
              {t('importModal.description')}
            </Dialog.Description>
            <div className="mb-3">
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-[9px] border border-[var(--border)] px-3 py-1.5 text-sm text-[var(--text-2)] hover:border-[var(--border-strong)] hover:text-[var(--text)]">
                <UploadIcon size={14} />
                {t('importModal.chooseFile')}
                <input type="file" accept=".json,.yaml,.yml,application/json,application/yaml,text/yaml" onChange={handleImportFile} className="hidden" />
              </label>
            </div>
            <textarea
              value={importJson}
              onChange={(e) => setImportJson(e.target.value)}
              rows={8}
              aria-label={t('importModal.contentsLabel')}
              placeholder={'{"version":"1.0","connectors":[...]}  or  version: "1.0"\nconnectors: ...'}
              className="w-full rounded-[9px] border border-[var(--border)] bg-[var(--bg)] px-3 py-2 font-mono text-sm text-[var(--text)]"
            />
            <div className="mt-4 flex gap-2">
              <Button variant="primary" size="md" onClick={handleImportAll} disabled={importingAll || !importJson.trim()}>
                {importingAll ? t('importModal.importing') : t('importModal.import')}
              </Button>
              <Dialog.Close className={cn(buttonVariants({ variant: 'secondary', size: 'md' }))}>
                {t('cancel')}
              </Dialog.Close>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Delete Confirmation Dialog */}
      {swap && (
        <PlanSwapDialog
          open
          onOpenChange={(open) => {
            if (!open) setSwap(null);
          }}
          axis={swap.axis}
          target={{ id: swap.id, name: swap.name }}
          max={swap.max}
          onDone={refreshAfterSwap}
        />
      )}

      <Dialog.Root open={!!deleteConfirm} onOpenChange={(open) => { if (!open) setDeleteConfirm(null); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[85dvh] w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[14px] border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--shadow)]">
            <Dialog.Title className="mb-2 text-lg font-semibold text-[var(--text)]">{t('deleteModal.title')}</Dialog.Title>
            <Dialog.Description className="mb-5 text-sm text-[var(--text-3)]">
              {t.rich('deleteModal.body', {
                name: deleteConfirm?.name ?? '',
                b: (chunks) => <strong className="text-[var(--text)]">{chunks}</strong>,
              })}
            </Dialog.Description>
            <div className="flex justify-end gap-2">
              <Dialog.Close className={cn(buttonVariants({ variant: 'secondary', size: 'md' }))}>
                {t('cancel')}
              </Dialog.Close>
              <Button variant="danger" size="md" onClick={handleDelete} disabled={deleting}>
                {deleting ? t('deleteModal.deleting') : t('deleteModal.delete')}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Health Check Results */}
      {healthStatus && (
        <Card className="mb-6 p-6">
          <div className="mb-4 flex items-center justify-between">
            <h3 className="text-lg font-semibold text-[var(--text)]">{t('health.title')}</h3>
            <button onClick={() => setHealthStatus(null)} className="text-xs text-[var(--text-3)] hover:underline">{t('dismiss')}</button>
          </div>
          <div className="mb-4 flex gap-4 text-sm text-[var(--text-2)]">
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full" style={{ background: 'var(--ok)' }}></span> {t('health.healthy', { count: healthStatus.healthy })}</span>
            <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full" style={{ background: 'var(--danger)' }}></span> {t('health.unhealthy', { count: healthStatus.unhealthy })}</span>
            <span className="text-[var(--text-3)]">{t('health.total', { count: healthStatus.total })}</span>
          </div>
          {healthStatus.connectors.length > 0 && (
            <div className="space-y-2">
              {healthStatus.connectors.map((c: any, i: number) => (
                <div
                  key={i}
                  className="flex items-center justify-between rounded-[10px] border border-[var(--border)] bg-[var(--surface-2)] p-2 text-sm"
                >
                  <div className="flex items-center gap-2">
                    <span className="h-2 w-2 rounded-full" style={{ background: c.status === 'healthy' ? 'var(--ok)' : 'var(--danger)' }}></span>
                    <span className="font-medium text-[var(--text)]">{c.name}</span>
                    <span className="text-xs text-[var(--text-3)]">{c.type}</span>
                  </div>
                  <div className="flex items-center gap-3 text-xs">
                    <span className="text-[var(--text-3)]">{c.latencyMs}ms</span>
                    <span style={{ color: c.status === 'healthy' ? 'var(--ok)' : 'var(--danger)' }}>{c.message}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      {loading ? (
        /* Skeleton loading state */
        <div className="grid grid-cols-1 gap-[14px] sm:grid-cols-2 xl:grid-cols-3">
          {[1, 2, 3].map((i) => (
            <Card key={i} className="animate-pulse p-[18px]">
              <div className="mb-[14px] flex items-start gap-3">
                <div className="h-[42px] w-[42px] rounded-[11px] bg-[var(--surface-2)]" />
                <div className="flex-1 space-y-2 pt-1">
                  <div className="h-4 w-32 rounded bg-[var(--surface-2)]" />
                  <div className="h-3 w-44 rounded bg-[var(--surface-2)]" />
                </div>
                <div className="h-5 w-12 rounded bg-[var(--surface-2)]" />
              </div>
              <div className="flex items-center justify-between border-t border-[var(--border)] pt-[13px]">
                <div className="flex gap-4">
                  <div className="h-7 w-10 rounded bg-[var(--surface-2)]" />
                  <div className="h-7 w-10 rounded bg-[var(--surface-2)]" />
                </div>
                <div className="h-5 w-16 rounded-full bg-[var(--surface-2)]" />
              </div>
            </Card>
          ))}
        </div>
      ) : list.length === 0 && restrictedForMe ? (
        <div className="rounded-[14px] border border-dashed border-[var(--border-strong)] px-6 py-16 text-center" data-testid="nothing-shared">
          <p className="mb-6 text-sm text-[var(--text-3)]">{t('empty.nothingShared')}</p>
          {canCreate && (
            <Link href="/connectors/new" className={cn(buttonVariants({ variant: 'primary', size: 'md' }))}>
              <PlusIcon />
              {t('add')}
            </Link>
          )}
        </div>
      ) : list.length === 0 ? (
        <div className="rounded-[14px] border border-dashed border-[var(--border-strong)] py-16 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-[var(--brand-tint)]">
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="var(--brand)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17 21v-2a1 1 0 0 1-1-1v-1a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v1a1 1 0 0 1-1 1" />
              <path d="M19 15V6.5a1 1 0 0 0-7 0v11a1 1 0 0 1-7 0V9" />
              <path d="M21 21v-2h-4" />
              <path d="M3 5v2a1 1 0 0 0 1 1h1a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2H4a1 1 0 0 0-1 1" />
              <path d="M7 5H3" />
            </svg>
          </div>
          <h3 className="mb-2 text-lg font-semibold text-[var(--text)]">{t('empty.title')}</h3>
          <p className="mb-2 text-sm text-[var(--text-3)]">
            {t('empty.description')}
          </p>
          <p className="mb-6 text-xs text-[var(--text-3)]">
            {t('empty.supports', {
              types: SUPPORTED_TYPES.map((s) => (s.type === 'DATABASE' || s.type === 'EMAIL' ? typeLabel(s.type) : s.label)).join(', '),
            })}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            {canCreate && (
              <Link href="/connectors/new" className={cn(buttonVariants({ variant: 'primary', size: 'md' }))}>
                <PlusIcon />
                {t('add')}
              </Link>
            )}
            <Link href="/connectors/store" className={cn(buttonVariants({ variant: 'secondary', size: 'md' }))}>
              <StoreIcon />
              {t('empty.browse')}
            </Link>
            {canCreate && (
              <Button variant="secondary" size="md" onClick={() => setShowImportModal(true)}>
                <UploadIcon size={14} />
                {t('empty.importBackup')}
              </Button>
            )}
          </div>
        </div>
      ) : (
        <>
          {/* Search and Filter bar */}
          <div className="mb-[18px] flex flex-wrap items-center gap-[10px]">
            <div className="relative min-w-[200px] flex-1">
              <SearchIcon />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('filter.placeholder')}
                aria-label={t('filter.label')}
                className="h-9 w-full rounded-[9px] border border-[var(--border)] bg-[var(--surface)] pl-9 pr-3 text-[13px] text-[var(--text)] placeholder:text-[var(--text-3)]"
              />
            </div>
            <AppSelect
              value={typeFilter}
              onValueChange={setTypeFilter}
              className="h-9 rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-3 text-[13px] text-[var(--text)]"
              options={[
                { value: '', label: t('filter.allTypes') },
                { value: 'REST', label: 'REST' },
                { value: 'SOAP', label: 'SOAP' },
                { value: 'GRAPHQL', label: 'GraphQL' },
                { value: 'GRPC', label: 'gRPC' },
                { value: 'ODATA', label: 'OData' },
                { value: 'MCP', label: 'MCP' },
                { value: 'DATABASE', label: typeLabel('DATABASE') },
                { value: 'EMAIL', label: typeLabel('EMAIL') },
              ]}
            />
            <span className="text-[13px] text-[var(--text-3)]">
              {t('filter.count', { count: filtered.length })}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-[14px] sm:grid-cols-2 xl:grid-cols-3">
            {filtered.map((c) => {
              const tone: Tone = TYPE_TONE[c.type] ?? 'neutral';
              // Owner or admin: the card's actions all write, and the API
              // answers 403 to anyone else.
              const canManage = canManageConnector(user, c);
              const paused = !c.isActive && pausedByPlan.has(c.id);
              const canImportSpec = c.type === 'REST' || c.type === 'GRAPHQL' || c.type === 'SOAP';
              // Admins of a workspace with several members; undefined otherwise
              // and while loading, null for a former member.
              const owner = ownerOf(c.userId);
              return (
                <Card
                  key={c.id}
                  className="group relative flex flex-col p-[18px] transition-[border-color,box-shadow] hover:border-[var(--border-strong)] hover:shadow-[var(--shadow)]"
                >
                  <Link href={`/connectors/${c.id}`} className="absolute inset-0 z-0" aria-label={c.name} />
                  <div className="relative z-0 mb-[14px] flex items-start gap-3 pointer-events-none">
                    <ConnectorLogo icon={c.icon} name={c.name} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-[14.5px] font-semibold text-[var(--text)]">{c.name}</span>
                      </div>
                      {c.baseUrl && (
                        <div className="mt-0.5 truncate font-mono text-[12px] text-[var(--text-3)]">{c.baseUrl}</div>
                      )}
                      {owner !== undefined && (
                        <div className="mt-0.5 truncate text-[12px] text-[var(--text-3)]" data-testid="connector-owner">
                          {owner === null ? t('card.ownerGone') : t('card.owner', { name: owner })}
                        </div>
                      )}
                    </div>
                    <Badge tone={tone} className="flex-shrink-0">{typeLabel(c.type)}</Badge>
                  </div>
                  <div className="relative z-0 mt-auto flex items-center justify-between border-t border-[var(--border)] pt-[13px] pointer-events-none">
                    {/* min-w-0 lets a long auth type truncate instead of pushing the pills off the card. */}
                    <div className="flex min-w-0 gap-4">
                      <div>
                        <div className="text-[11px] text-[var(--text-3)]">{t('card.tools')}</div>
                        <div className="text-[14px] font-semibold text-[var(--text)]">{c.tools?.length || 0}</div>
                      </div>
                      {/* Not part of the reduced view (memberView). */}
                      {!c.memberView && (
                        <div className="min-w-0">
                          <div className="text-[11px] text-[var(--text-3)]">{t('card.auth')}</div>
                          <div className="truncate text-[14px] font-semibold text-[var(--text)]">{authTypeLabel(c.authType)}</div>
                        </div>
                      )}
                    </div>
                    {paused ? (
                      <PausedByPlanBadge className="flex-shrink-0" />
                    ) : (
                      <StatusPill
                        tone={c.isActive ? 'success' : 'neutral'}
                        dot={c.isActive ? 'var(--ok)' : 'var(--text-3)'}
                      >
                        {c.isActive ? t('card.active') : t('card.inactive')}
                      </StatusPill>
                    )}
                    <SetupStatusPill status={c.setupStatus} />
                    <AuthStatusPill connector={c} />
                  </div>
                  {/* Hover actions (above the full-card link) */}
                  {canManage && (
                  <div className="relative z-10 mt-[14px] flex gap-2 sm:opacity-0 sm:transition-opacity sm:group-hover:opacity-100 sm:group-focus-within:opacity-100">
                    {paused && (
                      <Button size="sm" onClick={() => handleActivate(c)} disabled={activating === c.id}>
                        {tSwap('activate')}
                      </Button>
                    )}
                    {canImportSpec && (
                      <Button variant="secondary" size="sm" onClick={() => handleImportSpec(c.id)}>
                        {t('card.importSpec')}
                      </Button>
                    )}
                    <Button variant="outlineDanger" size="sm" onClick={() => setDeleteConfirm({ id: c.id, name: c.name })}>
                      {t('card.delete')}
                    </Button>
                  </div>
                  )}
                </Card>
              );
            })}

            {/* Add a connector tile */}
            {canCreate && (
              <Link
                href="/connectors/new"
                className={cn(
                  'flex min-h-[140px] flex-col items-center justify-center gap-2 rounded-[14px] border-[1.5px] border-dashed border-[var(--border-strong)] p-[18px] text-[var(--text-2)]',
                  'transition-colors hover:border-[var(--brand)] hover:bg-[var(--brand-tint)] hover:text-[var(--brand)]'
                )}
              >
                <span className="flex h-[38px] w-[38px] items-center justify-center rounded-[10px] bg-[var(--surface-2)]">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
                </span>
                <span className="text-[13px] font-semibold">{t('addTile.title')}</span>
                <span className="text-[12px] text-[var(--text-3)]">{t('addTile.hint')}</span>
              </Link>
            )}
          </div>
        </>
      )}
    </AppShell>
  );
}

/* SVG Icon Components */

function PlusIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12h14" />
      <path d="M12 5v14" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="var(--text-3)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2">
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
    </svg>
  );
}

function HeartPulseIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
      <path d="M3.22 12H9.5l.5-1 2 4.5 2-7 1.5 3.5h5.27" />
    </svg>
  );
}

function DownloadIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" x2="12" y1="15" y2="3" />
    </svg>
  );
}

function UploadIcon({ size = 15 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" x2="12" y1="3" y2="15" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </svg>
  );
}

function StoreIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="m2 7 4.41-4.41A2 2 0 0 1 7.83 2h8.34a2 2 0 0 1 1.42.59L22 7" />
      <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
      <path d="M15 22v-4a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v4" />
      <path d="M2 7h20" />
      <path d="M22 7v3a2 2 0 0 1-2 2a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 16 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 12 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 8 12a2.7 2.7 0 0 1-1.59-.63.7.7 0 0 0-.82 0A2.7 2.7 0 0 1 4 12a2 2 0 0 1-2-2V7" />
    </svg>
  );
}
