'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';

const TABS = [
  { id: 'overview', href: '/analytics' },
  { id: 'report', href: '/analytics/report' },
] as const;

/** Overview and usage report. For administrators: nobody else can open the report. */
export function AnalyticsTabs({ active }: { active: (typeof TABS)[number]['id'] }) {
  const t = useTranslations('analytics.tabs');
  return (
    <nav aria-label={t('label')} className="flex gap-1 border-b border-[var(--border)]">
      {TABS.map((tab) => (
        <Link
          key={tab.id}
          href={tab.href}
          aria-current={tab.id === active ? 'page' : undefined}
          className={cn(
            '-mb-px border-b-2 px-3 py-2 text-[13px] font-semibold transition-colors',
            tab.id === active
              ? 'border-[var(--brand)] text-[var(--text)]'
              : 'border-transparent text-[var(--text-2)] hover:text-[var(--text)]',
          )}
        >
          {t(tab.id)}
        </Link>
      ))}
    </nav>
  );
}
