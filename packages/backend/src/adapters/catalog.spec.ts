import { listAdapters, getAdapter } from './catalog';
import { REQUEST_BODY_METHODS } from '../connectors/engines/rest.engine';
import { loginCredentialNeeds } from '../connectors/engines/login-token.service';
import { localMcpToolName, mcpToolPrefixOf } from '../connectors/mcp-connector-config.util';
import { EMAIL_METHODS } from '../connectors/email/email-builtins';
import { FILE_SEARCH_METHODS } from '../file-search/file-search-builtins';

const VALID_AUTH_TYPES = new Set([
  'NONE',
  'API_KEY',
  'BEARER_TOKEN',
  'BASIC_AUTH',
  'OAUTH2',
  'OAUTH1',
  'QUERY_AUTH',
  'LOGIN_TOKEN',
  'CONNECTION_STRING',
  'HMAC',
]);

const VALID_PASSWORD_HASHING_SCHEMES = new Set(['bcrypt', 'none']);
const VALID_SALT_SOURCE_TYPES = new Set(['fetch', 'static']);

// `STATIC` is intercepted by ConnectorsService / DynamicMcpTools BEFORE engine
// dispatch (returns endpointMapping.staticResponse verbatim), so it's universal
// across connector types — REST adapters can declare static "skill" or "enum
// helper" tools without ever calling an HTTP engine.
const VALID_REST_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'STATIC']);
const VALID_GRAPHQL_METHODS = new Set([
  'QUERY',
  'MUTATION',
  'SUBSCRIPTION',
  'STATIC',
  'SCHEMA',
]);

// DATABASE adapters never speak HTTP: `query` runs SQL (or a Mongo find spec),
// `mongo_schema` introspects collections, and `static` returns canned text —
// see DatabaseEngine.execute. Their `path` IS the statement, so the REST rules
// about `{placeholders}` and `${x}` do not apply to it.
const VALID_DATABASE_METHODS = new Set(['QUERY', 'STATIC', 'MONGO_SCHEMA']);
// The OData built-ins every ODATA adapter (and REST adapter with
// connector.config.odata) carries; executed by ODataEngine, not as HTTP verbs.
const VALID_ODATA_BUILTIN_METHODS = new Set([
  'ODATA_LIST_SERVICES',
  'ODATA_DESCRIBE_SERVICE',
  'ODATA_DESCRIBE_ENTITY',
  'ODATA_QUERY',
  'ODATA_GET',
]);

// EMAIL adapters speak IMAP and SMTP: their tools are the email built-ins
// (EmailEngine) plus `static` guides. No HTTP path, so no URL rules either.
const VALID_EMAIL_METHODS = new Set([...EMAIL_METHODS.map((m) => m.toUpperCase()), 'STATIC']);
const VALID_FILE_SEARCH_METHODS = new Set([...FILE_SEARCH_METHODS.map((m) => m.toUpperCase()), 'STATIC']);

/**
 * Declared tool arguments that are deliberately not sent anywhere, as
 * `"<slug>/<tool>": ["arg", ...]`, each with the reason next to it. Empty on
 * purpose: an argument the request never carries is a promise the model
 * cannot see broken, so the bar for adding one is a vendor quirk that leaves
 * no other way, written down here.
 */
const ARGS_NOT_SENT_BY_DESIGN: Record<string, string[]> = {};

/** HTTP verbs RestEngine sends as such (not `static`, not OData built-ins). */
const REST_HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Every argument name a REST tool's endpointMapping hands to RestEngine, by
 * the rules RestEngine.execute applies:
 * - `{name}` in `path` is replaced with the argument of that name;
 * - in `queryParams`, `headers` and `bodyMapping` (nested values included,
 *   `__merge` / `__file` / `__raw` markers too) a whole-string `$name` or an
 *   embedded `${name}` is resolved from the arguments;
 * - `bodyTemplate` interpolates `${name}`;
 * - a body (`bodyMapping` or `bodyTemplate`) is only built for
 *   REQUEST_BODY_METHODS, so on any other method it contributes nothing.
 */
