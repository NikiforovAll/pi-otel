import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { context as otelContext, propagation } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import {
  AlwaysOnSampler,
  BasicTracerProvider,
  InMemorySpanExporter,
  ParentBasedSampler,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { resolveConfig } from "../dist/config.js";
import piOtel from "../dist/index.js";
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
  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      return result.finally(restore);
    }
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

function withTempProject(fn) {
  const root = mkdtempSync(join(tmpdir(), "pi-otel-config-"));
  const cwd = join(root, "project");
  mkdirSync(cwd, { recursive: true });
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  try {
    const result = withEnv({ HOME: root }, () => fn({ root, cwd }));
    if (result && typeof result.then === "function") {
      return Promise.resolve(result).finally(cleanup);
    }
    cleanup();
    return result;
  } catch (err) {
    cleanup();
    throw err;
  }
}

function makeTracker({ inheritTraceContext, sampler } = {}) {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider(
    sampler ? { sampler: sampler } : undefined,
  );
  provider.addSpanProcessor(new SimpleSpanProcessor(exporter));
  const tracker = new SpanTracker({
    tracer: provider.getTracer("test"),
    captureContent: "metadata_only",
    spanNaming: "legacy",
    cwd: process.cwd(),
    sessionId: () => "sess",
    inheritTraceContext,
  });
  return { exporter, tracker };
}

