/**
 * One OpenTelemetry span per MCP tool call (#990), following the OpenTelemetry
 * MCP semantic conventions: named `tools/call {tool}`, with `mcp.method.name`,
 * `gen_ai.operation.name: execute_tool` and `gen_ai.tool.name`.
 *
 * WHAT A SPAN CARRIES. AnythingMCP's promise is that data stays in the user's
 * network, and a trace exporter is an easy way to break that by accident. So a
 * tool-call span only ever carries the attributes in TOOL_CALL_SPAN_ATTRIBUTES:
 * names, ids, a status and a status code. Never a parameter value, a response
 * body, a URL (with its query string) or a header, and never an error message
 * (an upstream error often quotes the request or the response); a failure is
 * described by `error.type` alone. Any other key is dropped by safeAttributes.
 *
 * The upstream HTTP request becomes a child span on its own (the http
 * auto-instrumentation in tracing.ts), because the tool span is active while
 * the call runs. With OTEL_EXPORTER_OTLP_ENDPOINT unset no tracer provider is
 * registered, the API hands out no-op spans, and this costs nothing.
 */
import { context, createContextKey, SpanKind, SpanStatusCode, trace, type Attributes, type Span } from '@opentelemetry/api';
import { APP_VERSION } from '../common/app-version';

/** Every attribute a tool-call span may carry. Anything else is dropped. */
export const TOOL_CALL_SPAN_ATTRIBUTES = [
  'mcp.method.name',
  'gen_ai.operation.name',
  'gen_ai.tool.name',
  'anythingmcp.organization.id',
  'anythingmcp.mcp_server.id',
  'anythingmcp.connector.id',
  'anythingmcp.connector.type',
  'anythingmcp.tool.status',
  'anythingmcp.upstream.status_code',
  'error.type',
] as const;

type ToolCallSpanAttribute = (typeof TOOL_CALL_SPAN_ATTRIBUTES)[number];
const ALLOWED = new Set<string>(TOOL_CALL_SPAN_ATTRIBUTES);

/** The tool-call span of the running call, for logToolCall to annotate. */
const TOOL_CALL_SPAN = createContextKey('anythingmcp.tool-call-span');

/** Only listed keys with a string, number or boolean value; never anything else. */
export function safeAttributes(attributes: Partial<Record<ToolCallSpanAttribute, unknown>>): Attributes {
  const out: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!ALLOWED.has(key)) continue;
    if (typeof value === 'string' ? value !== '' : typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value as string | number | boolean;
    }
  }
  return out;
}

/**
 * A low-cardinality name for what went wrong, never the message: the class of
 * a thrown error (or its `code`, as EnvAllowlistError has), or `tool_error`
 * for a result the tool returned with isError.
 */
export function errorType(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) return code;
    const name = (error as { constructor?: { name?: unknown } }).constructor?.name;
    if (typeof name === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(name)) return name;
  }
  return '_OTHER';
}

function markFailed(span: Span, type: string): void {
  span.setAttributes(safeAttributes({ 'error.type': type }));
  // No description: it would be the error message.
  span.setStatus({ code: SpanStatusCode.ERROR });
}

export interface ToolCallSpanStart {
  toolName: string;
  organizationId?: string;
  mcpServerId?: string;
}

/** True for a result that reports a failed call the MCP way, with `isError`. */
function isErrorResult(result: unknown): boolean {
  return typeof result === 'object' && result !== null && Boolean((result as { isError?: unknown }).isError);
}

/**
 * Runs `run` inside a `tools/call {tool}` span. A thrown error and a result
 * with `isError` both mark the span failed (with `error.type` only); the
 * error is rethrown unchanged. Any result type is accepted, so a caller does
 * not have to declare `isError` on results that never set it.
 */
export function withToolCallSpan<T>(
  start: ToolCallSpanStart,
  run: () => Promise<T>,
): Promise<T> {
  const tracer = trace.getTracer('anythingmcp', APP_VERSION);
  return tracer.startActiveSpan(
    `tools/call ${start.toolName}`,
    {
      kind: SpanKind.SERVER,
      attributes: safeAttributes({
        'mcp.method.name': 'tools/call',
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': start.toolName,
        'anythingmcp.organization.id': start.organizationId,
        'anythingmcp.mcp_server.id': start.mcpServerId,
      }),
    },
    async (span) => {
      try {
        const result = await context.with(context.active().setValue(TOOL_CALL_SPAN, span), run);
        if (isErrorResult(result)) markFailed(span, 'tool_error');
        return result;
      } catch (error) {
        markFailed(span, errorType(error));
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

/** What logToolCall knows once the tool ran: the connector and the outcome. */
export interface ToolCallOutcome {
  connectorId?: string;
  connectorType?: string;
  status: 'SUCCESS' | 'ERROR';
  upstreamStatus?: number;
}

/** Adds the outcome to the running call's span; a no-op outside one. */
export function annotateToolCallSpan(outcome: ToolCallOutcome): void {
  const span = context.active().getValue(TOOL_CALL_SPAN) as Span | undefined;
  if (!span) return;
  span.setAttributes(
    safeAttributes({
      'anythingmcp.connector.id': outcome.connectorId,
      'anythingmcp.connector.type': outcome.connectorType,
      'anythingmcp.tool.status': outcome.status === 'SUCCESS' ? 'success' : 'error',
      'anythingmcp.upstream.status_code': outcome.upstreamStatus,
    }),
  );
}