function argumentsSent(em: Record<string, unknown>): Set<string> {
  const sent = new Set<string>();
  for (const m of String(em.path ?? '').matchAll(/\{([^{}]+)\}/g)) sent.add(m[1]);
  // `download` reads its paging and filter arguments on the server, after the
  // call: they are used, just not sent upstream (download-follow.util.ts).
  const fields: unknown[] = [em.queryParams, em.headers, em.download];
  const sendsBody = REQUEST_BODY_METHODS.has(String(em.method).toUpperCase());
  if (sendsBody) fields.push(em.bodyMapping);
  for (const field of fields) {
    const strings: Array<{ path: string; value: string }> = [];
    collectStrings(field, '', strings);
    for (const { value } of strings) {
      const full = /^\$([\w$]+)$/.exec(value);
      if (full) sent.add(full[1]);
      for (const m of value.matchAll(/\$\{([\w$]+)\}/g)) sent.add(m[1]);
    }
  }
  if (sendsBody && typeof em.bodyTemplate === 'string') {
    for (const m of em.bodyTemplate.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
      sent.add(m[1]);
    }
    // XML templates: an optional block `${?a|b}…` and a repeated block
    // `${*items}…` read their arguments too (xml-body-template.util.ts).
    for (const m of em.bodyTemplate.matchAll(/\$\{[?*]([A-Za-z_][A-Za-z0-9_|]*)\}/g)) {
      for (const name of m[1].split('|')) sent.add(name);
    }
  }
  return sent;
}

/**
 * Recursively collect every string value in an object/array, together with the
 * JSON path to that value. Used to scan endpointMapping fields for broken
 * placeholder syntax.
 */
function collectStrings(
  value: unknown,
  path: string,
  out: Array<{ path: string; value: string }>,
): void {
  if (typeof value === 'string') {
    out.push({ path, value });
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => collectStrings(v, `${path}[${i}]`, out));
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      collectStrings(v, `${path}.${k}`, out);
    }
  }
}

