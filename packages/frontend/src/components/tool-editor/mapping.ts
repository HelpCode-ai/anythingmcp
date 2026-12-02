/**
 * Pure conversion between a stored tool (parameters + endpointMapping +
 * responseMapping) and the tool editor's state. Kept free of React so it can
 * be tested outside the browser.
 */
import type { ResponseTransform } from '../../lib/api';
import {
  EMPTY_MAPPING_STATE,
  parseTransformToState,
  stateToTransform,
  type ResponseMappingState,
} from './response-mapping-state';

/* ------------------------------------------------------------------ */
/*  Types                                                             */
/* ------------------------------------------------------------------ */

export interface ToolParam {
  name: string;
  /**
   * 'file': a public URL the connector fetches server-side and attaches as
   * a real multipart part — only valid when target is 'body' and the body
   * encoding is 'form-data'. There is no JSON Schema "file" type, so this
   * is exposed to the model as `{ type: 'string', format: 'uri' }`.
   */
  type: 'string' | 'number' | 'boolean' | 'integer' | 'array' | 'object' | 'file';
  description: string;
  required: boolean;
  /** Where this param is injected into the API request */
  target: 'path' | 'query' | 'body' | 'header' | 'graphql_var' | 'sql' | 'soap';
  /** For headers: override the header name (defaults to param name) */
  headerName?: string;
  /** For query params: override the query key (defaults to param name, e.g. $skip vs skip) */
  queryKey?: string;
  /**
   * The stored JSON-schema property. The editor edits only type, description
   * and required; every other key (items, enum, default, pattern, minimum…)
   * is written back unchanged as long as the type is the one loaded.
   */
  schema?: Record<string, unknown>;
  /** The type shown when the tool was loaded (to tell whether it changed). */
  loadedType?: string;
  /**
   * The stored mapping for this param is kept verbatim elsewhere (a query or
   * header template, a literal entry) or it had none at all, so saving must
   * not add a generated `name: "$name"` entry for it. Cleared as soon as the
   * user changes the param's name, target, header name or query key.
   */
  keepMapping?: boolean;
}

/**
 * The parts of a stored tool the editor does not render. Captured when the
 * tool is loaded and written back unchanged on save, so opening a tool and
 * saving it never changes what it does.
 */
export interface PreservedMapping {
  /** endpointMapping keys the editor has no field for (envDefaults, timeoutMs, encodePathParams…). */
  endpointMappingExtra: Record<string, unknown>;
  /** queryParams entries other than a plain `key: "$param"` the param rows represent. */
  queryParams: Record<string, unknown>;
  /** headers entries other than a plain `Header: "$param"` the param rows represent. */
  headers: Record<string, unknown>;
  /** Keys of `parameters` other than `properties` / `required` (additionalProperties, anyOf…). */
  parametersExtra: Record<string, unknown>;
  /** The stored `required` list, so its order survives. */
  required?: unknown[];
  /** Property names as loaded, to tell a removed param from a stray `required` entry. */
  propertyNames: string[];
  /** The stored bodyEncoding, if any. */
  bodyEncoding?: string;
  /** The stored path of a tool loaded as static (unused by the engine). */
  staticPath?: string;
  /** The stored responseMapping.transform, written back while the user leaves the mapping alone. */
  transform?: unknown;
  hasTransform: boolean;
  /** The response-mapping state parsed from that transform. */
  responseMappingState: ResponseMappingState;
}

