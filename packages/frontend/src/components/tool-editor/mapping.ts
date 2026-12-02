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
/*  Stored tool → editor state                                        */
/* ------------------------------------------------------------------ */

export function parseExistingTool(tool: ExistingTool, connectorType: string): ToolEditorData {
  const em = tool.endpointMapping as any;
  const schema = tool.parameters as any;

  const params: ToolParam[] = [];
  const properties = schema?.properties || {};
  const required: string[] = schema?.required || [];

  // Build a reverse map: which params go where
  const queryMapped = new Set<string>();
  const queryKeyMap: Record<string, string> = {}; // paramName → actual query key
  const bodyMapped = new Set<string>();
  const headerMapped = new Set<string>();
  const pathMapped = new Set<string>();

  // Detect path params from {param} in path
  const pathMatches = (em.path || '').match(/\{(\w+)\}/g) || [];
  for (const m of pathMatches) {
    pathMapped.add(m.slice(1, -1));
  }

  // Parse queryParams
  if (em.queryParams) {
    for (const [key, value] of Object.entries(em.queryParams)) {
      if (typeof value === 'string' && value.startsWith('$')) {
        const paramName = value.substring(1);
        queryMapped.add(paramName);
        if (key !== paramName) {
          queryKeyMap[paramName] = key;
        }
      }
    }
  }

  // Parse bodyMapping. The field editor can only express a flat
  // "param -> $param" mapping — plus the `{ __file: "$param" }` wrapper a
  // 'file' param produces — so anything else (nested objects, arrays,
  // literal values, {{variables}}) is kept as raw JSON instead, so saving
  // from the GUI cannot silently discard it.
  let detectedBodyMappingJson: string | undefined;
  const fileMapped = new Set<string>();
  if (em.bodyMapping) {
    const entries = Object.entries(em.bodyMapping as Record<string, unknown>);
    const isFileEntry = (value: unknown): value is { __file: string } =>
      !!value &&
      typeof value === 'object' &&
      typeof (value as { __file?: unknown }).__file === 'string' &&
      (value as { __file: string }).__file.startsWith('$');
    const isSimple = entries.every(
      ([, value]) =>
        (typeof value === 'string' && value.startsWith('$')) ||
        isFileEntry(value),
    );
    if (isSimple) {
      for (const [, value] of entries) {
        if (isFileEntry(value)) {
          const paramName = value.__file.substring(1);
          bodyMapped.add(paramName);
          fileMapped.add(paramName);
        } else {
          bodyMapped.add((value as string).substring(1));
        }
      }
    } else if (entries.length > 0) {
      detectedBodyMappingJson = JSON.stringify(em.bodyMapping, null, 2);
    }
  }

  // Detect bodyTemplate mode
  const detectedBodyTemplate: string | undefined = em.bodyTemplate as string | undefined;
  const detectedUseBodyTemplate = !!detectedBodyTemplate;
  if (detectedBodyTemplate) {
    const templateParamMatches = detectedBodyTemplate.match(/\$\{([^}]+)\}/g) || [];
    for (const match of templateParamMatches) {
      bodyMapped.add(match.slice(2, -1));
    }
  }

  // Parse headers
  if (em.headers) {
    for (const [, value] of Object.entries(em.headers)) {
      if (typeof value === 'string' && value.startsWith('$')) {
        headerMapped.add(value.substring(1));
      }
    }
  }

  for (const [name, prop] of Object.entries(properties)) {
    const p = prop as any;
    let target: ToolParam['target'] = DEFAULT_TARGET[connectorType] as ToolParam['target'] || 'query';
    let headerName: string | undefined;
    let queryKey: string | undefined;

    if (pathMapped.has(name)) {
      target = 'path';
    } else if (headerMapped.has(name)) {
      target = 'header';
      // Find header name
      if (em.headers) {
        for (const [hk, hv] of Object.entries(em.headers)) {
          if (typeof hv === 'string' && hv === `$${name}`) {
            headerName = hk;
          }
        }
      }
    } else if (queryMapped.has(name)) {
      target = connectorType === 'GRAPHQL' ? 'graphql_var' : 'query';
      queryKey = queryKeyMap[name];
    } else if (bodyMapped.has(name)) {
      target = connectorType === 'SOAP' ? 'soap' : 'body';
    } else if (connectorType === 'DATABASE') {
      target = 'sql';
    }

    params.push({
      name,
      type: fileMapped.has(name) ? 'file' : p.type || 'string',
      description: p.description || '',
      required: required.includes(name),
      target,
      headerName,
      queryKey,
    });
  }

  // Split responseMapping into the parts this editor renders (cacheTtl,
  // transform) and everything else, which is round-tripped untouched.
  const rm = (tool.responseMapping ?? {}) as Record<string, unknown>;
  const { cacheTtl: _cacheTtl, transform, ...responseMappingExtra } = rm;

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
    responseMapping: parseTransformToState(transform as ResponseTransform | undefined),
    responseMappingExtra,
    bodyTemplate: detectedBodyTemplate,
    useBodyTemplate: detectedUseBodyTemplate,
    bodyMappingJson: detectedBodyMappingJson,
    useBodyMappingJson: !!detectedBodyMappingJson,
    bodyEncoding: (em.bodyEncoding as string) || 'json',
  };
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
    bodyEncoding: !form.useBodyTemplate ? form.bodyEncoding : undefined,
    responseMapping: form.responseMapping,
    responseMappingExtra: form.responseMappingExtra,
  };
}

