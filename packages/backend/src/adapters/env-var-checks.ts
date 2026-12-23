import { describeAdapterEnvVars, describeEnvVarOptions, EnvVarDescriptor, withEnvVarDefaults } from './env-var-meta';
import { addressFix, describeAddressFix, withMissingScheme } from './address-fix';
import { caCertificateProblem, normalizeCaCertificate } from '../common/ca-certificate.util';
import { normalizeWooCommerceUrl } from './woocommerce-setup';

/**
 * Values that cannot be what the user meant, refused field by field before a
 * catalog connector is checked, installed or edited.
 *
 * WHY. Three shapes reached production connectors and failed every call:
 *  - the example left in a field: a MySQL host saved as the literal `host`
 *    failed with "Host not found: 'host' could not be resolved";
 *  - a value the adapter's own pattern refuses, saved through a path that did
 *    not check it (the dashboard's variable editor): an Odoo address with
 *    `/web` after the host, a Bitrix24 CRM page instead of the webhook URL;
 *  - a key pasted two or three times into one field (an Odoo key of 3 × 40
 *    characters).
 *
 * Every rule is conservative: it matches only values no real host, address or
 * key can have. A subdomain of example.com is NOT refused (tests and demo
 * setups use them); a single-label host such as `erp` is NOT refused
 * (self-hosted servers reach services by that name).
 */

/** Words that stand for a host in docs and forms. Matched as the whole host. */
const PLACEHOLDER_HOSTS = new Set([
  'host',
  'hostname',
  'server',
  'servername',
  'domain',
  'ip',
  'ip-address',
  'ipaddress',
  'example.com',
  'www.example.com',
  'example.org',
  'www.example.org',
  'example.net',
  'www.example.net',
]);

/** `your-host`, `yourdomain`, `your_company`: a label written for the reader to replace. */
const YOUR_LABEL =
  /^your[-_]?(?:host(?:name)?|domain|server|company|store|shop|instance|tenant|subdomain|site|org(?:anization)?|account|portal|url|ip)s?$/i;

/**
 * Real domains whose labels look like a placeholder: Hetzner runs its mail
 * and web hosting on your-server.de (mail.your-server.de, wwwNNN.your-server.de).
 */
const REAL_YOUR_DOMAINS = ['your-server.de'];