export interface ToolEditorData {
  name: string;
  description: string;
  method: string;
  path: string;
  params: ToolParam[];
  /** Raw GraphQL query (when connector type is GRAPHQL) */
  graphqlQuery?: string;
  /** SOAP operation name override */
  soapOperation?: string;
  /** SQL template (when connector type is DATABASE) */
  sqlTemplate?: string;
  /** Extra static headers for this endpoint */
  extraHeaders?: Record<string, string>;
  /** Response cache TTL in seconds (0 = no caching) */
  cacheTtl?: number;
  /** Raw JSON body template with ${param} placeholders */
  bodyTemplate?: string;
  /** When true, use bodyTemplate instead of per-field bodyMapping */
  useBodyTemplate?: boolean;
  /** Raw bodyMapping JSON, for structures the field editor cannot express */
  bodyMappingJson?: string;
  /** When true, send bodyMappingJson verbatim as the bodyMapping */
  useBodyMappingJson?: boolean;
  /** Body encoding: 'json' (default), 'form-urlencoded', 'form-data', or 'xml' */
  bodyEncoding?: string;
  /** Static text response (returned directly without any API/DB call) */
  staticResponse?: string;
  /** Code tool: the async JS program body (method === 'code'). */
  code?: string;
  /** Code tool: JSON string of `uses` — connectors/tools the program may call. */
  codeUsesJson?: string;
  /** Code tool: whose permissions inner calls run with. */
  runAs?: 'invoker' | 'definer';
  /** Code tool: whether the program may call write tools. */
  allowWrites?: boolean;
  /** Optional shaping of the API response before it reaches the AI client */
  responseMapping?: ResponseMappingState;
  /**
   * Everything else already stored under responseMapping (e.g. followUp).
   * Round-tripped verbatim so saving from the GUI cannot silently drop keys
   * this editor doesn't render.
   */
  responseMappingExtra?: Record<string, unknown>;
  /** What the loaded tool had beyond what the editor renders (absent for a new tool). */
  preserved?: PreservedMapping;
}

/** A tool as the backend stores it. */
export interface ExistingTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  endpointMapping: Record<string, unknown>;
  responseMapping?: Record<string, unknown>;
}

/** What the editor sends to the backend on save. */
export interface ToolPayload {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  endpointMapping: Record<string, unknown>;
  responseMapping?: Record<string, unknown>;
}

/**
 * Everything the editor component holds in state. `formStateFromParsed` is
 * how the component initialises it from a stored tool; `editorDataFromForm`
 * is what it hands to `buildToolPayload` on save.
 */
export interface EditorFormState {
  name: string;
  description: string;
  method: string;
  path: string;
  params: ToolParam[];
  graphqlQuery: string;
  sqlTemplate: string;
  cacheTtl: number;
  bodyTemplate: string;
  useBodyTemplate: boolean;
  bodyMappingJson: string;
  useBodyMappingJson: boolean;
  bodyEncoding: string;
  staticResponse: string;
  code: string;
  codeUsesJson: string;
  runAs: 'invoker' | 'definer';
  allowWrites: boolean;
  responseMapping: ResponseMappingState;
  responseMappingExtra: Record<string, unknown>;
  preserved?: PreservedMapping;
}

export const DEFAULT_TARGET: Record<string, string> = {
  REST: 'query',
  GRAPHQL: 'graphql_var',
  SOAP: 'soap',
  DATABASE: 'sql',
  WEBHOOK: 'body',
  MCP: 'body',
  ODATA: 'query',
  EMAIL: 'body',
};

/* ------------------------------------------------------------------ */
/*  Helpers                                                           */
/* ------------------------------------------------------------------ */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The param a mapping value stands for when it is a plain reference: the
 * engines read a string starting with `$` and containing no `${` as "the
 * whole value of that param".
 */
function exactRef(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith('$') && !value.includes('${')
    ? value.substring(1)
    : null;
}

/** `{ __file: "$param" }` (and nothing else): the multipart file wrapper. */
function fileRef(value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === '__file' ? exactRef(value.__file) : null;
}

/** Every param name a mapping value refers to, as `$name` or `${name}`. */
function collectRefs(value: unknown, into: Set<string>): Set<string> {
  if (typeof value === 'string') {
    const exact = exactRef(value);
    if (exact) into.add(exact);
    for (const m of value.matchAll(/\$\{([^}]+)\}/g)) into.add(m[1]);
  } else if (Array.isArray(value)) {
    for (const v of value) collectRefs(v, into);
  } else if (isPlainObject(value)) {
    for (const v of Object.values(value)) collectRefs(v, into);
  }
  return into;
}

function sameMappingState(a: ResponseMappingState, b: ResponseMappingState): boolean {
  return (
    a.mode === b.mode &&
    a.selectJson === b.selectJson &&
    a.excludeText === b.excludeText &&
    a.expression === b.expression &&
    a.fallbackToRaw === b.fallbackToRaw &&
    a.maxBytes === b.maxBytes
  );
}

