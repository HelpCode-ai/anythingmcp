'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import * as Dialog from '@radix-ui/react-dialog';
import { organizations } from '@/lib/api';
import { useAuth } from '@/lib/auth-context';
import { ActiveSubscriptionNotice, subscribedWorkspacesOf, type SubscribedWorkspace } from '@/components/active-subscription-notice';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * Deletes the workspace in use, once its name has been typed. The one
 * confirmation for both places that offer it: the organization settings and
 * the licence wall. The server checks the name, the administrator role and
 * for a running subscription again.
 */
export function DeleteWorkspaceDialog({
  open,
  onClose,
  name,
  returnPath,
  texts,
  overWall = false,
}: {
  open: boolean;
  onClose: () => void;
  name: string;
  /** Page to come back to after cancelling a subscription at Stripe. */
  returnPath: string;
  /** Where the dialog's words are; both have the same keys. */
  texts: 'settingsOrg.deleteDialog' | 'licenseWall.deleteWorkspace';
  /** Above the licence wall, which covers every other dialog. */
  overWall?: boolean;
}) {
  const t = useTranslations(texts);
  const { token, replaceSession } = useAuth();
  const [confirmName, setConfirmName] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [subscribed, setSubscribed] = useState<SubscribedWorkspace[] | null>(null);
  const confirmed = !!name.trim() && confirmName.trim() === name.trim();

  const close = () => {
    setConfirmName('');
    setError(null);
    setSubscribed(null);
    setDeleting(false);
    onClose();
  };

  const submit = async () => {
    if (!token || !confirmed) return;
    setDeleting(true);
    setError(null);
    setSubscribed(null);
    try {
      const result = await organizations.deleteCurrent({ confirmName: confirmName.trim() }, token);
      replaceSession(result.accessToken, result.user, result.organization?.name ?? null);
      window.location.href = '/';
    } catch (err: any) {
      const blocking = subscribedWorkspacesOf(err);
      if (blocking && blocking.length > 0) setSubscribed(blocking);
      else setError(err?.message || t('failed'));
      setDeleting(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className={cn('fixed inset-0 bg-black/50', overWall ? 'z-[10000]' : 'z-50')} />
        <Dialog.Content
          className={cn(
            'fixed left-1/2 top-1/2 max-h-[85dvh] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[14px] border border-[var(--border)] bg-[var(--surface)] p-6 shadow-[var(--shadow)]',
            overWall ? 'z-[10000]' : 'z-50',
          )}
        >
          <Dialog.Title className="text-base font-semibold text-[var(--text)] mb-2">{t('title')}</Dialog.Title>
          <Dialog.Description className="text-sm text-[var(--text-2)] mb-4">
            {t.rich('description', { name, strong: (chunks) => <strong>{chunks}</strong> })}
          </Dialog.Description>

          <div className="space-y-3">
            <div>
              <label htmlFor="delete-workspace-name" className="block text-[12.5px] font-medium text-[var(--text-2)] mb-1">
                {t.rich('typeConfirm', { name, code: (chunks) => <code className="font-mono">{chunks}</code> })}
              </label>
              <input
                id="delete-workspace-name"
                type="text"
                value={confirmName}
                onChange={(e) => setConfirmName(e.target.value)}
                className="w-full h-9 rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-3 text-sm text-[var(--text)] outline-none focus:border-[var(--brand)]"
                autoComplete="off"
                placeholder={name}
              />
            </div>
            {error && <p role="alert" className="text-sm text-[var(--danger)]">{error}</p>}
            {subscribed && <ActiveSubscriptionNotice workspaces={subscribed} returnPath={returnPath} />}
          </div>

          <div className="flex gap-2 justify-end mt-6">
            <Dialog.Close asChild>
              <Button variant="secondary">{t('cancel')}</Button>
            </Dialog.Close>
            <Button variant="danger" onClick={submit} disabled={deleting || !confirmed}>
              {deleting ? t('deleting') : t('submit')}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
