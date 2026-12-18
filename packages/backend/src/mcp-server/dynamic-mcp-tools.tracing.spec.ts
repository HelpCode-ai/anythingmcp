import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { AxiosError } from 'axios';
import { DynamicMcpTools } from './dynamic-mcp-tools';
import type { RegisteredTool } from './tool-registry';
import { TOOL_CALL_SPAN_ATTRIBUTES } from './tool-call-span';

/**
 * The tool-call span (#990) leaves the user's network through an OTLP
 * exporter, so these specs run real tool calls and check the finished span:
 * only listed attributes, and none of the call's parameter values, response
 * body, connector URL (with its query string) or headers anywhere in it.
 */

const PARAM = 'param-value-7f3a';
const NESTED_PARAM = 'nested-param-91c2';
const BODY = 'response-body-5d8e';
const URL_QUERY = 'url-query-token-2b6f';
const HEADER = 'header-secret-c4e1';
const MARKERS = [PARAM, NESTED_PARAM, BODY, URL_QUERY, HEADER];

function makeTool(): RegisteredTool {
  return {
    id: 'tool-1',
    connectorId: 'conn-1',
    organizationId: 'org-1',
    name: 'list_devices',
    description: 'List devices',
    parameters: { type: 'object', properties: {} },
    connectorType: 'REST',
    connectorConfig: {
      baseUrl: `https://api.example.com/v1?token=${URL_QUERY}`,
      authType: 'NONE',
      headers: { 'X-Api-Key': HEADER },
    },
    endpointMapping: { method: 'GET', path: '/devices' },
  };
}

function build(tool: RegisteredTool, restEngine: { execute: jest.Mock; executeWithMeta: jest.Mock }) {
  const rejected = { execute: jest.fn().mockRejectedValue(new Error('Unexpected engine call')) };
  return new DynamicMcpTools(
    { getTool: () => tool, getToolForOrg: () => tool } as any,
    { logInvocation: jest.fn().mockResolvedValue(undefined) } as any,
    { get: jest.fn().mockResolvedValue(null), set: jest.fn(), incr: jest.fn(), expire: jest.fn(), ttl: jest.fn() } as any,
    { checkLicenseActive: jest.fn().mockResolvedValue(undefined) } as any,
    { isCloud: () => false } as any,
    {} as any,
    restEngine as any,
    rejected as any,
    rejected as any,
    rejected as any,
    rejected as any,
    { scheduleObservationalIngest: jest.fn() } as any,
    { recentEvents: jest.fn().mockResolvedValue([]) } as any,
    rejected as any,
  );
}

describe('DynamicMcpTools — tool-call span (OpenTelemetry)', () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

  beforeAll(() => {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    trace.setGlobalTracerProvider(provider);
  });

  afterEach(() => exporter.reset());

  afterAll(() => {
    trace.disable();
    context.disable();
  });

  const toolSpan = async (): Promise<ReadableSpan> => {
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans().filter((s) => s.name.startsWith('tools/call '));
    expect(spans).toHaveLength(1);
    return spans[0];
  };

  /** The rule from #990: listed attributes only, and no value of the call in the span. */
  const expectNothingLeaks = (span: ReadableSpan) => {
    for (const key of Object.keys(span.attributes)) {
      expect(TOOL_CALL_SPAN_ATTRIBUTES).toContain(key);
    }
    const everything = JSON.stringify({
      name: span.name,
      attributes: span.attributes,
      events: span.events,
      status: span.status,
      links: span.links,
    });
    for (const marker of MARKERS) {
      expect(everything).not.toContain(marker);
    }
  };

  const call = (executor: DynamicMcpTools) =>
    executor.executeTool(
      'list_devices',
      { q: PARAM, filter: { owner: NESTED_PARAM } },
      { organizationId: 'org-1', mcpServerId: 'srv-1' } as any,
    );

  it('records a successful call with ids and the outcome, and nothing of the call itself', async () => {
    const body = { devices: [{ id: 1, hostname: BODY }] };
    const executor = build(makeTool(), {
      execute: jest.fn().mockResolvedValue(body),
      executeWithMeta: jest.fn().mockResolvedValue({ body, headers: {} }),
    });

    const res = await call(executor);
    expect(res.isError).toBeUndefined();

    const span = await toolSpan();
    expect(span.name).toBe('tools/call list_devices');
    expect(span.attributes).toEqual({
      'mcp.method.name': 'tools/call',
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'list_devices',
      'anythingmcp.organization.id': 'org-1',
      'anythingmcp.mcp_server.id': 'srv-1',
      'anythingmcp.connector.id': 'conn-1',
      'anythingmcp.connector.type': 'REST',
      'anythingmcp.tool.status': 'success',
    });
    expectNothingLeaks(span);
  });

  it('records a failed upstream call by status code and error type, without its URL or body', async () => {
    const tool = makeTool();
    const err = new AxiosError(
      'Request failed with status code 400',
      'ERR_BAD_REQUEST',
      { url: `/devices?q=${PARAM}`, baseURL: tool.connectorConfig.baseUrl, headers: { 'X-Api-Key': HEADER } } as any,
      undefined,
      {
        status: 400,
        statusText: 'Bad Request',
        headers: {},
        config: {} as any,
        data: { detail: `unknown device ${BODY}`, echo: PARAM },
      },
    );
    const executor = build(tool, {
      execute: jest.fn().mockRejectedValue(err),
      executeWithMeta: jest.fn().mockRejectedValue(err),
    });

    const res = await call(executor);
    expect(res.isError).toBe(true);

    const span = await toolSpan();
    expect(span.attributes).toMatchObject({
      'anythingmcp.tool.status': 'error',
      'anythingmcp.upstream.status_code': 400,
      'error.type': 'tool_error',
    });
    expect(span.status.message).toBeUndefined();
    expectNothingLeaks(span);
  });
});
