import { useTranslations } from 'next-intl';

export interface GrpcTls {
  ca?: string;
  cert?: string;
  key?: string;
  remove?: boolean;
}

/** Empty inputs keep any stored credentials. A replacement is a complete set. */
export function grpcCredentials(input: GrpcTls, pairError: string) {
  if (input.remove) return { authType: 'NONE', authConfig: {} };
  const ca = input.ca?.trim() || undefined;
  const cert = input.cert?.trim() || undefined;
  const key = input.key?.trim() || undefined;
  if (!!cert !== !!key) throw new Error(pairError);
  if (!ca && !cert) return {};
  return { authType: 'CERTIFICATE', authConfig: { ca, cert, key } };
}

export function GrpcTlsFields({
  value,
  onChange,
  stored,
}: {
  value: GrpcTls;
  onChange: (value: GrpcTls) => void;
  stored?: boolean;
}) {
  const t = useTranslations('grpc');
  return (
    <details className="space-y-3 text-[12.5px]">
      <summary className="cursor-pointer font-medium">{t('tls')}</summary>
      <p className="text-[var(--text-3)]">{stored ? t('replace') : t('tlsHint')}</p>
      {stored && (
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={!!value.remove}
            onChange={(e) => onChange({ remove: e.target.checked })}
          />
          {t('remove')}
        </label>
      )}
      {!value.remove && (['ca', 'cert', 'key'] as const).map((field) => (
        <label key={field} className="block font-medium">
          {t(field)}
          <textarea
            rows={3}
            spellCheck={false}
            autoComplete="off"
            value={value[field] ?? ''}
            onChange={(e) => onChange({ ...value, [field]: e.target.value })}
            className="mt-1 block w-full rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 font-mono text-xs"
          />
        </label>
      ))}
    </details>
  );
}

export type GrpcSource = { mode: 'reflection' } | { mode: 'later' } | { mode: 'file'; file?: File };

/** Reflection is selected explicitly. An empty or unreadable file must never trigger it. */
export async function readGrpcSource(source: GrpcSource, fileError: string) {
  if (source.mode === 'later') return;
  if (source.mode === 'reflection') return { source: 'grpc' };
  if (!source.file || source.file.size > 1024 * 1024) throw new Error(fileError);
  const content = await source.file.text();
  if (!content.trim()) throw new Error(fileError);
  return { source: 'grpc', content };
}

export function GrpcSourceFields({
  value,
  onChange,
  allowLater,
}: {
  value: GrpcSource;
  onChange: (source: GrpcSource) => void;
  allowLater?: boolean;
}) {
  const t = useTranslations('grpc');
  return (
    <fieldset className="min-w-0 space-y-2 text-[12.5px]">
      <legend className="font-medium">{t('source')}</legend>
      <div className="flex flex-wrap gap-4">
        {(['reflection', 'file', 'later'] as const).map((mode) =>
          (mode !== 'later' || allowLater) && (
            <label key={mode} className="flex items-center gap-2">
              <input
                type="radio"
                name="grpcSource"
                checked={value.mode === mode}
                onChange={() => onChange({ mode })}
              />
              {t(mode)}
            </label>
          ),
        )}
      </div>
      {value.mode === 'file' && (
        <input
          type="file"
          accept=".proto"
          required
          aria-label={t('chooseFile')}
          onChange={(e) => onChange({ mode: 'file', file: e.target.files?.[0] })}
          className="w-full rounded-[9px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2"
        />
      )}
      <p className="text-[var(--text-3)]">{t('unary')}</p>
    </fieldset>
  );
}
