'use client';

import { useTranslations } from 'next-intl';
import { cn } from '@/lib/utils';

/** Calls per day as bars, failed calls in red. */
export function DailyTimeline({
  daily,
}: {
  daily: Array<{ date: string; success: number; error: number; timeout: number }>;
}) {
  const t = useTranslations('analytics.timeline');
  const max = Math.max(1, ...daily.map((d) => d.success + d.error + d.timeout));
  // Thin the x-axis labels so they don't overlap on 30/90-day ranges. The
  // labels are centred under a column a few pixels wide, so the ones at the
  // very ends would hang off the chart: the offset keeps them inboard, and
  // every other label is dropped on a phone, where there is half the room.
  const labelEvery = Math.max(1, Math.ceil(daily.length / 8));
  const labelOffset = Math.floor(labelEvery / 2);
  return (
    <div className="flex h-[170px] items-end gap-1 sm:gap-1.5">
      {daily.map((d, i) => {
        const total = d.success + d.error + d.timeout;
        const errored = d.error + d.timeout;
        const height = (total / max) * 100;
        const errorPct = total > 0 ? (errored / total) * 100 : 0;
        const labelIndex = (i - labelOffset) / labelEvery;
        const showLabel = labelEvery === 1 || (Number.isInteger(labelIndex) && labelIndex >= 0);
        return (
          <div
            key={d.date}
            className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-2"
            title={
              errored > 0
                ? t('dayTitleWithErrors', { date: d.date, total, errors: errored })
                : t('dayTitle', { date: d.date, total })
            }
          >
            <div className="flex h-[140px] w-full items-end">
              {total === 0 ? (
                <div className="mx-auto h-px w-[62%] bg-[var(--border)]" />
              ) : (
                <div
                  className="relative mx-auto w-[62%] rounded-t-[5px] bg-[var(--brand)]"
                  style={{ height: `${Math.max(height, 4)}%`, minHeight: 6 }}
                >
                  {errorPct > 0 && (
                    <div
                      className="absolute inset-x-0 top-0 rounded-t-[5px] bg-[var(--danger)]"
                      style={{ height: `${errorPct}%` }}
                    />
                  )}
                </div>
              )}
            </div>
            <span
              className={cn(
                'h-3 max-w-full overflow-visible whitespace-nowrap text-[10px] text-[var(--text-3)]',
                showLabel && labelEvery > 1 && labelIndex % 2 === 1 && 'max-sm:invisible'
              )}
            >
              {showLabel ? d.date.slice(5) : ''}
            </span>
          </div>
        );
      })}
    </div>
  );
}
