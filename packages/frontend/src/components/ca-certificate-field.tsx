import { useTranslations } from 'next-intl';
import type { CaCertificateProblem } from '@/lib/ca-certificate';
import { cn } from '@/lib/utils';

/**
 * The CA certificate of a PostgreSQL connector. A stored one is never sent to
 * the browser: `stored` only says that it is there, to replace or remove.
 */
export function CaCertificateField({
  value,
  onChange,
  problem,
  stored = false,
  remove = false,
  onRemoveChange,
}: {
  value: string;
  onChange: (value: string) => void;
  problem: CaCertificateProblem | null;
  stored?: boolean;
  remove?: boolean;
  onRemoveChange?: (remove: boolean) => void;
}) {
  const t = useTranslations('caCertificate');
  return (
    <div>
      <label htmlFor="caCertificate" className="mb-1 block text-sm font-medium text-[var(--text)]">
        {t('label')}
        <span className="ml-1 font-normal text-[var(--text-3)]">{t('optional')}</span>
      </label>
      {stored && (
        <label className="mb-2 flex items-center gap-2 text-sm">
          <input type="checkbox" checked={remove} onChange={(e) => onRemoveChange?.(e.target.checked)} />
          {t('remove')}
        </label>
      )}
      {!remove && (
        <textarea
          id="caCertificate"
          rows={4}
          spellCheck={false}
          autoComplete="off"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={stored ? t('stored') : '-----BEGIN CERTIFICATE-----'}
          aria-invalid={!!problem}
          aria-describedby={problem ? 'caCertificate-error caCertificate-hint' : 'caCertificate-hint'}
          className={cn(
            'block w-full rounded-[9px] border bg-[var(--surface)] px-3 py-2 font-mono text-xs text-[var(--text)] placeholder:text-[var(--text-3)] focus:outline-none',
            problem ? 'border-[var(--danger)]' : 'border-[var(--border)] focus:border-[var(--border-strong)]',
          )}
        />
      )}
      {problem && (
        <p id="caCertificate-error" role="alert" className="mt-1 text-xs text-[var(--danger)]">
          {t(`problem.${problem}`)}
        </p>
      )}
      <p id="caCertificate-hint" className="mt-1.5 text-[11.5px] text-[var(--text-3)]">
        {t('hint')}
      </p>
    </div>
  );
}