/** endpointMapping keys the editor renders; everything else is carried over. */
function managedEndpointKeys(method: unknown): Set<string> {
  const keys = new Set(['method', 'path', 'queryParams', 'bodyMapping', 'bodyTemplate', 'headers', 'bodyEncoding']);
  if (method === 'static') keys.add('staticResponse');
  if (method === 'code') ['code', 'uses', 'runAs', 'allowWrites'].forEach((k) => keys.add(k));
  return keys;
}

/* ------------------------------------------------------------------ */
/*  Stored tool → editor state                                        */
/* ------------------------------------------------------------------ */

export function parseExistingTool(tool: ExistingTool, connectorType: string): ToolEditorData {
  const em = (isPlainObject(tool.endpointMapping) ? tool.endpointMapping : {}) as Record<string, any>;
  const schema = (isPlainObject(tool.parameters) ? tool.parameters : {}) as Record<string, any>;

  const properties: Record<string, unknown> = isPlainObject(schema.properties) ? schema.properties : {};
  const propNames = new Set(Object.keys(properties));
  const required: unknown[] = Array.isArray(schema.required) ? schema.required : [];

  // Path params: {param} in the path.
  const pathMapped = new Set<string>();
  for (const m of String(em.path || '').match(/\{(\w+)\}/g) || []) {
    pathMapped.add(m.slice(1, -1));
  }

  // Headers. A `Header: "$param"` entry becomes that param's row (target
  // header, header name = the key); anything else — static values,
  // templates like "Bearer ${token}", a second header for the same param —
  // is kept verbatim.
  const headerFor: Record<string, string> = {};
  const keptHeaders: Record<string, unknown> = {};
  if (isPlainObject(em.headers)) {
    for (const [key, value] of Object.entries(em.headers)) {
      const name = exactRef(value);
      if (name && propNames.has(name) && !pathMapped.has(name) && !(name in headerFor)) {
        headerFor[name] = key;
      } else {
        keptHeaders[key] = value;
      }
    }
  }

  // queryParams: the same rule. Templates ("eq.${active}"), literals and
  // duplicate keys for one param stay as they are.
  const queryFor: Record<string, string> = {};
  const keptQuery: Record<string, unknown> = {};
  if (isPlainObject(em.queryParams)) {
    for (const [key, value] of Object.entries(em.queryParams)) {
      const name = exactRef(value);
      if (
        name &&
        propNames.has(name) &&
        !pathMapped.has(name) &&
        !(name in headerFor) &&
        !(name in queryFor)
      ) {
        queryFor[name] = key;
      } else {
        keptQuery[key] = value;
      }
    }
  }

  // bodyMapping. The field editor writes `name: "$name"` (or the
  // `{ __file: "$name" }` wrapper) for each body param, so only a mapping made
  // of exactly those entries is shown as fields. Anything else — a key that
  // differs from the param name (`vals: "$values"`), special keys (`__merge`,
  // `__raw`), nested objects, arrays, literals, {{variables}} — is kept as
  // raw JSON, which is saved verbatim.
  const extra: Record<string, unknown> = {};
  const bodyFields = new Set<string>();
  const bodyRefs = new Set<string>();
  const fileMapped = new Set<string>();
  let detectedBodyMappingJson: string | undefined;
  const bodyTemplate = typeof em.bodyTemplate === 'string' && em.bodyTemplate ? em.bodyTemplate : undefined;
  if (em.bodyMapping !== undefined && em.bodyMapping !== null) {
    const bm = em.bodyMapping;
    if (bodyTemplate || (!isPlainObject(bm) && !Array.isArray(bm))) {
      // The engine ignores a bodyMapping next to a bodyTemplate; keep it
      // untouched rather than letting it replace the template.
      extra.bodyMapping = bm;
    } else {
      const entries = isPlainObject(bm) ? Object.entries(bm) : [];
      const isSimple =
        entries.length > 0 &&
        entries.every(([key, value]) => {
          const name = exactRef(value) ?? fileRef(value);
          return (
            name === key &&
            propNames.has(key) &&
            !pathMapped.has(key) &&
            !(key in headerFor) &&
            !(key in queryFor)
          );
        });
      if (isSimple) {
        for (const [key, value] of entries) {
          bodyFields.add(key);
          if (fileRef(value)) fileMapped.add(key);
        }
      } else {
        detectedBodyMappingJson = JSON.stringify(bm, null, 2);
        collectRefs(bm, bodyRefs);
      }
    }
  }
  if (bodyTemplate) collectRefs(bodyTemplate, bodyRefs);

  // Params used inside entries kept verbatim.
  const keptQueryRefs = collectRefs(keptQuery, new Set());
  const keptHeaderRefs = collectRefs(keptHeaders, new Set());

  const defaultTarget = (DEFAULT_TARGET[connectorType] || 'query') as ToolParam['target'];
  const queryTarget: ToolParam['target'] = connectorType === 'GRAPHQL' ? 'graphql_var' : 'query';
  const bodyTarget: ToolParam['target'] = connectorType === 'SOAP' ? 'soap' : 'body';

  const params: ToolParam[] = [];
  for (const [name, prop] of Object.entries(properties)) {
    const p = (isPlainObject(prop) ? prop : {}) as Record<string, any>;
    let target: ToolParam['target'] = defaultTarget;
    let headerName: string | undefined;
    let queryKey: string | undefined;
    let keepMapping = false;

    if (pathMapped.has(name)) {
      target = 'path';
    } else if (name in headerFor) {
      target = 'header';
      headerName = headerFor[name];
    } else if (name in queryFor) {
      target = queryTarget;
      if (queryFor[name] !== name) queryKey = queryFor[name];
    } else if (bodyFields.has(name) || bodyRefs.has(name)) {
      target = bodyTarget;
    } else if (keptQueryRefs.has(name)) {
      target = queryTarget;
      keepMapping = true;
    } else if (keptHeaderRefs.has(name)) {
      target = 'header';
      keepMapping = true;
    } else if (connectorType === 'DATABASE') {
      target = 'sql';
    } else {
      // Not mapped anywhere (read from envDefaults, passed through by the
      // engine, or simply unused): show the default target, but do not start
      // sending it on save.
      keepMapping = true;
    }

    const type = (fileMapped.has(name) ? 'file' : p.type || 'string') as ToolParam['type'];
    params.push({
      name,
      type,
      description: typeof p.description === 'string' ? p.description : '',
      required: required.includes(name),
      target,
      headerName,
      queryKey,
      schema: isPlainObject(prop) ? prop : undefined,
      loadedType: type,
      ...(keepMapping ? { keepMapping } : {}),
    });
  }

  const managed = managedEndpointKeys(em.method);
  for (const [key, value] of Object.entries(em)) {
    if (!managed.has(key)) extra[key] = value;
  }

  const { properties: _properties, required: _required, ...parametersExtra } = schema;

  // Split responseMapping into the parts this editor renders (cacheTtl,
  // transform) and everything else, which is round-tripped untouched.
  const rm = (isPlainObject(tool.responseMapping) ? tool.responseMapping : {}) as Record<string, unknown>;
  const { cacheTtl: _cacheTtl, transform, ...responseMappingExtra } = rm;
  const responseMapping = parseTransformToState(
    isPlainObject(transform) ? (transform as ResponseTransform) : undefined,
  );

  return {
    name: tool.name,
    description: tool.description,
    method: em.method || 'GET',
    path: em.path || '',
    params,
    graphqlQuery: connectorType === 'GRAPHQL' ? em.path : undefined,
    soapOperation: connectorType === 'SOAP' ? em.method : undefined,
    sqlTemplate: connectorType === 'DATABASE' && em.method !== 'static' && em.method !== 'code' ? em.path : undefined,
    staticResponse: em.staticResponse || undefined,
    code: em.method === 'code' ? ((em.code as string) || '') : undefined,
    codeUsesJson:
      em.method === 'code' ? JSON.stringify((em.uses as unknown) ?? [], null, 2) : undefined,
    runAs: em.method === 'code' ? ((em.runAs as 'invoker' | 'definer') || 'invoker') : undefined,
    allowWrites: em.method === 'code' ? em.allowWrites === true : undefined,
    cacheTtl: (rm.cacheTtl as number) || 0,
    responseMapping,
    responseMappingExtra,
    bodyTemplate,
    useBodyTemplate: !!bodyTemplate,
    bodyMappingJson: detectedBodyMappingJson,
    useBodyMappingJson: detectedBodyMappingJson !== undefined,
    bodyEncoding: (em.bodyEncoding as string) || 'json',
    preserved: {
      endpointMappingExtra: extra,
      queryParams: keptQuery,
      headers: keptHeaders,
      parametersExtra,
      required: Array.isArray(schema.required) ? schema.required : undefined,
      propertyNames: [...propNames],
      bodyEncoding: typeof em.bodyEncoding === 'string' ? em.bodyEncoding : undefined,
      staticPath: em.method === 'static' && typeof em.path === 'string' ? em.path : undefined,
      transform,
      hasTransform: 'transform' in rm,
      responseMappingState: responseMapping,
    },
  };
}

