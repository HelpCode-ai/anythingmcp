import { Injectable, Logger } from '@nestjs/common';
import { capToolName, pathForToolName } from './tool-name.util';

const SwaggerParser = require('swagger-parser');
import axios from 'axios';
 
const yaml = require('js-yaml') as { load: (s: string) => unknown };
import { assertSafeOutboundUrl } from '../../common/ssrf.util';
import { normalizeOpenApi31 } from './openapi-3.1-normalizer';
import { outboundAxiosOptions } from '../../common/outbound-http';
import { parseSpecOffThread, shouldParseOffThread } from './openapi-parse-offthread';

// Resolve only the $refs inside the document. Without these options
// swagger-parser reads a string spec as a file path or URL, and follows
// external $refs to local files or to any host, past assertSafeOutboundUrl.
const SWAGGER_PARSER_OPTIONS = { resolve: { external: false, file: false, http: false } };

export interface ParsedTool {
  name: string;
  /**
   * OpenAPI operationId of the source operation, when available. Preserved
   * across re-imports as the stable identifier for matching: if the user
   * renames the operationId in the spec, the parsed tool name will change
   * too, but this field still points at the same logical endpoint.
   */
  operationId?: string;
  description: string;
  parameters: Record<string, unknown>;
  endpointMapping: {
    method: string;
    path: string;
    queryParams?: Record<string, unknown>;
    bodyMapping?: Record<string, unknown>;
    bodyTemplate?: string;
    bodyEncoding?: string;
    headers?: Record<string, string>;
  };
  responseMapping?: {
    type: string;
    fields?: string[];
  };
  /**
   * JSON Schema of the tool's response, derived from the source format at import
   * time (OpenAPI responses, Postman example bodies, GraphQL return type, …).
   * Served to MCP clients as the tool's outputSchema and mined by the knowledge
   * graph. Null/undefined when the format carries no response shape.
   */
  outputSchema?: Record<string, unknown> | null;
}

export interface ParsedSpec {
  tools: ParsedTool[];
  /**
   * Best-effort healthcheck path inferred from the spec. Used to populate
   * Connector.healthcheckPath on import so the "Test connection" UI hits a
   * meaningful endpoint instead of "/" (which 404s for most APIs that don't
   * have a root handler).
   */
  healthcheckPath?: string;
}

const PASTE_SPEC_HINT =
  'Open the address in your browser, copy the whole spec, clear the URL field and paste the spec into the content field instead.';

/**
 * Why a spec URL could not be downloaded, in words a user can act on. Some
 * documentation sites block downloads that do not come from a browser (bot
 * checks that redirect in a loop or answer 403): the raw axios message
 * ("Maximum number of redirects exceeded") says nothing about the way out,
 * which is pasting the spec.
 */
export function describeSpecDownloadFailure(url: string, err: any): string {
  const status: number | undefined = err?.response?.status;
  if (err?.code === 'ERR_FR_TOO_MANY_REDIRECTS') {
    return `${url} keeps redirecting and never returns the spec: the site probably blocks downloads that do not come from a browser. ${PASTE_SPEC_HINT}`;
  }
  if (status === 401 || status === 403 || status === 429) {
    return `${url} refused the download (HTTP ${status}): the site probably blocks downloads that do not come from a browser, or needs a sign-in. ${PASTE_SPEC_HINT}`;
  }
  if (status) {
    return `${url} answered HTTP ${status} instead of the spec. Check the address, or paste the spec into the content field instead.`;
  }
  if (err?.code === 'ECONNABORTED' || err?.code === 'ETIMEDOUT') {
    return `${url} did not answer within 15 seconds. ${PASTE_SPEC_HINT}`;
  }
  return `Could not download ${url}: ${err?.message ?? err}. Check the address, or paste the spec into the content field instead.`;
}

@Injectable()
export class OpenApiParser {
  private readonly logger = new Logger(OpenApiParser.name);

  /**
   * Backward-compatible: returns just the tools. New callers should prefer
   * parseSpec() which also surfaces the inferred healthcheckPath.
   */
  async parse(spec: string | Record<string, unknown>): Promise<ParsedTool[]> {
    const result = await this.parseSpec(spec);
    return result.tools;
  }

