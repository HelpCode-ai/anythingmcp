/**
 * Read an on/off environment flag whose default depends on the deployment
 * (typically on for AnythingMCP Cloud, off for self-hosted). `on`, `true`,
 * `1` and `yes` turn it on; `off`, `false`, `0` and `no` turn it off; anything
 * else (including unset) keeps the default.
 */
export function envFlag(value: string | undefined | null, defaultOn: boolean): boolean {
  const v = (value ?? '').trim().toLowerCase();
  if (v === 'on' || v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'off' || v === 'false' || v === '0' || v === 'no') return false;
  return defaultOn;
}
