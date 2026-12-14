import { cn } from '@/lib/utils';

export interface EmptyStateProps {
  icon?: React.ReactNode;
  title: string;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  variant?: 'page' | 'inline';
  headingLevel?: 2 | 3;
  className?: string;
  'data-testid'?: string;
  headingProps?: React.HTMLAttributes<HTMLHeadingElement> & { 'data-testid'?: string };
}

/**
 * EmptyState — shared empty-state presentation for full-page and inline card/section states.
 */
export function EmptyState({
  icon,
  title,
  description,
  actions,
  variant = 'page',
  headingLevel = 3,
  className,
  'data-testid': dataTestId,
  headingProps,
}: EmptyStateProps) {
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  const isPage = variant === 'page';

  return (
    <div
      data-testid={dataTestId}
      className={cn(
        'flex flex-col items-center justify-center text-center',
        isPage
          ? 'rounded-[14px] border border-dashed border-[var(--border-strong)] px-4 py-12 sm:px-6 sm:py-16'
          : 'px-4 py-6',
        className
      )}
    >
      {icon != null && (
        <div
          aria-hidden="true"
          className={cn(
            'flex flex-shrink-0 items-center justify-center',
            isPage
              ? 'mb-4 h-14 w-14 rounded-2xl bg-[var(--brand-tint)] text-[var(--brand)]'
              : 'mb-2.5 h-10 w-10 rounded-xl bg-[var(--surface-2)] text-[var(--text-2)]'
          )}
        >
          {icon}
        </div>
      )}

      <Heading
        {...headingProps}
        className={cn(
          'font-semibold text-[var(--text)]',
          isPage ? 'text-base sm:text-lg' : 'text-sm',
          headingProps?.className
        )}
      >
        {title}
      </Heading>

      {description != null && (
        <div
          className={cn(
            'text-[var(--text-3)]',
            isPage
              ? 'mt-1.5 max-w-[48ch] text-sm'
              : 'mt-1 max-w-[46ch] text-[13px]'
          )}
        >
          {description}
        </div>
      )}

      {actions != null && (
        <div
          className={cn(
            'flex flex-wrap items-center justify-center',
            isPage ? 'mt-6 gap-3' : 'mt-4 gap-2'
          )}
        >
          {actions}
        </div>
      )}
    </div>
  );
}