  /**
   * Like parse() but also reports the auto-detected healthcheckPath.
   * A large spec is parsed on a worker thread (openapi-parse-offthread.ts),
   * so validating it does not stall the server.
   */
  async parseSpec(
    spec: string | Record<string, unknown>,
  ): Promise<ParsedSpec> {
    if (!shouldParseOffThread(spec)) return this.parseSpecInProcess(spec);
    this.logger.debug('Parsing OpenAPI specification on a worker thread...');
    const result = await parseSpecOffThread(spec);
    this.logger.log(`Extracted ${result.tools.length} tools from OpenAPI spec`);
    return result;
  }

  /** parseSpec on the calling thread. Also the worker thread's entry point. */
  async parseSpecInProcess(
    spec: string | Record<string, unknown>,
  ): Promise<ParsedSpec> {
    this.logger.debug('Parsing OpenAPI specification...');

    const rawSpec = typeof spec === 'string' ? this.decodeSpecString(spec) : spec;
    if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) {
      throw new Error(
        'This is not an OpenAPI document. Paste the JSON or YAML of the spec, or import it from its URL.',
      );
    }

    // OpenAPI 3.1 isn't supported by swagger-parser's validator (the upstream
    // schema is OAS 3.0 only). Skip validation in that case — the dereference
    // step still resolves $ref so we can extract tools, just without schema
    // validation. This is intentional: rejecting 3.1 outright (the previous
    // behaviour) blocks every modern spec from MS, AWS, etc.
    // YAML reads an unquoted `openapi: 3.0` as the number 3 (and `3.1` as
    // 3.1): spell it out as the version string it stands for.
    const openapi = (rawSpec as { openapi?: unknown }).openapi;
    if (typeof openapi === 'number' && Number.isFinite(openapi)) {
      (rawSpec as any).openapi = Number.isInteger(openapi) ? `${openapi}.0.0` : `${openapi}.0`;
    }
    const declaredVersion =
      typeof (rawSpec as any).openapi === 'string' ? ((rawSpec as any).openapi as string) : '';
    const isOpenApi31 = declaredVersion.startsWith('3.1');
    assertSpecShape(rawSpec as Record<string, unknown>);

    // swagger-parser only recognises OAS 3.0.0–3.0.3; newer patch releases
    // (3.0.4 is current as of 2024 — e.g. the canonical Swagger Petstore) are
    // rejected as "Unsupported OpenAPI version" even though they're 3.0-compatible.
    // Coerce the declared patch version down so validation/dereference accept it.
    if (/^3\.0\.[4-9]/.test(declaredVersion) && (rawSpec as any).openapi) {
      (rawSpec as any).openapi = '3.0.3';
    }

    // For 3.1 docs, translate the JSON-Schema-2020-12 constructs we know break
    // the downstream extractor (nullable unions, const, examples plural, numeric
    // exclusiveMin/Max) into their 3.0 equivalents. This runs *before*
    // dereference so it applies inside referenced subschemas too.
    if (isOpenApi31) {
      normalizeOpenApi31(rawSpec);
    }

    let api: unknown;
    try {
      api = isOpenApi31
        ? await SwaggerParser.dereference(rawSpec as any, SWAGGER_PARSER_OPTIONS)
        : await SwaggerParser.validate(rawSpec as any, SWAGGER_PARSER_OPTIONS);
    } catch (err: any) {
      // swagger-parser's bundled validator only knows OAS 3.0.0–3.0.3, so newer
      // patch releases (e.g. 3.0.4, current as of 2024) are rejected as
      // "Unsupported OpenAPI version". Dereference doesn't validate the version,
      // so fall back to it (same path as 3.1) to still extract tools.
      if (err?.message?.includes('Unsupported OpenAPI version')) {
        try {
          api = await SwaggerParser.dereference(rawSpec as any, SWAGGER_PARSER_OPTIONS);
        } catch {
          throw new Error(
            'This OpenAPI document declares a version we don\'t fully support. ' +
              'Try with an OpenAPI 3.0 spec, or contact support if the problem persists.',
          );
        }
      } else {
        throw err;
      }
    }

