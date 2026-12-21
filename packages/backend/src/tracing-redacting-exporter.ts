import type { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { diag } from '@opentelemetry/api';
import { redactTraceAttributes, redactTraceText } from './tracing-redaction';

type Exporter = Pick<OTLPTraceExporter, 'export' | 'forceFlush' | 'shutdown'>;
type ExportArguments = Parameters<Exporter['export']>;
type Span = ExportArguments[0][number];

function redactSpan(span: Span): Span {
  // ReadableSpan implementations use prototype getters. Copy the interface
  // explicitly rather than spreading the object or mutating a finished span.
  return {
    // Names are `GET` or `GET /route` today; an instrumentation that puts the
    // request target in the name must not carry its query out either.
    name: redactTraceText(span.name) ?? '',
    kind: span.kind,
    spanContext: () => span.spanContext(),
    parentSpanContext: span.parentSpanContext,
    startTime: span.startTime,
    endTime: span.endTime,
    // The status message of a failed span is the error's message.
    status: span.status.message === undefined
      ? span.status
      : { ...span.status, message: redactTraceText(span.status.message) },
    attributes: redactTraceAttributes(span.attributes),
    links: span.links.map(link => ({
      ...link,
      ...(link.attributes ? { attributes: redactTraceAttributes(link.attributes) } : {}),
    })),
    events: span.events.map(event => ({
      ...event,
      ...(event.attributes ? { attributes: redactTraceAttributes(event.attributes) } : {}),
    })),
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

/** Remove URL credentials immediately before handing spans to OTLP. */
export class UrlRedactingTraceExporter implements Exporter {
  constructor(private readonly exporter: Exporter) {}

  export(spans: ExportArguments[0], callback: ExportArguments[1]): void {
    const safe: Span[] = [];
    for (const span of spans) {
      try {
        safe.push(redactSpan(span));
      } catch {
        // A span that cannot be sanitized is not exported, and neither is
        // the reason: the error could quote the value that broke it.
        diag.warn('A span was not exported: its URL attributes could not be redacted.');
      }
    }
    this.exporter.export(safe, callback);
  }

  forceFlush(): Promise<void> {
    return this.exporter.forceFlush();
  }

  shutdown(): Promise<void> {
    return this.exporter.shutdown();
  }
}