/**
 * Apply an edit from a param row. Changing where a param goes (name, target,
 * header name, query key) means the user now wants the editor's own mapping
 * for it, so it stops deferring to the entries kept verbatim.
 */
export function applyParamEdit(param: ToolParam, updates: Partial<ToolParam>): ToolParam {
  const next = { ...param, ...updates };
  const moved = (['name', 'target', 'headerName', 'queryKey'] as const).some(
    (key) => key in updates && updates[key] !== param[key],
  );
  if (param.keepMapping && moved) delete next.keepMapping;
  return next;
}

/* ------------------------------------------------------------------ */
/*  Editor state ↔ component form state                               */
/* ------------------------------------------------------------------ */

/** The component's state right after it loaded a stored tool. */
export function formStateFromParsed(parsed: ToolEditorData): EditorFormState {
  return {
    name: parsed.name,
    description: parsed.description,
    method: parsed.method,
    path: parsed.path,
    params: parsed.params,
    graphqlQuery: parsed.graphqlQuery || '',
    sqlTemplate: parsed.sqlTemplate || '',
    cacheTtl: parsed.cacheTtl || 0,
    bodyTemplate: parsed.bodyTemplate || '',
    useBodyTemplate: !!parsed.useBodyTemplate,
    bodyMappingJson: parsed.useBodyMappingJson ? parsed.bodyMappingJson || '' : '',
    useBodyMappingJson: !!parsed.useBodyMappingJson,
    bodyEncoding: parsed.bodyEncoding || 'json',
    staticResponse: parsed.staticResponse || '',
    code: parsed.method === 'code' ? parsed.code ?? '' : '',
    codeUsesJson: parsed.method === 'code' ? parsed.codeUsesJson ?? '[]' : '[]',
    runAs: parsed.method === 'code' ? parsed.runAs ?? 'invoker' : 'invoker',
    allowWrites: parsed.method === 'code' ? parsed.allowWrites === true : false,
    responseMapping: parsed.responseMapping ?? EMPTY_MAPPING_STATE,
    responseMappingExtra: parsed.responseMappingExtra ?? {},
    preserved: parsed.preserved,
  };
}