    const tools = this.extractTools(api);
    const healthcheckPath = this.detectHealthcheckPath(api);
    return { tools, healthcheckPath };
  }

  /**
   * Pick a sensible default healthcheck path for the connector. Priorities:
   *   1. A path matching one of /health, /healthz, /_health, /ping, /status
   *      that has a GET operation with no required parameters.
   *   2. The first GET operation in the spec with no required parameters.
   *   3. Undefined — caller falls back to "/".
   */
  private detectHealthcheckPath(api: unknown): string | undefined {
    const paths = (api as { paths?: Record<string, any> })?.paths;
    if (!paths) return undefined;

    const preferred = ['/health', '/healthz', '/_health', '/ping', '/status'];
    const isParamFreeGet = (op: any): boolean => {
      if (!op || typeof op !== 'object') return false;
      const requiredParams = (op.parameters || []).filter((p: any) => p?.required);
      return requiredParams.length === 0;
    };

    for (const candidate of preferred) {
      const op = paths[candidate]?.get;
      if (isParamFreeGet(op)) return candidate;
    }

    for (const [path, methods] of Object.entries(paths)) {
      if (path.includes('{')) continue; // skip parametric paths
      const get = (methods as any)?.get;
      if (isParamFreeGet(get)) return path;
    }

    return undefined;
  }

  /**
   * Accept JSON or YAML. Many real-world specs (Stripe, Datadog, AWS, GitHub)
   * are distributed as YAML; the previous JSON-only path produced
   * "Unexpected token 'o'" errors and ate four user attempts in production.
   */
  private decodeSpecString(input: string): unknown {
    const trimmed = input.trimStart();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      return JSON.parse(input);
    }
    try {
      return yaml.load(input);
    } catch (yamlErr) {
      // Last-resort: try JSON anyway so the original error surfaces if the
      // input is genuinely malformed.
      try {
        return JSON.parse(input);
      } catch {
        throw new Error(
          `Spec is neither valid JSON nor valid YAML. ${(yamlErr as Error).message || ''}`.trim(),
        );
      }
    }
  }

  async parseFromUrl(url: string): Promise<ParsedTool[]> {
    return (await this.parseSpecFromUrl(url)).tools;
  }

  async parseSpecFromUrl(url: string): Promise<ParsedSpec> {
    this.logger.debug(`Fetching OpenAPI spec from: ${url}`);

    await assertSafeOutboundUrl(url);
    let response;
    try {
      response = await axios.get(url, { timeout: 15000, ...outboundAxiosOptions() });
    } catch (err: any) {
      throw new Error(describeSpecDownloadFailure(url, err));
    }

    // If the response is already a valid spec object, parse directly
    if (typeof response.data === 'object' && response.data !== null) {
      return this.parseSpec(response.data);
    }

    const text = typeof response.data === 'string' ? response.data : '';

    // If it looks like JSON or YAML, try parsing directly
    const trimmed = text.trimStart();
    if (trimmed.startsWith('{') || trimmed.startsWith('openapi') || trimmed.startsWith('swagger')) {
      return this.parseSpec(text);
    }

    // Response is likely HTML (Swagger UI page) — try to resolve the actual spec
    if (text.includes('<html') || text.includes('swagger-ui') || text.includes('<!DOCTYPE')) {
      this.logger.debug('Detected Swagger UI HTML page, attempting to resolve spec URL...');
      const spec = await this.resolveSpecFromSwaggerUi(url, text);
      if (spec) {
        return this.parseSpec(spec);
      }
    }

    // An HTML page with no spec in it: often a bot check or a sign-in page.
    if (text.includes('<html') || text.includes('<!DOCTYPE')) {
      throw new Error(
        `${url} answered with a web page, not an OpenAPI spec. ${PASTE_SPEC_HINT}`,
      );
    }

    // Fallback: try parsing as-is (will throw a descriptive error)
    return this.parseSpec(response.data);
  }

  /**
   * When a user provides a Swagger UI page URL instead of the raw spec URL,
   * attempt to find and fetch the actual OpenAPI spec by:
   *   1. Extracting the spec URL from the HTML (e.g. SwaggerUIBundle({ url: "..." }))
   *   2. Fetching swagger-ui-init.js for embedded specs (swagger-ui-express / NestJS)
   *   3. Trying common spec endpoint paths relative to the base URL
   */
  private async resolveSpecFromSwaggerUi(
    pageUrl: string,
    html: string,
  ): Promise<Record<string, unknown> | string | null> {
    const base = new URL(pageUrl);

    // 1. Try to extract a spec URL from the HTML (SwaggerUIBundle({ url: "..." }))
    const urlMatch = html.match(
      /SwaggerUIBundle\s*\(\s*\{[^}]*url\s*:\s*["']([^"']+)["']/s,
    );
    if (urlMatch?.[1]) {
      const specUrl = new URL(urlMatch[1], pageUrl).href;
      this.logger.debug(`Found spec URL in HTML: ${specUrl}`);
      try {
        await assertSafeOutboundUrl(specUrl);
        const specResp = await axios.get(specUrl, {
          timeout: 15000,
          ...outboundAxiosOptions(),
        });
        return specResp.data;
      } catch {
        this.logger.debug(`Failed to fetch spec from extracted URL: ${specUrl}`);
      }
    }

    // 2. Try swagger-ui-init.js (swagger-ui-express embeds the spec inline)
    const initJsUrl = new URL('swagger-ui-init.js', pageUrl.endsWith('/') ? pageUrl : pageUrl + '/').href;
    try {
      await assertSafeOutboundUrl(initJsUrl);
      const initResp = await axios.get(initJsUrl, {
        timeout: 15000,
        ...outboundAxiosOptions(),
      });
      const initJs = typeof initResp.data === 'string' ? initResp.data : '';
      // The spec is embedded as: let defined = { ... "swaggerDoc": { <the spec> }, ... }
      const docMatch = initJs.match(/"swaggerDoc"\s*:\s*(\{[\s\S]+\})\s*,\s*"customOptions"/);
      if (docMatch?.[1]) {
        this.logger.debug('Extracted embedded spec from swagger-ui-init.js');
        return JSON.parse(docMatch[1]);
      }
      // Alternative pattern: spec property in options
      const specMatch = initJs.match(/"spec"\s*:\s*(\{[\s\S]+\})\s*,\s*"customOptions"/);
      if (specMatch?.[1]) {
        this.logger.debug('Extracted embedded spec from swagger-ui-init.js (spec field)');
        return JSON.parse(specMatch[1]);
      }
    } catch {
      this.logger.debug('No swagger-ui-init.js found');
    }

    // 3. Try common spec endpoint paths
    const origin = base.origin;
    const commonPaths = [
      '/openapi.json',
      '/swagger.json',
      '/api-docs',
      '/docs-json',
      '/docs-yaml',
      '/api/swagger.json',
      '/v1/openapi.json',
      '/v2/openapi.json',
      '/v3/openapi.json',
      '/docs/openapi.json',
      '/swagger/v1/swagger.json',
      '/api-docs.json',
    ];
    for (const path of commonPaths) {
      try {
        const candidate = `${origin}${path}`;
        await assertSafeOutboundUrl(candidate);
        const resp = await axios.get(candidate, {
          timeout: 5000,
          ...outboundAxiosOptions(),
        });
        if (
          typeof resp.data === 'object' &&
          resp.data !== null &&
          (resp.data.openapi || resp.data.swagger)
        ) {
          this.logger.debug(`Found spec at common path: ${origin}${path}`);
          return resp.data;
        }
      } catch {
        // continue to next path
      }
    }

    this.logger.warn(
      'Could not resolve OpenAPI spec from Swagger UI page. ' +
        'Please provide the direct URL to the JSON/YAML spec instead of the Swagger UI page.',
    );
    return null;
  }

  private extractTools(api: any): ParsedTool[] {
    const tools: ParsedTool[] = [];
    const paths = api.paths || {};

    for (const [path, pathItem] of Object.entries(paths)) {
      const methods = ['get', 'post', 'put', 'patch', 'delete'];
      for (const method of methods) {
        const operation = (pathItem as any)[method];
        if (!operation) continue;

        const tool = this.operationToTool(method, path, operation, api, (pathItem as any).parameters);
        if (tool) tools.push(tool);
      }
    }

    this.logger.log(`Extracted ${tools.length} tools from OpenAPI spec`);
    return tools;
  }

  private operationToTool(
    method: string,
    path: string,
    operation: any,
    api: any,
    pathItemParameters?: any[],
  ): ParsedTool | null {
    const name = this.generateToolName(method, path, operation);
    const description = this.generateDescription(operation);

    const properties: Record<string, any> = {};
    const required: string[] = [];
    const queryParams: Record<string, string> = {};
    const bodyMapping: Record<string, string> = {};
    const headerMapping: Record<string, string> = {};

    // Parameters declared on the path item apply to every operation under it
    // (swagger-parser does not copy them down); the operation's own entry
    // wins on the same name + location.
    const allParams = mergeParameters(pathItemParameters, operation.parameters);

    // Path parameters
    const pathParams = allParams.filter(
      (p: any) => p.in === 'path',
    );
    for (const param of pathParams) {
      properties[param.name] = this.paramToJsonSchema(param);
      required.push(param.name);
    }

    // Query parameters
    const queryParamsDef = allParams.filter(
      (p: any) => p.in === 'query',
    );
    for (const param of queryParamsDef) {
      properties[param.name] = this.paramToJsonSchema(param);
      if (param.required) required.push(param.name);
      queryParams[param.name] = `$${param.name}`;
    }

    // Header parameters (non-auth)
    const headerParams = allParams.filter(
      (p: any) =>
        p.in === 'header' &&
        !['authorization', 'content-type'].includes(p.name.toLowerCase()),
    );
    for (const param of headerParams) {
      properties[param.name] = this.paramToJsonSchema(param);
      if (param.required) required.push(param.name);
      // Sent as a header: the engine resolves `$name` from the call's
      // arguments and leaves the header out when the value is not given.
      headerMapping[param.name] = `$${param.name}`;
    }

    // Request body. OpenAPI 3 declares it as `requestBody`; Swagger 2.0 as a
    // parameter `in: body` (Amazon SP-API models, many older APIs), which was
    // dropped before, so those tools sent no body and no Content-Type.
    const requestBody = operation.requestBody;
    const swaggerBody = allParams.find((p: any) => p.in === 'body' && p.schema);
    let declaresJsonBody = false;
    let bodyIsRequired = false;
    if (requestBody || swaggerBody) {
      const content = requestBody?.content;
      const jsonContent = requestBody
        ? content?.['application/json'] || content?.['application/x-www-form-urlencoded']
        : { schema: swaggerBody.schema };
      declaresJsonBody = !!jsonContent?.schema;
      bodyIsRequired = !!(requestBody?.required || swaggerBody?.required);
      if (jsonContent?.schema) {
        const bodyProps = this.flattenSchema(jsonContent.schema, api);
        for (const [propName, propSchema] of Object.entries(bodyProps)) {
          properties[propName] = propSchema;
          bodyMapping[propName] = `$${propName}`;
        }
        const bodyRequired = jsonContent.schema.required || [];
        for (const r of bodyRequired) {
          if (!required.includes(r)) required.push(r);
        }
      }
    }

    const parameters: Record<string, unknown> = {
      type: 'object',
      properties,
    };
    if (required.length > 0) {
      parameters.required = required;
    }

    const endpointMapping: ParsedTool['endpointMapping'] = {
      method: method.toUpperCase(),
      path,
    };
    if (Object.keys(queryParams).length > 0) {
      endpointMapping.queryParams = queryParams;
    }
    if (Object.keys(bodyMapping).length > 0) {
      endpointMapping.bodyMapping = bodyMapping;
    } else if (declaresJsonBody && bodyIsRequired) {
      // A required body whose schema has no fields of its own: send `{}`, so
      // the request still carries a JSON body and its Content-Type.
      endpointMapping.bodyTemplate = '{}';
    }
    if (Object.keys(headerMapping).length > 0) {
      endpointMapping.headers = headerMapping;
    }

    const result: ParsedTool = { name, description, parameters, endpointMapping };
    if (typeof operation.operationId === 'string' && operation.operationId.length > 0) {
      result.operationId = operation.operationId;
    }
    const outputSchema = this.extractOutputSchema(operation, api);
    if (outputSchema) result.outputSchema = outputSchema;
    return result;
  }

  /**
   * Derive a JSON Schema for the tool's response from the operation's success
   * response (first 2xx, else `default`). Returns only object/array shapes —
   * scalar/empty responses carry no field structure worth serving.
   */
  private extractOutputSchema(
    operation: any,
    api: any,
  ): Record<string, unknown> | undefined {
    const responses = operation?.responses;
    if (!responses || typeof responses !== 'object') return undefined;

    const key =
      Object.keys(responses).find((k) => /^2\d\d$/.test(k) || /^2xx$/i.test(k)) ??
      (responses.default ? 'default' : undefined);
    if (!key) return undefined;

    const resp = this.resolveRef(responses[key], api);
    const content = resp?.content;
    if (!content || typeof content !== 'object') return undefined;

    const jsonKey = Object.keys(content).find(
      (k) => k === 'application/json' || /[+/]json$/i.test(k),
    );
    const schema = jsonKey ? content[jsonKey]?.schema : undefined;
    if (!schema) return undefined;

    const out = this.openApiSchemaToJsonSchema(schema, api, 0);
    return out && (out.type === 'object' || out.type === 'array') ? out : undefined;
  }

  /** Convert an OpenAPI schema (with $ref/allOf/oneOf) to a plain JSON Schema. */
  private openApiSchemaToJsonSchema(
    schema: any,
    api: any,
    depth: number,
  ): Record<string, unknown> | undefined {
    if (!schema || typeof schema !== 'object' || depth > 6) return undefined;

    if (schema.$ref) {
      const resolved = this.resolveRef(schema, api);
      if (!resolved || resolved === schema) return undefined;
      return this.openApiSchemaToJsonSchema(resolved, api, depth + 1);
    }

    // Composition: merge object props across allOf; pick the first branch of
    // oneOf/anyOf (good enough to surface field names).
    const combos = schema.allOf || schema.oneOf || schema.anyOf;
    if (Array.isArray(combos) && combos.length) {
      if (schema.allOf) {
        const props: Record<string, unknown> = {};
        for (const sub of combos) {
          const s = this.openApiSchemaToJsonSchema(sub, api, depth + 1);
          if (s?.properties) Object.assign(props, s.properties);
        }
        return Object.keys(props).length
          ? { type: 'object', properties: props, additionalProperties: true }
          : undefined;
      }
      return this.openApiSchemaToJsonSchema(combos[0], api, depth + 1);
    }

    const type = schema.type || (schema.properties ? 'object' : schema.items ? 'array' : undefined);

    if (type === 'array' || schema.items) {
      const items = this.openApiSchemaToJsonSchema(schema.items, api, depth + 1);
      return items ? { type: 'array', items } : { type: 'array' };
    }

    if (type === 'object' || schema.properties) {
      const properties: Record<string, unknown> = {};
      let count = 0;
      for (const [k, v] of Object.entries(schema.properties || {})) {
        if (count++ >= 200) break;
        properties[k] =
          this.openApiSchemaToJsonSchema(v, api, depth + 1) ?? {
            type: (v as any)?.type || 'string',
          };
      }
      return { type: 'object', properties, additionalProperties: true };
    }

    return type ? { type } : undefined;
  }

  /** Resolve a local `$ref` against the (possibly non-dereferenced) spec. */
  private resolveRef(node: any, api: any): any {
    if (!node || typeof node !== 'object' || !node.$ref) return node;
    if (typeof node.$ref !== 'string' || !node.$ref.startsWith('#/')) return node;
    const segments = node.$ref.slice(2).split('/').map((s: string) =>
      s.replace(/~1/g, '/').replace(/~0/g, '~'),
    );
    let resolved: any = api;
    for (const seg of segments) {
      resolved = resolved?.[seg];
      if (resolved == null) return undefined;
    }
    return resolved;
  }

  private generateToolName(
    method: string,
    path: string,
    operation: any,
  ): string {
    if (operation.operationId) {
      return capToolName(
        operation.operationId
          .replace(/[^a-zA-Z0-9]/g, '_')
          .replace(/_+/g, '_')
          .replace(/^_|_$/g, '')
          .toLowerCase(),
      );
    }

    const cleanPath = pathForToolName(path)
      .replace(/\{[^}]+\}/g, '')
      .replace(/[^a-zA-Z0-9]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '');

    return capToolName(`${method}_${cleanPath}`.toLowerCase());
  }

  private generateDescription(operation: any): string {
    const parts: string[] = [];
    if (operation.summary) parts.push(operation.summary);
    if (operation.description && operation.description !== operation.summary) {
      parts.push(operation.description);
    }
    return parts.join('. ') || 'No description available';
  }

  private paramToJsonSchema(param: any): Record<string, unknown> {
    const schema: Record<string, unknown> = {};

    if (param.schema) {
      schema.type = param.schema.type || 'string';
      if (param.schema.enum) schema.enum = param.schema.enum;
      if (param.schema.default !== undefined)
        schema.default = param.schema.default;
      if (param.schema.format) schema.format = param.schema.format;
      if (param.schema.nullable) schema.nullable = param.schema.nullable;
      if (param.schema.example !== undefined) schema.example = param.schema.example;
    } else {
      schema.type = param.type || 'string';
    }

    if (param.description) schema.description = param.description;

    return schema;
  }

  private flattenSchema(
    schema: any,
    api: any,
  ): Record<string, Record<string, unknown>> {
    const result: Record<string, Record<string, unknown>> = {};

    if (schema.$ref) {
      const refPath = schema.$ref.replace('#/', '').split('/');
      let resolved = api;
      for (const segment of refPath) {
        resolved = resolved?.[segment];
      }
      if (resolved) {
        return this.flattenSchema(resolved, api);
      }
      return result;
    }

    const properties = schema.properties || {};
    for (const [name, propSchema] of Object.entries(properties)) {
      const prop = propSchema as any;
      const entry: Record<string, unknown> = { type: prop.type || 'string' };
      if (prop.description) entry.description = prop.description;
      if (prop.enum) entry.enum = prop.enum;
      if (prop.format) entry.format = prop.format;
      if (prop.default !== undefined) entry.default = prop.default;
      if (prop.nullable) entry.nullable = prop.nullable;
      if (prop.example !== undefined) entry.example = prop.example;
      result[name] = entry;
    }

    return result;
  }
}

