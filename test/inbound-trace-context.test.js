import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { context as otelContext, propagation } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { resolveConfig } from "../dist/config.js";
import { SpanTracker } from "../dist/spans.js";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_SPAN_ID = "00f067aa0ba902b7";
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_SPAN_ID}-01`;

const cm = new AsyncLocalStorageContextManager().enable();
otelContext.setGlobalContextManager(cm);
propagation.setGlobalPropagator(new W3CTraceContextPropagator());

function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) prev[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function runInteraction(inheritTraceContext) {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider();
  provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
  const tracker = new SpanTracker({
    tracer: provider.getTracer("test"),
    captureContent: "metadata_only",
    spanNaming: "legacy",
    cwd: process.cwd(),
    sessionId: () => "sess",
    inheritTraceContext,
  });
  tracker.startInteraction("hi");
  const activeTraceId = tracker.activeTraceId();
  tracker.endInteraction();
  const [span] = exporter.getFinishedSpans();
  return { span, activeTraceId };
}

test("valid TRACEPARENT parents pi.interaction under the env span when enabled", () => {
  withEnv({ TRACEPARENT, TRACESTATE: "rojo=00f067aa0ba902b7" }, () => {
    const { span, activeTraceId } = runInteraction(true);
    assert.equal(span.name, "pi.interaction");
    assert.equal(span.spanContext().traceId, TRACE_ID);
    assert.equal(span.parentSpanId, PARENT_SPAN_ID);
    assert.equal(activeTraceId, TRACE_ID);
    assert.equal(
      span.spanContext().traceState?.get("rojo"),
      "00f067aa0ba902b7",
    );
  });
});

test("TRACEPARENT is ignored when inheritTraceContext is off", () => {
  withEnv({ TRACEPARENT, TRACESTATE: undefined }, () => {
    for (const inherit of [false, undefined]) {
      const { span } = runInteraction(inherit);
      assert.notEqual(span.spanContext().traceId, TRACE_ID);
      assert.equal(span.parentSpanId, undefined);
    }
  });
});

test("no TRACEPARENT keeps the existing root behavior", () => {
  withEnv({ TRACEPARENT: undefined, TRACESTATE: undefined }, () => {
    const { span } = runInteraction(true);
    assert.equal(span.parentSpanId, undefined);
    assert.match(span.spanContext().traceId, /^[0-9a-f]{32}$/);
    assert.notEqual(span.spanContext().traceId, "0".repeat(32));
  });
});

test("invalid TRACEPARENT values fall back to a new root trace", () => {
  const invalid = [
    "garbage",
    "00-00000000000000000000000000000000-0000000000000000-01",
    "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
    `00-${TRACE_ID}-0000000000000000-01`,
    `00-${TRACE_ID}-${PARENT_SPAN_ID}-zz`,
  ];
  for (const value of invalid) {
    withEnv({ TRACEPARENT: value, TRACESTATE: undefined }, () => {
      const { span } = runInteraction(true);
      assert.equal(span.parentSpanId, undefined, `TRACEPARENT=${value}`);
      assert.notEqual(
        span.spanContext().traceId,
        TRACE_ID,
        `TRACEPARENT=${value}`,
      );
    });
  }
});

test("TRACESTATE without a valid TRACEPARENT does not create a parent", () => {
  withEnv(
    { TRACEPARENT: undefined, TRACESTATE: "rojo=00f067aa0ba902b7" },
    () => {
      const { span } = runInteraction(true);
      assert.equal(span.parentSpanId, undefined);
      assert.equal(span.spanContext().traceState?.get("rojo"), undefined);
    },
  );
});

test("PI_OTEL_INHERIT_TRACE_CONTEXT=1 enables inheritTraceContext", () => {
  withEnv({ PI_OTEL_INHERIT_TRACE_CONTEXT: "1" }, () => {
    assert.equal(resolveConfig(process.cwd()).inheritTraceContext, true);
  });
});

test(".pi/settings.json otel.inheritTraceContext enables inheritTraceContext", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-otel-config-"));
  try {
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(
      join(cwd, ".pi", "settings.json"),
      JSON.stringify({ otel: { inheritTraceContext: true } }),
    );
    assert.equal(resolveConfig(cwd).inheritTraceContext, true);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
