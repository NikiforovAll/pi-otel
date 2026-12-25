/**
 * Export-side redaction choke point. Wraps the OTLP trace/log exporters so
 * every string attribute, event attribute, span name, status message and log
 * body is passed through `redactSecrets` right before it leaves the process —
 * whatever code path produced it (clampAttr, setLlmAttrs, error messages,
 * lifecycle logs, the diag bridge).
 *
 * The SDK's span/log objects are not mutated: each is replaced by a derived
 * object (prototype = original) with redacted own properties, so methods such
 * as `spanContext()` and getters keep working for the OTLP transformer.
 */

import type { ExportResult } from "@opentelemetry/core";
import type {
  LogRecordExporter,
  ReadableLogRecord,
} from "@opentelemetry/sdk-logs";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";
import {
  isRedactionEnabled,
  redactAttributes,
  redactSecrets,
  redactValue,
} from "../redact.js";

function derive<T extends object>(src: T, props: Record<string, unknown>): T {
  const out = Object.create(src) as T;
  for (const [k, v] of Object.entries(props)) {
    // defineProperty, not assignment: an inherited setter (sdk-logs LogRecord)
    // must not run on the derived object.
    Object.defineProperty(out, k, {
      value: v,
      enumerable: true,
      writable: false,
      configurable: true,
    });
  }
  return out;
}

export function redactSpan(span: ReadableSpan): ReadableSpan {
  if (!isRedactionEnabled()) return span;
  return derive(span, {
    name: redactSecrets(span.name),
    attributes: redactAttributes(span.attributes) ?? {},
    events: span.events.map((e) => ({
      ...e,
      name: redactSecrets(e.name),
      attributes: redactAttributes(e.attributes),
    })),
    status:
      span.status?.message !== undefined
        ? { ...span.status, message: redactSecrets(span.status.message) }
        : span.status,
  });
}

export function redactLogRecord(rec: ReadableLogRecord): ReadableLogRecord {
  if (!isRedactionEnabled()) return rec;
  return derive(rec, {
    body: redactValue(rec.body),
    attributes: redactAttributes(rec.attributes) ?? {},
  });
}

export class RedactingSpanExporter implements SpanExporter {
  constructor(private readonly inner: SpanExporter) {}
  export(
    spans: ReadableSpan[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    this.inner.export(spans.map(redactSpan), resultCallback);
  }
  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }
  forceFlush(): Promise<void> {
    return this.inner.forceFlush?.() ?? Promise.resolve();
  }
}

export class RedactingLogRecordExporter implements LogRecordExporter {
  constructor(private readonly inner: LogRecordExporter) {}
  export(
    logs: ReadableLogRecord[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    this.inner.export(logs.map(redactLogRecord), resultCallback);
  }
  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }
}
