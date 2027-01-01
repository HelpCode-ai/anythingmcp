'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { organizations } from '@/lib/api';
import { DeleteWorkspaceDialog } from '@/components/delete-workspace-dialog';

/**
 * On the licence wall, for administrators: delete the workspace whose plan or
 * trial has ended, with the confirmation of the organization settings. It
 * opens here, so no page behind the wall has to.
 */
export function WallDeleteWorkspace({
  token,
  fallbackName,
  className,
}: {
  token: string;
  fallbackName: string;
  /** The look of the "Delete your account" link beside it. */
  className: string;
}) {
  const t = useTranslations('licenseWall.deleteWorkspace');
  const [name, setName] = useState<string | null>(null);

  // The name as the server has it now: it is what the server compares with.
  const open = async () => {
    const current = await organizations.getCurrent(token).catch(() => null);
    setName(current?.name ?? fallbackName);
  };

  return (
    <>
      <button type="button" onClick={open} className={className}>
        {t('action')}
      </button>
      <DeleteWorkspaceDialog
        open={name !== null}
        onClose={() => setName(null)}
        name={name ?? ''}
        returnPath="/"
        texts="licenseWall.deleteWorkspace"
        overWall
      />
    </>
  );
}