function isRealYourDomain(host: string): boolean {
  return REAL_YOUR_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

/** Whole values that are a note, not a value. */
const PLACEHOLDER_VALUE =
  /^(?:todo|tbd|tba|changeme|change[-_ ]?me|placeholder|replace[-_ ]?me|fill[-_ ]?me|x{3,}|\.{3}|…|<[^<>]+>|\[[^[\]]+\]|null|undefined)$/i;

/** `your-api-key`, `YOUR_TOKEN`, `my_secret`: the name of the value instead of the value. */
const NAMED_SECRET =
  /^(?:your|my)[-_ ]?(?:api[-_ ]?)?(?:key|token|secret|password|pass|client[-_ ]?(?:id|secret)|access[-_ ]?token|bot[-_ ]?token)$/i;

/** `PASTE_KEY_HERE`, `your_api_key_here`, `insert token here`. Letters only: real keys carry digits. */
const HERE_VALUE = /^[a-z][a-z_\- ]*[-_ ]here$/i;

/** Names that hold an address even when the adapter does not put them in the base URL. */
const ADDRESS_NAME = /(?:^|_)(?:HOST|HOSTNAME|URL|SERVER|DOMAIN|ENDPOINT|ADDRESS)(?:_|$)/;

function hostOf(value: string): string | undefined {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;
  try {
    return new URL(withScheme).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Why `value` is a placeholder rather than a real value, or undefined.
 * `field` says what kind of value the field holds.
 */
export function placeholderReason(value: string, field: 'address' | 'credential'): string | undefined {
  const text = value.trim();
  if (!text) return undefined;
  if (PLACEHOLDER_VALUE.test(text) || HERE_VALUE.test(text)) {
    return 'still holds the example text from the instructions';
  }
  if (field === 'credential') {
    return NAMED_SECRET.test(text) ? 'still holds the example text from the instructions' : undefined;
  }
  const lower = text.toLowerCase();
  if (PLACEHOLDER_HOSTS.has(lower) || YOUR_LABEL.test(lower)) {
    return `holds "${text}", the word from the instructions, not the real address`;
  }
  const host = hostOf(text);
  if (!host) return undefined;
  if (PLACEHOLDER_HOSTS.has(host)) {
    return `points at ${host}, the example from the instructions, not the real address`;
  }
  if (!isRealYourDomain(host) && host.split('.').some((label) => YOUR_LABEL.test(label))) {
    return `points at ${host}, the example from the instructions, not the real address`;
  }
  return undefined;
}

/**
 * True when `value` is one string repeated two or more times back to back
 * (`abcabc`), the shape a key pasted more than once has. Only exact
 * repetition counts, of a unit long enough to be a key: `aaaaaaaa` or
 * `abab` in a short value are left alone.
 */
export function isRepeatedPaste(value: string): boolean {
  const text = value.trim();
  const n = text.length;
  if (n < 16) return false;
  for (let unit = 8; unit <= n / 2; unit++) {
    if (n % unit !== 0) continue;
    const piece = text.slice(0, unit);
    if (piece.repeat(n / unit) === text) {
      // A unit that is itself one character repeated (`--------`) is padding, not a key.
      return !/^(.)\1*$/.test(piece);
    }
  }
  return false;
}

function matchesPattern(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    // A broken pattern never blocks a save.
    return true;
  }
}

/**
 * Per-variable clean-ups applied before a value is checked and stored, for
 * shapes that working connectors were saved with and that mean exactly one
 * thing. Normalising beats refusing: the value the user pasted works, and the
 * stored one is what is used.
 *
 * (The tenant pasted as a whole address, `acme.weclapp.com`, is handled for
 * every adapter by normalizeSubdomainVariables in base-url-variable.util.ts.)
 */
const NORMALISERS: Record<string, Record<string, (value: string) => string>> = {
  // A bot token has no whitespace; one copied from a chat or a PDF can carry
  // spaces after the colon or inside (`123: AAH… …`).
  'telegram-bot': {
    TELEGRAM_BOT_TOKEN: (v) => v.replace(/\s+/g, ''),
  },
  // The webhook URL is everything up to `/rest/<user_id>/<code>/`; a method
  // name copied with it (`…/crm.deal.list.json?ID=1`) is cut off, because
  // the tools append their own.
  bitrix24: {
    BITRIX24_WEBHOOK_URL: (v) => {
      const m = /^(.*?\/rest\/\d+\/[A-Za-z0-9_-]+)(?:[/?#].*)?$/.exec(v.trim());
      return m ? `${m[1]}/` : v;
    },
  },
  // What the browser shows in WordPress (`/wp-admin/…`, `/wp-json/wc/v3`,
  // `/wp-login.php`, a query, a trailing slash) cut back to the site's
  // address, with https://. A subfolder stays; the setup check asks the site
  // whether it is WordPress's (woocommerce-setup.ts).
  woocommerce: {
    WOOCOMMERCE_URL: normalizeWooCommerceUrl,
  },
  // A Shopify store as the browser shows it, cut back to the myshopify name
  // the API address is built from: `acme-shop.myshopify.com`, and the admin
  // address `admin.shopify.com/store/acme-shop/orders`, which is on another
  // host and so not covered by normalizeSubdomainVariables.
  shopify: {
    SHOPIFY_STORE: normalizeShopifyStore,
  },
  // The host of a white-label HERO instance, pasted as the login page or the
  // whole API address (`https://login.sonepar-hero.de/api/external/v7/graphql`),
  // cut back to the host the API address is built from. https and the API
  // path come from the adapter, never from the value.
  'hero-software': {
    HERO_API_HOST: (v) => hostOf(v) ?? v,
  },
};

/**
 * `acme-shop` for `Acme-Shop`, `acme-shop.myshopify.com`,
 * `https://acme-shop.myshopify.com/admin` and
 * `https://admin.shopify.com/store/acme-shop/products?x=1`. Anything else (a
 * custom domain, free text) comes back as typed, for the field's pattern to
 * refuse.
 */
export function normalizeShopifyStore(value: string): string {
  const text = value.trim();
  const admin = /^(?:https?:\/\/)?admin\.shopify\.com\/store\/([A-Za-z0-9][A-Za-z0-9-]*)(?:[/?#]|$)/i.exec(text);
  if (admin) return admin[1].toLowerCase();
  const own = /^(?:https?:\/\/)?([A-Za-z0-9][A-Za-z0-9-]*)\.myshopify\.com(?:[/?#:]|$)/i.exec(text);
  if (own) return own[1].toLowerCase();
  return /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(text) ? text.toLowerCase() : value;
}

/** A readable PEM text written out cleanly; anything else as typed, for the check to refuse. */
function normalizePem(value: string): string {
  return value.trim() && !caCertificateProblem(value) ? normalizeCaCertificate(value) : value;
}

/** The adapter fields a checker needs. */
export type CheckedAdapter = Parameters<typeof describeAdapterEnvVars>[0] & { name?: string };

/** A field that holds an address and is shown back as typed (never a secret). */
function isPlainAddress(d: Pick<EnvVarDescriptor, 'name' | 'kind' | 'secret'>): boolean {
  return !d.secret && d.kind !== 'credential' && (d.kind === 'address' || ADDRESS_NAME.test(d.name));
}

/**
 * These values with the adapter's clean-ups applied (NORMALISERS) and, when
 * given the adapter rather than its slug, `https://` put in front of an
 * address typed without it where the field's pattern wants one
 * (`acme.odoo.com`, address-fix.ts), and an optional variable sent empty set
 * to its default (`envVarMeta.<VAR>.default`), so what is stored and shown
 * in the editor is what is used. A variable that was not sent is left out.
 * Values of other variables, and of adapters without clean-ups, come back
 * unchanged.
 */
export function normalizeAdapterEnvValues<T extends Record<string, unknown>>(
  adapter: string | CheckedAdapter | undefined,
  values: T,
): T {
  const slug = typeof adapter === 'string' ? adapter : adapter?.slug;
  const rules = slug ? NORMALISERS[slug] : undefined;
  let out = values;
  if (rules) {
    out = Object.fromEntries(
      Object.entries(out).map(([name, value]) => {
        const ruled = Object.prototype.hasOwnProperty.call(rules, name);
        return [name, ruled && typeof value === 'string' && value ? rules[name](value) : value];
      }),
    ) as T;
  }
  if (adapter && typeof adapter !== 'string') {
    out = withEnvVarDefaults(adapter, out);
    for (const d of describeAdapterEnvVars(adapter)) {
      const value = out[d.name];
      if (typeof value !== 'string' || !value) continue;
      if (d.format === 'pem-certificate') out = { ...out, [d.name]: normalizePem(value) };
      if (!isPlainAddress(d)) continue;
      const fixed = withMissingScheme(d.pattern, value);
      if (fixed !== value) out = { ...out, [d.name]: fixed };
    }
  }
  return out;
}

/**
 * One value as the setup stores it: the clean-ups of
 * {@link normalizeAdapterEnvValues} for this field alone (a chat install
 * checks each setting as it arrives). The adapter's own rules (NORMALISERS)
 * apply when its slug is given.
 */
export function normalizeAdapterEnvValue(d: EnvVarDescriptor, value: string, slug?: string): string {
  const rules = slug ? NORMALISERS[slug] : undefined;
  const ruled =
    rules && Object.prototype.hasOwnProperty.call(rules, d.name) && value ? rules[d.name](value) : value;
  if (d.format === 'pem-certificate') return normalizePem(ruled);
  return isPlainAddress(d) ? withMissingScheme(d.pattern, ruled) : ruled;
}

/**
 * Field-level problems with these values of a catalog connector's variables,
 * as `{ VARIABLE: message }`; empty when there is nothing to say. Only the
 * names in `only` are checked when it is given (an edit checks what it
 * changes, so a stored value never blocks an unrelated edit). Empty values
 * and names the adapter does not declare are skipped: "still empty" is told
 * elsewhere.
 */
export function checkAdapterEnvValues(
  adapter: CheckedAdapter,
  values: Record<string, unknown>,
  only?: Iterable<string>,
): Record<string, string> {
  const wanted = only ? new Set(only) : undefined;
  const out: Record<string, string> = {};
  for (const d of describeAdapterEnvVars(adapter)) {
    if (wanted && !wanted.has(d.name)) continue;
    const raw = values[d.name];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const message = checkOne(d, raw.trim());
    if (message) out[d.name] = message;
  }
  // A value wrong in itself says more than "the same as the other one".
  return { ...sameValueProblems(adapter, values, only), ...out };
}

/**
 * The variables that hold the same value as the one they must differ from
 * (`envVarMeta.<VAR>.differsFrom`), as `{ VARIABLE: message }`. Etsy answers
 * a Keystring pasted into both fields with the 403 of an app still Pending,
 * which reads as "wait" when a field has to be corrected. With `only`, a pair
 * is checked when either of its two variables is named.
 */
export function sameValueProblems(
  adapter: CheckedAdapter,
  values: Record<string, unknown>,
  only?: Iterable<string>,
): Record<string, string> {
  const wanted = only ? new Set(only) : undefined;
  const text = (name: string) => (typeof values[name] === 'string' ? (values[name] as string).trim() : '');
  const out: Record<string, string> = {};
  const descriptors = describeAdapterEnvVars(adapter);
  for (const d of descriptors) {
    if (!d.differsFrom || (wanted && !wanted.has(d.name) && !wanted.has(d.differsFrom))) continue;
    const value = text(d.name);
    if (!value || value !== text(d.differsFrom)) continue;
    out[d.name] = sameValueMessage(adapter, d, descriptors);
  }
  return out;
}

/** The setup page has the same sentence in each of its languages (`connectorSetup.field.sameValue`). */
function sameValueMessage(adapter: CheckedAdapter, d: EnvVarDescriptor, all: EnvVarDescriptor[]): string {
  const other = all.find((x) => x.name === d.differsFrom)?.label ?? d.differsFrom;
  const provider = adapter.name ?? adapter.slug;
  return (
    `${other} and ${d.label} hold the same value. ${provider} shows two different ones: ` +
    `copy the ${d.label} again from your app's page at ${provider}.`
  );
}

/**
 * The part of a refusal that names the fields refused only for holding the
 * same value as another, so the setup page can say it in the user's language.
 */
export function sameValueMark(adapter: CheckedAdapter, fields: Record<string, string>): { sameValue?: string[] } {
  const all = describeAdapterEnvVars(adapter);
  const names = all.filter((d) => d.differsFrom && fields[d.name] === sameValueMessage(adapter, d, all)).map((d) => d.name);
  return names.length > 0 ? { sameValue: names } : {};
}

function checkOne(d: EnvVarDescriptor, value: string): string | undefined {
  // Values that are still a {{VARIABLE}} are resolved later and checked there.
  if (/\{\{\s*[\w.]+\s*\}\}/.test(value)) return undefined;
  // A variable with a fixed list of choices takes one of them and nothing
  // else; a listed value needs no further check.
  if (d.options?.length) return optionProblem(d, value);
  if (d.format === 'pem-certificate') return caCertificateProblem(value)?.message;
  const isAddress = d.kind === 'address' || ADDRESS_NAME.test(d.name);
  const isCredential = d.secret || d.kind === 'credential';
  if (isAddress || isCredential) {
    const reason = placeholderReason(value, isAddress ? 'address' : 'credential');
    if (reason) {
      return `${d.label} ${reason}. Enter the real value${d.example && isAddress ? `, e.g. ${d.example}` : ''}.`;
    }
  }
  if (isCredential && isRepeatedPaste(value)) {
    return `${d.label}: this looks like the key pasted more than once. Paste it once.`;
  }
  if (d.pattern && !matchesPattern(d.pattern, value)) {
    // An address one small change away from what the pattern accepts: say
    // which change, with the value to enter (an address, never a secret).
    const fix = isPlainAddress(d) ? addressFix(d.pattern, value) : undefined;
    if (fix) return `${d.label} does not look right. ${describeAddressFix(fix)}`;
    return `${d.label} does not look right. ${d.patternMessage ?? (d.example ? `Example: ${d.example}` : d.help ?? '')}`.trim();
  }
  return undefined;
}

/**
 * Why `value` is refused for a variable with a fixed list of choices
 * (`envVarMeta.<VAR>.options`): undefined when it is one of them or the
 * variable has no list, otherwise a sentence naming the choices.
 */
export function optionProblem(d: Pick<EnvVarDescriptor, 'label' | 'options'>, value: string): string | undefined {
  if (!d.options?.length || d.options.some((o) => o.value === value)) return undefined;
  return `${d.label} must be one of: ${describeEnvVarOptions(d.options)}.`;
}

/** One sentence naming every refused field, for callers without a form. */
export function describeFieldProblems(fields: Record<string, string>): string {
  return Object.values(fields).join(' ');
}
