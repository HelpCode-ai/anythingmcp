import { context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import {
  annotateToolCallSpan,
  errorType,
  safeAttributes,
  TOOL_CALL_SPAN_ATTRIBUTES,
  withToolCallSpan,
} from './tool-call-span';

describe('tool-call-span', () => {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  const contextManager = new AsyncLocalStorageContextManager();

  beforeAll(() => {
    context.setGlobalContextManager(contextManager.enable());
    trace.setGlobalTracerProvider(provider);
  });

  afterEach(() => exporter.reset());

  afterAll(() => {
    trace.disable();
    context.disable();
  });

  const only = async () => {
    await provider.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    return spans[0];
  };

  it('names the span after the MCP method and the tool, with the MCP and GenAI attributes', async () => {
    await withToolCallSpan({ toolName: 'gsc_list_sites', organizationId: 'org-1', mcpServerId: 'srv-1' }, async () => ({
      content: [],
    }));

    const span = await only();
    expect(span.name).toBe('tools/call gsc_list_sites');
    expect(span.kind).toBe(SpanKind.SERVER);
    expect(span.attributes).toEqual({
      'mcp.method.name': 'tools/call',
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.tool.name': 'gsc_list_sites',
      'anythingmcp.organization.id': 'org-1',
      'anythingmcp.mcp_server.id': 'srv-1',
    });
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
  });

  it('adds the outcome logToolCall reports while the call runs', async () => {
    await withToolCallSpan({ toolName: 'gads_list_campaigns' }, async () => {
      annotateToolCallSpan({ connectorId: 'conn-1', connectorType: 'REST', status: 'SUCCESS', upstreamStatus: 200 });
      return { content: [] };
    });

    expect((await only()).attributes).toMatchObject({
      'anythingmcp.connector.id': 'conn-1',
      'anythingmcp.connector.type': 'REST',
      'anythingmcp.tool.status': 'success',
      'anythingmcp.upstream.status_code': 200,
    });
  });

  it('marks a result with isError failed, without a description', async () => {
    await withToolCallSpan({ toolName: 't' }, async () => ({ content: [], isError: true }));

    const span = await only();
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(span.attributes['error.type']).toBe('tool_error');
  });

  it('rethrows an error and records its type only, never its message', async () => {
    class UpstreamError extends Error {}
    await expect(
      withToolCallSpan({ toolName: 't' }, async () => {
        throw new UpstreamError('400 Bad Request: {"email":"jane@example.com"}');
      }),
    ).rejects.toThrow(UpstreamError);

    const span = await only();
    expect(span.attributes['error.type']).toBe('UpstreamError');
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(span.events).toEqual([]);
    expect(JSON.stringify(span.attributes)).not.toContain('jane@example.com');
  });

  it('is a no-op outside a tool-call span', async () => {
    expect(() => annotateToolCallSpan({ status: 'ERROR' })).not.toThrow();
    await provider.forceFlush();
    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  describe('safeAttributes', () => {
    it('keeps only listed keys with string, number or boolean values', () => {
      expect(
        safeAttributes({
          'gen_ai.tool.name': 'ok',
          'anythingmcp.upstream.status_code': 404,
          'anythingmcp.connector.id': '',
          'anythingmcp.organization.id': undefined,
          'anythingmcp.connector.type': { nested: true },
          ...({ 'url.full': 'https://api.example.com/x?token=abc', 'http.request.header.authorization': 'Bearer x' } as object),
        }),
      ).toEqual({ 'gen_ai.tool.name': 'ok', 'anythingmcp.upstream.status_code': 404 });
    });

    it('lists no attribute that could carry a URL, a header, a parameter or a body', () => {
      for (const key of TOOL_CALL_SPAN_ATTRIBUTES) {
        expect(key).not.toMatch(/url|header|param|argument|body|request|response|message|query/i);
      }
    });
  });

  describe('errorType', () => {
    it('prefers a code, then the class name, never the message', () => {
      expect(errorType(Object.assign(new Error('x'), { code: 'ARGUMENT_NOT_ALLOWED' }))).toBe('ARGUMENT_NOT_ALLOWED');
      expect(errorType(new TypeError('secret value in message'))).toBe('TypeError');
      expect(errorType(Object.assign(new Error('x'), { code: 'has spaces and secrets' }))).toBe('Error');
      expect(errorType('a string')).toBe('_OTHER');
      expect(errorType(null)).toBe('_OTHER');
    });
  });
});