function runInteraction(inheritTraceContext, opts = {}) {
  const { exporter, tracker } = makeTracker({
    inheritTraceContext,
    ...opts,
  });
  tracker.startInteraction("hi");
  const activeTraceId = tracker.activeTraceId();
  tracker.endInteraction();
  const finished = exporter.getFinishedSpans();
  return { span: finished[0], finished, activeTraceId };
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
    "",
    "garbage",
    "00-00000000000000000000000000000000-0000000000000000-01",
    "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
    `00-${TRACE_ID}-0000000000000000-01`,
    `00-${TRACE_ID}-${PARENT_SPAN_ID}-zz`,
    `ff-${TRACE_ID}-${PARENT_SPAN_ID}-01`,
    `00-${TRACE_ID}-${PARENT_SPAN_ID}`,
    `00-${TRACE_ID}-${PARENT_SPAN_ID}-01-extra`,
    `00-${TRACE_ID.toUpperCase()}-${PARENT_SPAN_ID}-01`,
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

test("unsampled TRACEPARENT (flags 00) drops the interaction span", () => {
  withEnv(
    {
      TRACEPARENT: `00-${TRACE_ID}-${PARENT_SPAN_ID}-00`,
      TRACESTATE: undefined,
    },
    () => {
      const { span, finished } = runInteraction(true, {
        sampler: new ParentBasedSampler({ root: new AlwaysOnSampler() }),
      });
      assert.equal(span, undefined);
      assert.equal(finished.length, 0);
    },
  );
});

test("malformed TRACESTATE does not break a valid TRACEPARENT parent", () => {
  withEnv({ TRACEPARENT, TRACESTATE: "bad state,=x" }, () => {
    const { span } = runInteraction(true);
    assert.equal(span.spanContext().traceId, TRACE_ID);
    assert.equal(span.parentSpanId, PARENT_SPAN_ID);
    assert.equal(span.spanContext().traceState?.get("rojo"), undefined);
  });
});

test("TRACESTATE without a valid TRACEPARENT does not create a parent", () => {
  for (const traceparent of [undefined, "garbage"]) {
    withEnv(
      { TRACEPARENT: traceparent, TRACESTATE: "rojo=00f067aa0ba902b7" },
      () => {
        const { span } = runInteraction(true);
        assert.equal(
          span.parentSpanId,
          undefined,
          `TRACEPARENT=${traceparent}`,
        );
        assert.equal(span.spanContext().traceState?.get("rojo"), undefined);
      },
    );
  }
});

test("turn, llm, and tool spans stay in the inherited trace under pi.interaction", () => {
  withEnv({ TRACEPARENT, TRACESTATE: undefined }, () => {
    const { exporter, tracker } = makeTracker({ inheritTraceContext: true });
    tracker.startInteraction("hi");
    tracker.startTurn(0);
    tracker.startLlmRequest("m", "openai");
    tracker.startTool("call-1", "bash", { cmd: "true" });
    tracker.endTool("call-1", { isError: false });
    tracker.endLlmRequest();
    tracker.endTurn();
    tracker.endInteraction();

    const byName = Object.fromEntries(
      exporter.getFinishedSpans().map((s) => [s.name, s]),
    );
    const interaction = byName["pi.interaction"];
    const turn = byName["pi.turn"];
    const llm = byName["pi.llm_request"];
    const tool = byName["pi.tool.bash"];
    for (const s of [interaction, turn, llm, tool]) {
      assert.ok(s, "span missing");
      assert.equal(s.spanContext().traceId, TRACE_ID);
    }
    assert.equal(interaction.parentSpanId, PARENT_SPAN_ID);
    assert.equal(turn.parentSpanId, interaction.spanContext().spanId);
    assert.equal(llm.parentSpanId, turn.spanContext().spanId);
    assert.equal(tool.parentSpanId, turn.spanContext().spanId);
  });
});

test("inheritTraceContext defaults to false", () => {
  withTempProject(({ cwd }) => {
    withEnv({ PI_OTEL_INHERIT_TRACE_CONTEXT: undefined }, () => {
      assert.equal(resolveConfig(cwd).inheritTraceContext, false);
    });
  });
});

test("PI_OTEL_INHERIT_TRACE_CONTEXT=1 enables inheritTraceContext", () => {
  withTempProject(({ cwd }) => {
    withEnv({ PI_OTEL_INHERIT_TRACE_CONTEXT: "1" }, () => {
      assert.equal(resolveConfig(cwd).inheritTraceContext, true);
    });
  });
});

test(".pi/settings.json otel.inheritTraceContext enables inheritTraceContext", () => {
  withTempProject(({ cwd }) => {
    mkdirSync(join(cwd, ".pi"));
    writeFileSync(
      join(cwd, ".pi", "settings.json"),
      JSON.stringify({ otel: { inheritTraceContext: true } }),
    );
    assert.equal(resolveConfig(cwd).inheritTraceContext, true);
  });
});

function fakePi() {
  const handlers = new Map();
  const listeners = new Map();
  const emitted = [];
  const pi = {
    on(event, handler) {
      handlers.set(event, handler);
    },
    registerCommand() {},
    registerTool() {},
    getActiveTools: () => [],
    events: {
      on(name, handler) {
        listeners.set(name, handler);
      },
      emit(name, data) {
        emitted.push({ name, data });
        return listeners.get(name)?.(data);
      },
    },
  };
  return { pi, handlers, emitted };
}

test("index.ts wires cfg.inheritTraceContext into the tracker", async () => {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    await withTempProject(async ({ cwd }) => {
      mkdirSync(join(cwd, ".pi"));
      writeFileSync(
        join(cwd, ".pi", "settings.json"),
        JSON.stringify({
          otel: {
            enabled: true,
            endpoint: `http://127.0.0.1:${port}`,
            protocol: "http/json",
            captureContent: "metadata_only",
            inheritTraceContext: true,
          },
        }),
      );
      await withEnv(
        {
          TRACEPARENT,
          TRACESTATE: undefined,
          PI_OTEL_DISABLED: undefined,
          PI_OTEL_PROPAGATE_TO_SHELL: undefined,
          PI_OTEL_METRICS: undefined,
          PI_OTEL_LOGS: undefined,
          PI_OTEL_INHERIT_TRACE_CONTEXT: undefined,
          OTEL_EXPORTER_OTLP_ENDPOINT: undefined,
          OTEL_EXPORTER_OTLP_PROTOCOL: undefined,
          OTEL_SERVICE_NAME: undefined,
        },
        async () => {
          const { pi, handlers, emitted } = fakePi();
          piOtel(pi);
          const ctx = {
            cwd,
            ui: { notify() {} },
            sessionManager: { getSessionFile: () => undefined },
            model: { provider: "openai" },
          };
          await handlers.get("session_start")({}, ctx);
          await handlers.get("before_agent_start")({ prompt: "hi" }, ctx);
          const traceActive = emitted.filter(
            (e) => e.name === "pi-otel:trace-active",
          );
          assert.ok(traceActive.length > 0, "trace-active not emitted");
          assert.equal(traceActive.at(-1).data.traceId, TRACE_ID);
          await handlers.get("session_shutdown")({}, ctx);
        },
      );
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