/** What the component hands to `buildToolPayload` when the user saves. */
export function editorDataFromForm(form: EditorFormState, connectorType: string): ToolEditorData {
  const { method } = form;
  return {
    name: form.name,
    description: form.description,
    method,
    path: form.path,
    params: form.params,
    graphqlQuery: connectorType === 'GRAPHQL' ? form.graphqlQuery : undefined,
    sqlTemplate:
      connectorType === 'DATABASE' && method !== 'static' && method !== 'code'
        ? form.sqlTemplate
        : undefined,
    staticResponse: method === 'static' ? form.staticResponse : undefined,
    code: method === 'code' ? form.code : undefined,
    codeUsesJson: method === 'code' ? form.codeUsesJson : undefined,
    runAs: method === 'code' ? form.runAs : undefined,
    allowWrites: method === 'code' ? form.allowWrites : undefined,
    cacheTtl: form.cacheTtl,
    bodyTemplate: form.useBodyTemplate ? form.bodyTemplate : undefined,
    useBodyTemplate: form.useBodyTemplate,
    bodyMappingJson: form.useBodyMappingJson ? form.bodyMappingJson : undefined,
    useBodyMappingJson: form.useBodyMappingJson,
    // Passed in template mode too: an XML template needs its encoding.
    bodyEncoding: form.bodyEncoding,
    responseMapping: form.responseMapping,
    responseMappingExtra: form.responseMappingExtra,
    preserved: form.preserved,
  };
}

/* ------------------------------------------------------------------ */
/*  Editor state → stored tool                                        */
/* ------------------------------------------------------------------ */