describe('adapter catalog', () => {
  const adapters = listAdapters();

  it('registers at least one adapter', () => {
    expect(adapters.length).toBeGreaterThan(0);
  });

  it('gives every tool a parameters object, {} when the JSON leaves it out', () => {
    for (const meta of listAdapters()) {
      for (const tool of getAdapter(meta.slug)!.tools) {
        expect(tool.parameters).toEqual(expect.any(Object));
      }
    }
    const providers = getAdapter('openrouter')!.tools.find((t) => t.name === 'openrouter_list_providers');
    expect(providers?.parameters).toEqual({});
  });

  it('has unique slugs', () => {
    const slugs = adapters.map((a) => a.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  /**
   * Category is the marketplace's filter axis: every distinct value becomes a
   * chip. `Sports` alongside `sports`, and `ecommerce` alongside `e-commerce`,
   * put the same concept behind two chips and split its adapters between them.
   * Lowercase kebab-case is the house format, so a stray capital or spelling
   * cannot quietly add a filter nobody meant to create.
   */
  it('categories are lowercase kebab-case', () => {
    const malformed = adapters
      .filter((a) => a.category && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(a.category))
      .map((a) => `${a.slug}: ${a.category}`);
    expect(malformed).toEqual([]);
  });

  it('every category is spelled one way only', () => {
    // Collapse the spellings that have actually collided before: separators
    // dropped (ecommerce/e-commerce) and singular/gerund pairs (maps/mapping).
    const key = (c: string) => c.replace(/-/g, '').replace(/ing$/, '');
    const byKey = new Map<string, Set<string>>();
    for (const a of adapters) {
      if (!a.category) continue;
      const k = key(a.category);
      byKey.set(k, (byKey.get(k) ?? new Set()).add(a.category));
    }
    const split = [...byKey.values()]
      .filter((v) => v.size > 1)
      .map((v) => [...v].sort().join(' / '));
    expect(split).toEqual([]);
  });

  /**
   * `connector_auth_cache` is written by the login-token service and by nothing
   * else: 131 OAUTH2 connectors in production, zero rows. The Etsy adapter told
   * its users their OAuth token was persisted there, which was simply untrue —
   * OAuth2 writes the refreshed pair back into the connector's own encrypted
   * authConfig. Instructions are the page a customer reads when a connector
   * misbehaves, so a wrong sentence there costs somebody an afternoon.
   */
  it('only LOGIN_TOKEN adapters claim the connector_auth_cache table', () => {
    const liars = adapters
      .map((m) => getAdapter(m.slug)!)
      .filter(
        (a) =>
          a.instructions?.includes('connector_auth_cache') &&
          a.connector.authType !== 'LOGIN_TOKEN',
      )
      .map((a) => a.slug);
    expect(liars).toEqual([]);
  });

  describe('GraphQL adapters get auto-injected builtin tools', () => {
    const graphqlAdapters = adapters
      .map((m) => getAdapter(m.slug)!)
      .filter((a) => a.connector.type === 'GRAPHQL');

    it.each(graphqlAdapters.map((a) => [a.slug, a]))(
      '%s exposes the five GraphQL builtins',
      (_slug, adapter) => {
        const names = new Set(adapter.tools.map((t) => t.name));
        expect(names.has(`${adapter.slug}_graphql_schema_url`)).toBe(true);
        expect(names.has(`${adapter.slug}_graphql_schema`)).toBe(true);
        expect(names.has(`${adapter.slug}_graphql_query`)).toBe(true);
        expect(names.has(`${adapter.slug}_graphql_mutation`)).toBe(true);
        expect(names.has(`${adapter.slug}_graphql_subscription`)).toBe(true);
      },
    );

    it.each(graphqlAdapters.map((a) => [a.slug, a]))(
      '%s _graphql_schema uses method=schema and points at the SDL URL',
      (_slug, adapter) => {
        const tool = adapter.tools.find(
          (t) => t.name === `${adapter.slug}_graphql_schema`,
        )!;
        const em = tool.endpointMapping as { method: string; path: string };
        expect(em.method).toBe('schema');
        expect(em.path).toMatch(/^https?:\/\//);
      },
    );

    it.each(graphqlAdapters.map((a) => [a.slug, a]))(
      '%s _graphql_schema_url returns a URL string via method=static',
      (_slug, adapter) => {
        const tool = adapter.tools.find(
          (t) => t.name === `${adapter.slug}_graphql_schema_url`,
        )!;
        const em = tool.endpointMapping as { method: string; path: string };
        expect(em.method).toBe('static');
        expect(em.path).toMatch(/^https?:\/\//);
      },
    );
  });

  /**
   * The install probe runs immediately after import with no arguments, and
   * its result is what the install form reports. A probe tool with an
   * unsatisfied required parameter therefore tells the user their perfectly
   * good credential does not work.
   */
  it('every probe tool can run with the arguments the probe supplies', () => {
    const broken = adapters
      .map((m) => getAdapter(m.slug)!)
      .filter((a) => a.probe)
      .map((a) => {
        const tool = a.tools.find((t) => t.name === a.probe!.tool);
        if (!tool) return `${a.slug}: probe names unknown tool ${a.probe!.tool}`;
        const required =
          ((tool.parameters as { required?: string[] })?.required ?? []);
        const supplied = new Set(Object.keys(a.probe!.params ?? {}));
        const missing = required.filter((r) => !supplied.has(r));
        return missing.length ? `${a.slug}: probe needs ${missing.join(', ')}` : null;
      })
      .filter(Boolean);
    expect(broken).toEqual([]);
  });

  /**
   * A `{UPPER_SNAKE}` segment in a path is filled from the connector's env
   * vars, which ConnectorsService merges into the tool's params at call time.
   * Undeclared, the placeholder is never filled and every call 404s against a
   * URL containing a literal brace. Three adapters (fatture-in-cloud,
   * exact-online, moneybird) put the tenant id in the path this way.
   */
  it('every env-var path placeholder is a declared env var', () => {
    const broken: string[] = [];
    for (const meta of adapters) {
      const a = getAdapter(meta.slug)!;
      const declared = new Set([
        ...(a.requiredEnvVars ?? []),
        ...(a.optionalEnvVars ?? []),
      ]);
      for (const tool of a.tools) {
        const path = String(
          (tool.endpointMapping as { path?: unknown }).path ?? '',
        );
        for (const m of path.matchAll(/\{([A-Z][A-Z0-9_]*)\}/g)) {
          if (!declared.has(m[1])) {
            broken.push(`${a.slug}/${tool.name}: {${m[1]}} is not declared`);
          }
        }
      }
    }
    expect(broken).toEqual([]);
  });

  /**
   * The reverse of the reference check further down: there, every `$x` must
   * be a declared argument; here, every declared argument must be sent. A
   * property nobody maps is accepted from the model and dropped before the
   * request, and the call still succeeds, so nothing tells the model its
   * argument did nothing (#890: MFR's create/update tools went out with an
   * empty body, Coda's bulk delete without its row ids, a "restrict to this
   * subreddit" search searched all of Reddit).
   *
   * REST tools only. GraphQL, database and MCP tools hand their arguments to
   * their engines by other rules, and OData built-ins and `static` tools do
   * not build an HTTP request from them at all.
   */
  it('every declared argument of a REST tool reaches the request', () => {
    const dropped: string[] = [];
    for (const meta of adapters) {
      const a = getAdapter(meta.slug)!;
      if (a.connector.type !== 'REST') continue;
      for (const tool of a.tools) {
        const em = tool.endpointMapping as Record<string, unknown>;
        if (!REST_HTTP_METHODS.has(String(em.method).toUpperCase())) continue;
        const sent = argumentsSent(em);
        const allowed = new Set(ARGS_NOT_SENT_BY_DESIGN[`${a.slug}/${tool.name}`] ?? []);
        const declared = Object.keys(
          ((tool.parameters as { properties?: Record<string, unknown> })?.properties) ?? {},
        );
        for (const name of declared) {
          if (!sent.has(name) && !allowed.has(name)) {
            dropped.push(`${a.slug}/${tool.name} (${String(em.method).toUpperCase()}): ${name}`);
          }
        }
      }
    }
    expect(dropped).toEqual([]);
  });

  /**
   * RestEngine builds no body for a GET, so a body mapping there is dead
   * configuration that looks like it sends something.
   */
  it('no REST tool maps a body on a method that sends none', () => {
    const dead: string[] = [];
    for (const meta of adapters) {
      const a = getAdapter(meta.slug)!;
      if (a.connector.type !== 'REST') continue;
      for (const tool of a.tools) {
        const em = tool.endpointMapping as Record<string, unknown>;
        const method = String(em.method).toUpperCase();
        if (!REST_HTTP_METHODS.has(method) || REQUEST_BODY_METHODS.has(method)) continue;
        if (em.bodyMapping !== undefined || em.bodyTemplate !== undefined) {
          dead.push(`${a.slug}/${tool.name} (${method})`);
        }
      }
    }
    expect(dead).toEqual([]);
  });

  /** An exception that no longer matches anything is a stale excuse. */
  it('every ARGS_NOT_SENT_BY_DESIGN entry names a declared, unsent argument', () => {
    const stale: string[] = [];
    for (const [key, names] of Object.entries(ARGS_NOT_SENT_BY_DESIGN)) {
      const [slug, toolName] = key.split('/');
      const tool = getAdapter(slug)?.tools.find((t) => t.name === toolName);
      if (!tool) {
        stale.push(`${key}: no such tool`);
        continue;
      }
      const em = tool.endpointMapping as Record<string, unknown>;
      const sent = argumentsSent(em);
      const declared = new Set(
        Object.keys(((tool.parameters as { properties?: Record<string, unknown> })?.properties) ?? {}),
      );
      for (const name of names) {
        if (!declared.has(name)) stale.push(`${key}: ${name} is not declared`);
        else if (sent.has(name)) stale.push(`${key}: ${name} is sent after all`);
      }
    }
    expect(stale).toEqual([]);
  });

  describe.each(adapters)('$slug', (meta) => {
    const adapter = getAdapter(meta.slug)!;

    it('has a valid connector authType', () => {
      expect(VALID_AUTH_TYPES.has(adapter.connector.authType)).toBe(true);
    });

    it('declares at least one tool', () => {
      expect(adapter.tools.length).toBeGreaterThan(0);
    });

    if (meta.region === 'intl' || adapter.connector.authType === 'LOGIN_TOKEN') {
      it('LOGIN_TOKEN authConfig is well-formed', () => {
        if (adapter.connector.authType !== 'LOGIN_TOKEN') return;
        const cfg = adapter.connector.authConfig as Record<string, unknown>;
        expect(cfg).toBeDefined();
        expect(typeof cfg.loginUrl).toBe('string');
        // Same rule as LoginTokenService: a token read from a cookie has no
        // JSON path, it names the cookie instead.
        // With cookieMode "all" every cookie is the token and cookieName is
        // optional.
        if (cfg.tokenSource === 'cookie') {
          if (cfg.cookieMode !== 'all') expect(typeof cfg.cookieName).toBe('string');
        } else if (cfg.tokenSource === 'header') {
          // The token arrives in a response header of the login answer.
          expect(typeof cfg.tokenHeaderName).toBe('string');
        } else if (Array.isArray(cfg.tokenJsonPath)) {
          // Several candidate paths, tried in order (tokenJsonPaths()).
          expect(cfg.tokenJsonPath.length).toBeGreaterThan(0);
          for (const p of cfg.tokenJsonPath) expect(typeof p === 'string' && p.length > 0).toBe(true);
        } else {
          // "." is a bare plain-text token; the engine reads an absent path the
          // same way, but a catalog adapter says so.
          expect(typeof cfg.tokenJsonPath).toBe('string');
        }
        if (cfg.signedJwt) {
          // A signed-JWT login needs a key and has to send the token.
          const jwt = cfg.signedJwt as Record<string, unknown>;
          expect(typeof jwt.privateKey).toBe('string');
          const param = typeof jwt.outputParam === 'string' ? jwt.outputParam : 'signedJwt';
          expect(JSON.stringify(cfg.loginBody ?? cfg.loginBodyTemplate ?? '')).toContain(`\${${param}}`);
        } else {
          // performLogin refuses to start without the ones the login uses; a
          // key-only token exchange uses neither.
          const needs = loginCredentialNeeds(cfg as never);
          if (needs.username) expect(typeof cfg.username).toBe('string');
          if (needs.password) expect(typeof cfg.password).toBe('string');
        }
        if (cfg.loginBasicAuth !== undefined) {
          // Same refusals as loginBasicAuthHeader(): the engine owns the
          // login Authorization header and the password stays out of the body.
          expect(typeof cfg.loginBasicAuth).toBe('boolean');
          if (cfg.loginBasicAuth) {
            expect(cfg.signedJwt).toBeUndefined();
            expect((cfg.passwordHashing as { scheme?: string } | undefined)?.scheme ?? 'none').toBe('none');
            const headers = Object.keys((cfg.loginHeaders as Record<string, string>) ?? {});
            expect(headers.map((h) => h.toLowerCase())).not.toContain('authorization');
            expect(JSON.stringify([cfg.loginBody ?? null, cfg.loginBodyTemplate ?? null, cfg.loginHeaders ?? null])).not.toMatch(/\$\{password(Hashed)?\}/);
          }
        }
        if (cfg.passwordHashing) {
          const ph = cfg.passwordHashing as Record<string, unknown>;
          expect(VALID_PASSWORD_HASHING_SCHEMES.has(String(ph.scheme))).toBe(true);
          if (ph.scheme === 'bcrypt') {
            expect(ph.saltSource).toBeDefined();
            const src = ph.saltSource as Record<string, unknown>;
            expect(VALID_SALT_SOURCE_TYPES.has(String(src.type))).toBe(true);
            if (src.type === 'fetch') expect(typeof src.url).toBe('string');
            if (src.type === 'static') expect(typeof src.value).toBe('string');
          }
        }
      });
    }

    if (adapter.connector.authType === 'LOGIN_TOKEN') {
      /**
       * Two LoginTokenService behaviours only bite on a GET login, and both
       * produced a silently wrong request in shipped adapters before this
       * existed (glpi, synology):
       *
       * - `loginUrl` is used verbatim and never interpolated, so a
       *   `${username}` written there is sent as those ten characters.
       * - With no `loginBody`, every template param — including the
       *   password — becomes a query parameter, i.e. lands in the upstream's
       *   access log.
       *
       * Credentials belong in `loginBody`, which is interpolated, or in
       * `loginHeaders`. A GET login that genuinely needs no parameters must
       * say so with an explicit empty `loginBody`.
       */
      it('login request is built from interpolated fields, not the URL', () => {
        const cfg = adapter.connector.authConfig as Record<string, unknown>;
        expect(String(cfg.loginUrl ?? '')).not.toMatch(/\$\{/);
        const method = String(cfg.loginMethod ?? 'POST').toUpperCase();
        if (method === 'GET') {
          const hasBody =
            cfg.loginBody !== undefined || cfg.loginBodyTemplate !== undefined;
          expect(hasBody).toBe(true);
        }
      });
    }

    it.each(adapter.tools.map((t) => [t.name, t]))(
      '%s has a well-formed endpointMapping',
      (_name, tool) => {
        const em = tool.endpointMapping as Record<string, unknown>;

        // A tool of a vendor's MCP server is called by name on the remote
        // server: `method` is that name and `path` the MCP endpoint, not an
        // HTTP verb and URL.
        // With a tool prefix the local name is the prefixed remote name.
        if (adapter.connector.type === 'MCP') {
          expect(tool.name).toBe(
            localMcpToolName(String(em.method), mcpToolPrefixOf(adapter.connector.config)),
          );
          expect(typeof em.path).toBe('string');
          return;
        }

        if (adapter.connector.type === 'EMAIL') {
          expect(VALID_EMAIL_METHODS.has(String(em.method).toUpperCase())).toBe(true);
          expect(typeof em.path).toBe('string');
          return;
        }

        // File Search built-ins (file-search-builtins.ts): fixed methods, no HTTP.
        if ((adapter.connector.type as string) === 'FILE_SEARCH') {
          expect(VALID_FILE_SEARCH_METHODS.has(String(em.method).toUpperCase())).toBe(true);
          expect(typeof em.path).toBe('string');
          return;
        }

        const isDatabase = adapter.connector.type === 'DATABASE';
        const allowed = isDatabase
          ? VALID_DATABASE_METHODS
          : adapter.connector.type === 'GRAPHQL'
            ? VALID_GRAPHQL_METHODS
            : VALID_REST_METHODS;
        const method = String(em.method).toUpperCase();
        const odataBuiltin =
          VALID_ODATA_BUILTIN_METHODS.has(method) &&
          (adapter.connector.type === 'ODATA' ||
            !!(adapter.connector as { config?: { odata?: unknown } }).config?.odata);
        expect(allowed.has(method) || odataBuiltin).toBe(true);
        expect(typeof em.path).toBe('string');

        // Legacy `body` field must be renamed to `bodyMapping`/`bodyTemplate`
        expect(em).not.toHaveProperty('body');

        // The remaining rules police HTTP URLs and HTTP payloads. A DATABASE
        // tool has neither: its path is SQL, where `${query}` is the documented
        // way to hand the engine a raw statement.
        if (isDatabase) return;

        // Path placeholders must be {x} (engine resolves path via `{name}` interpolation),
        // not ${x} (which the engine would leave literal in URLs).
        expect(em.path as string).not.toMatch(/\$\{[\w$]+\}/);

        // …nor $UPPER_SNAKE. RestEngine.resolveValue honours `$VAR` in
        // queryParams, bodyMapping and headers, but the path is interpolated
        // by a plain `{key}` replace, so `/c/$FIC_COMPANY_ID/clients` ships
        // the literal dollar sign to the vendor and 404s. Env vars reach the
        // path as `{FIC_COMPANY_ID}` — they are merged into params at call
        // time (ConnectorsService.mergedParams). Lower-case `$metadata` and
        // `$links` are OData's own literals and are left alone.
        expect(em.path as string).not.toMatch(/\$[A-Z][A-Z0-9_]*\b/);

        // queryParams / bodyMapping / headers: verify every `$x` or `${x}` reference
        // points to a parameter the tool declares (catches typos in placeholder names).
        const declaredParams = new Set(
          Object.keys(
            ((tool.parameters as Record<string, unknown>)?.properties as
              | Record<string, unknown>
              | undefined) ?? {},
          ),
        );
        // LOGIN_TOKEN with the token in the body fills these itself
        // (`$loginToken` / `$loginAud`, or `${loginToken}` / `${loginAud}`).
        // They are not tool parameters. A caller-supplied value cannot replace them.
        const authCfg = adapter.connector.authConfig as { tokenPlacement?: string } | undefined;
        const engineParams =
          adapter.connector.authType === 'LOGIN_TOKEN' && authCfg?.tokenPlacement === 'body'
            ? new Set(['loginToken', 'loginAud'])
            : new Set<string>();
        for (const field of ['queryParams', 'bodyMapping', 'headers']) {
          const strings: Array<{ path: string; value: string }> = [];
          collectStrings(em[field], field, strings);
          for (const { value } of strings) {
            // Full-string reference: "$foo" → must be declared as a tool param,
            // unless it's $$ (escape) or an env-var-style reference (UPPER_SNAKE_CASE,
            // resolved at runtime from connector.envVars populated at import time).
            const full = /^\$([\w$]+)$/.exec(value);
            if (
              full &&
              !value.startsWith('$$') &&
              !/^[A-Z][A-Z0-9_]*$/.test(full[1]) &&
              !engineParams.has(full[1])
            ) {
              expect(declaredParams.has(full[1])).toBe(true);
            }
            // Embedded references: "...${foo}..." — all names must be declared
            // (same env-var exemption applies).
            for (const match of value.matchAll(/\$\{([\w$]+)\}/g)) {
              if (/^[A-Z][A-Z0-9_]*$/.test(match[1])) continue;
              if (engineParams.has(match[1])) continue;
              expect(declaredParams.has(match[1])).toBe(true);
            }
          }
        }
      },
    );
  });
});

describe('EMAIL adapters', () => {
  it('imap-smtp carries its guide and the nine email built-ins under its prefix', () => {
    const adapter = getAdapter('imap-smtp');
    expect(adapter?.connector.type).toBe('EMAIL');
    const methods = adapter!.tools.map((t) => (t.endpointMapping as { method: string }).method);
    expect(methods.filter((m) => m !== 'static').sort()).toEqual([...EMAIL_METHODS].sort());
    expect(adapter!.tools.every((t) => t.name.startsWith('imap_smtp_'))).toBe(true);
    expect(adapter!.tools[0].name).toBe('imap_smtp_guide');
    expect(adapter!.probe?.tool).toBe('imap_smtp_list_folders');
    expect(adapter!.tools.some((t) => t.name === adapter!.probe?.tool)).toBe(true);
    // Sending and deleting install switched off; drafts are the way to answer.
    expect(adapter!.tools.filter((t) => t.enabled === false).map((t) => t.name).sort()).toEqual([
      'imap_smtp_delete_messages',
      'imap_smtp_send_message',
    ]);
  });
});