/* ------------------------------------------------------------------ */
/*  Editor state → stored tool                                        */
/* ------------------------------------------------------------------ */

/**
 * Parse a JSON object, returning null instead of throwing. The live preview
 * re-renders on every keystroke, so a half-typed document must not crash it.
 */
export function safeParseJsonObject(raw?: string): Record<string, unknown> | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function buildToolPayload(data: ToolEditorData, connectorType: string): ToolPayload {
  // Build JSON Schema for parameters
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const p of data.params) {
    // JSON Schema has no "file" type — a 'file' param is exposed to the
    // model as a URL string it must link to, not inline content.
    properties[p.name] =
      p.type === 'file'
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
    if (p.required) {
      required.push(p.name);
    }
  }

  const parameters: Record<string, unknown> = {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  };

  // Build endpointMapping based on connector type
  const queryParams: Record<string, string> = {};
  const bodyMapping: Record<string, unknown> = {};
  const headers: Record<string, string> = {};

  for (const p of data.params) {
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
        method: 'code',
        code: data.code ?? '',
        uses,
        runAs: data.runAs ?? 'invoker',
        allowWrites: data.allowWrites === true,
      },
    };
  }

  let method = data.method;
  let path = data.path;

  // Static mode works the same for all connector types
  if (data.method === 'static') {
    method = 'static';
    path = '';
  } else if (connectorType === 'GRAPHQL') {
    method = data.method || 'query';
    path = data.graphqlQuery || data.path;
  } else if (connectorType === 'SOAP') {
    method = data.soapOperation || data.method;
  } else if (connectorType === 'DATABASE') {
    method = 'query';
    path = data.sqlTemplate || data.path;
  }

  const endpointMapping: Record<string, unknown> = { method, path };
  if (Object.keys(queryParams).length > 0) endpointMapping.queryParams = queryParams;
  const parsedBodyMappingJson = data.useBodyMappingJson
    ? safeParseJsonObject(data.bodyMappingJson)
    : null;
  if (parsedBodyMappingJson) {
    // Round-trip verbatim — this is the escape hatch for structures the field
    // editor cannot represent.
    endpointMapping.bodyMapping = parsedBodyMappingJson;
    if (data.bodyEncoding && data.bodyEncoding !== 'json') {
      endpointMapping.bodyEncoding = data.bodyEncoding;
    }
  } else if (data.useBodyTemplate && data.bodyTemplate) {
    endpointMapping.bodyTemplate = data.bodyTemplate;
    // An XML template keeps its encoding: it is what makes the engine send
    // the template as markup with escaped values instead of parsing JSON.
    if (data.bodyEncoding === 'xml') endpointMapping.bodyEncoding = 'xml';
  } else if (Object.keys(bodyMapping).length > 0) {
    endpointMapping.bodyMapping = bodyMapping;
    if (data.bodyEncoding && data.bodyEncoding !== 'json') {
      endpointMapping.bodyEncoding = data.bodyEncoding;
    }
  }
  if (Object.keys(headers).length > 0) endpointMapping.headers = headers;
  if (data.method === 'static' && data.staticResponse) {
    endpointMapping.staticResponse = data.staticResponse;
  }

  const result: ToolPayload = {
    name: data.name,
    description: data.description,
    parameters,
    endpointMapping,
  };

  // Rebuild responseMapping from its parts. Anything this editor doesn't
  // render (followUp, …) is carried over verbatim — reconstructing the object
  // from cacheTtl alone used to wipe it on every save from the GUI.
  const responseMapping: Record<string, unknown> = { ...(data.responseMappingExtra ?? {}) };
  if (data.cacheTtl && data.cacheTtl > 0) {
    responseMapping.cacheTtl = data.cacheTtl;
  }
  const transform = data.responseMapping ? stateToTransform(data.responseMapping) : null;
  if (transform) {
    responseMapping.transform = transform;
  }
  // Always sent, even when empty: omitting the key leaves whatever is stored in
  // place, so switching the mapping back to "Off" would never take effect.
  result.responseMapping = responseMapping;

  return result;
}

/** Load a stored tool into the editor and save it again without edits. */
export function roundTripTool(tool: ExistingTool, connectorType: string): ToolPayload {
  const form = formStateFromParsed(parseExistingTool(tool, connectorType));
  return buildToolPayload(editorDataFromForm(form, connectorType), connectorType);
}