/**
 * Parse a raw bodyMapping, returning null instead of throwing: the live
 * preview re-renders on every keystroke, so a half-typed document must not
 * crash it. An array is accepted — the REST engine sends a top-level array
 * body as is, and some catalog tools need exactly that.
 */
export function safeParseBodyMapping(raw?: string): Record<string, unknown> | unknown[] | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function buildProperty(p: ToolParam): Record<string, unknown> {
  if (p.schema && p.type === p.loadedType) {
    // Same type as loaded: write the stored schema back, with only the
    // description the user may have edited.
    const out: Record<string, unknown> = { ...p.schema };
    const loadedDescription = typeof p.schema.description === 'string' ? p.schema.description : '';
    if (p.description !== loadedDescription) {
      if (p.description) out.description = p.description;
      else delete out.description;
    }
    return out;
  }
  // New param, or the type changed: keys such as items or enum belonged to
  // the old type, so start from the type alone.
  // JSON Schema has no "file" type — a 'file' param is exposed to the
  // model as a URL string it must link to, not inline content.
  return p.type === 'file'
    ? {
        type: 'string',
        format: 'uri',
        description:
          p.description ||
          "A public URL to the file to upload (a link, not the file's raw content).",
      }
    : {
        type: p.type,
        ...(p.description ? { description: p.description } : {}),
      };
}

function buildRequired(params: ToolParam[], preserved?: PreservedMapping): unknown[] {
  const byName = new Map(params.map((p) => [p.name, p]));
  const loaded = new Set(preserved?.propertyNames ?? []);
  const out: unknown[] = [];
  // Stored order first. An entry naming no loaded property is kept as it was;
  // an entry for a param the user removed or unticked goes.
  for (const entry of preserved?.required ?? []) {
    if (typeof entry !== 'string') {
      out.push(entry);
      continue;
    }
    const p = byName.get(entry);
    if (p ? p.required : !loaded.has(entry)) out.push(entry);
  }
  for (const p of params) {
    if (p.required && !out.includes(p.name)) out.push(p.name);
  }
  return out;
}