/** Path-item parameters plus the operation's, the operation's entry winning on name + `in`. */
function mergeParameters(pathItemParameters: unknown, operationParameters: unknown): any[] {
  const list = (v: unknown): any[] => (Array.isArray(v) ? v.filter((p) => p && typeof p === 'object') : []);
  const own = list(operationParameters);
  const ownKeys = new Set(own.map((p) => `${p.in}:${p.name}`));
  return [...list(pathItemParameters).filter((p) => !ownKeys.has(`${p.in}:${p.name}`)), ...own];
}

/**
 * Refuses a JSON or YAML object that is not an OpenAPI or Swagger document
 * with a message the user can act on. swagger-parser's own message for it is
 * "[object Object] is not a valid Openapi API definition" (Cloud, Dec 2026:
 * users retried the same file four times). Same conditions as swagger-parser:
 * `openapi` or `swagger`, plus `info` and `paths` (its dereference step for
 * 3.1 documents asks for `paths` too).
 */
function assertSpecShape(doc: Record<string, unknown>): void {
  if (doc.openapi === undefined && doc.swagger === undefined) {
    throw new Error(
      'This is not an OpenAPI document: it has no `openapi` or `swagger` field. ' +
        'Paste the JSON or YAML of the API spec (often linked as openapi.json or swagger.json), or import it from its URL.',
    );
  }
  const missing = ['info', 'paths'].filter((key) => doc[key] === undefined);
  if (missing.length) {
    throw new Error(
      `This OpenAPI document has no \`${missing.join('` or `')}\` section, which every OpenAPI document needs.`,
    );
  }
}