export function buildToolPayload(data: ToolEditorData, connectorType: string): ToolPayload {
  const preserved = data.preserved;

  // Build JSON Schema for parameters
  const properties: Record<string, unknown> = {};
  for (const p of data.params) {
    properties[p.name] = buildProperty(p);
  }
  const required = buildRequired(data.params, preserved);
  const parameters: Record<string, unknown> = {
    type: 'object',
    ...(preserved?.parametersExtra ?? {}),
    properties,
    ...(required.length > 0 || preserved?.required?.length === 0 ? { required } : {}),
  };

  // Build endpointMapping based on connector type. Entries kept verbatim at
  // load go in first; the param rows add their own on top.
  const queryParams: Record<string, unknown> = { ...(preserved?.queryParams ?? {}) };
  const bodyMapping: Record<string, unknown> = {};
  const headers: Record<string, unknown> = { ...(preserved?.headers ?? {}) };

  for (const p of data.params) {
    if (p.keepMapping) continue;
    switch (p.target) {
      case 'query':
      case 'graphql_var':
        queryParams[p.queryKey || p.name] = `$${p.name}`;
        break;
      case 'body':
      case 'soap':
        if (!(data.useBodyTemplate && data.bodyTemplate)) {
          bodyMapping[p.name] =
            p.type === 'file' ? { __file: `$${p.name}` } : `$${p.name}`;
        }
        break;
      case 'header':
        headers[p.headerName || p.name] = `$${p.name}`;
        break;
      case 'path':
        // Path params are handled via {param} in path string
        break;
      case 'sql':
        // SQL params are interpolated via $param in the SQL template
        break;
    }
  }

  // Code tools carry their own endpointMapping shape and ignore the
  // path/query/body plumbing above. Params still describe the tool's inputs,
  // which the program reads as `args`.
  if (data.method === 'code') {
    let uses: unknown = [];
    try {
      uses = data.codeUsesJson ? JSON.parse(data.codeUsesJson) : [];
    } catch {
      uses = [];
    }
    return {
      name: data.name,
      description: data.description,
      parameters,
      endpointMapping: {
        ...(preserved?.endpointMappingExtra ?? {}),
        method: 'code',
        code: data.code ?? '',
        uses,
        runAs: data.runAs ?? 'invoker',
        allowWrites: data.allowWrites === true,
      },
      responseMapping: buildResponseMapping(data),
    };
  }

  let method = data.method;
  let path = data.path;

  // Static mode works the same for all connector types
  if (data.method === 'static') {
    method = 'static';
    // A static tool's path is unused; keep what a loaded static tool had.
    path = preserved?.staticPath ?? '';
  } else if (connectorType === 'GRAPHQL') {
    method = data.method || 'query';
    path = data.graphqlQuery || data.path;
  } else if (connectorType === 'SOAP') {
    method = data.soapOperation || data.method;
  } else if (connectorType === 'DATABASE') {
    // Built-in database tools carry their own method (e.g. mongo_schema).
    method = data.method || 'query';
    path = data.sqlTemplate || data.path;
  }

  const endpointMapping: Record<string, unknown> = {
    ...(preserved?.endpointMappingExtra ?? {}),
    method,
    path,
  };
  if (Object.keys(queryParams).length > 0) endpointMapping.queryParams = queryParams;

  // The stored encoding is written back as long as the user leaves it; a new
  // choice other than the default is written as before.
  const encoding = data.bodyEncoding;
  const keepsStoredEncoding = !!encoding && encoding === preserved?.bodyEncoding;
  const nonDefaultEncoding = !!encoding && encoding !== 'json';
  const parsedBodyMapping = data.useBodyMappingJson
    ? safeParseBodyMapping(data.bodyMappingJson)
    : null;
  if (parsedBodyMapping) {
    // Round-trip verbatim — this is the escape hatch for structures the field
    // editor cannot represent.
    endpointMapping.bodyMapping = parsedBodyMapping;
    if (nonDefaultEncoding || keepsStoredEncoding) endpointMapping.bodyEncoding = encoding;
  } else if (data.useBodyTemplate && data.bodyTemplate) {
    endpointMapping.bodyTemplate = data.bodyTemplate;
    // An XML template keeps its encoding: it is what makes the engine send
    // the template as markup with escaped values instead of parsing JSON.
    if (encoding === 'xml' || keepsStoredEncoding) endpointMapping.bodyEncoding = encoding;
  } else if (Object.keys(bodyMapping).length > 0) {
    endpointMapping.bodyMapping = bodyMapping;
    if (nonDefaultEncoding || keepsStoredEncoding) endpointMapping.bodyEncoding = encoding;
  } else if (keepsStoredEncoding) {
    endpointMapping.bodyEncoding = encoding;
  }
  if (Object.keys(headers).length > 0) endpointMapping.headers = headers;
  if (data.method === 'static' && data.staticResponse) {
    endpointMapping.staticResponse = data.staticResponse;
  }

  return {
    name: data.name,
    description: data.description,
    parameters,
    endpointMapping,
    responseMapping: buildResponseMapping(data),
  };
}

/**
 * Rebuild responseMapping from its parts. Anything this editor doesn't render
 * (followUp, binary, …) is carried over verbatim, and so is the stored
 * transform while the user leaves the mapping panel alone: the panel's state
 * cannot express every transform (an `include` list, `exclude` next to a
 * JMESPath expression, an omitted `mode`).
 *
 * Always sent, even when empty: omitting the key leaves whatever is stored in
 * place, so switching the mapping back to "Off" would never take effect.
 */
function buildResponseMapping(data: ToolEditorData): Record<string, unknown> {
  const responseMapping: Record<string, unknown> = { ...(data.responseMappingExtra ?? {}) };
  if (data.cacheTtl && data.cacheTtl > 0) {
    responseMapping.cacheTtl = data.cacheTtl;
  }
  const preserved = data.preserved;
  const state = data.responseMapping ?? EMPTY_MAPPING_STATE;
  if (preserved && sameMappingState(state, preserved.responseMappingState)) {
    if (preserved.hasTransform) responseMapping.transform = preserved.transform;
  } else {
    const transform = stateToTransform(state);
    if (transform) responseMapping.transform = transform;
  }
  return responseMapping;
}

/** Load a stored tool into the editor and save it again without edits. */
export function roundTripTool(tool: ExistingTool, connectorType: string): ToolPayload {
  const form = formStateFromParsed(parseExistingTool(tool, connectorType));
  return buildToolPayload(editorDataFromForm(form, connectorType), connectorType);
}
