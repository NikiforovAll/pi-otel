import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test } from "node:test";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { clampAttr } from "../dist/attrs.js";
import { RedactingSpanExporter } from "../dist/otel/redact-exporter.js";
import { redactSecrets, setRedactionEnabled } from "../dist/redact.js";
import { SpanTracker } from "../dist/spans.js";

// All tokens below are FAKE: deterministic filler, never a real credential.
const B64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const filler = (n, alphabet = B64URL) =>
  Array.from(
    { length: n },
    (_, i) => alphabet[(i * 7 + 3) % alphabet.length],
  ).join("");
const ALNUM = B64URL.slice(0, 62);

const FAKE = {
  ops: `ops_${filler(800)}`,
  anthropic: `sk-ant-api03-${filler(90)}`,
  openai: `sk-${filler(48, ALNUM)}`,
  openaiProj: `sk-proj-${filler(120)}`,
  ghp: `ghp_${filler(36, ALNUM)}`,
  gho: `gho_${filler(36, ALNUM)}`,
  ghs: `ghs_${filler(36, ALNUM)}`,
  ghu: `ghu_${filler(36, ALNUM)}`,
  ghr: `ghr_${filler(36, ALNUM)}`,
  githubPat: `github_pat_11AAAAAAA0${filler(70, ALNUM)}`,
  // Prefixes are split so GitHub push protection does not flag the fakes.
  slackB: `${"xox"}b-1234567890-0987654321-FAKEfakeFAKEfake`,
  slackP: `${"xox"}p-1234567890-0987654321-FAKEfakeFAKEfake`,
  slackA: `${"xox"}a-2-FAKEfakeFAKEfake12`,
  slackR: `${"xox"}r-FAKEfakeFAKEfake12`,
  aws: `${"AK"}IAFAKEFAKEFAKE1234`,
  logfire: `pylf_v1_eu_${filler(43, ALNUM)}`,
};
const ENV_VALUE = "s3cr3t-FAKE-value-123";

const hash8 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 8);

afterEach(() => setRedactionEnabled(true));

/** Assert no fragment of the secret longer than 4 chars survives. */
function assertMasked(out, secret, label) {
  assert.ok(
    !out.includes(secret),
    `${label}: secret survived: ${out.slice(0, 200)}`,
  );
  const tail = secret.slice(-12);
  assert.ok(!out.includes(tail), `${label}: secret tail survived`);
  assert.match(out, /\[REDACTED:[a-z]+:[0-9a-f]{8}\]/, `${label}: no marker`);
}

for (const [kind, secret] of Object.entries(FAKE)) {
  test(`masks ${kind} token in prose, JSON and JSON-escaped text`, () => {
    for (const [form, text] of [
      ["prose", `here is the key ${secret} use it`],
      ["start of string", secret],
      ["json", JSON.stringify({ output: `line1\n${secret}\nline3` })],
      [
        "json-escaped",
        JSON.stringify(JSON.stringify({ cmd: `echo "${secret}"` })),
      ],
    ]) {
      assertMasked(redactSecrets(text), secret, `${kind}/${form}`);
    }
  });
}

test("1Password fake (ops_ + 800 base64url) → kind-tagged sha256 marker", () => {
  assert.equal(FAKE.ops.length, 804);
  const out = redactSecrets(`login with ${FAKE.ops} end`);
  assert.equal(out, `login with [REDACTED:ops:${hash8(FAKE.ops)}] end`);
});

test("anthropic keys are tagged anthropic, not openai", () => {
  assert.match(
    redactSecrets(FAKE.anthropic),
    /^\[REDACTED:anthropic:[0-9a-f]{8}\]$/,
  );
});

for (const [form, text, expected] of [
  [
    "export unquoted",
    `export OP_SERVICE_ACCOUNT_TOKEN=${ENV_VALUE}`,
    `export OP_SERVICE_ACCOUNT_TOKEN=[REDACTED:env:${hash8(ENV_VALUE)}]`,
  ],
  [
    "double-quoted",
    `DB_PASSWORD="${ENV_VALUE}"`,
    `DB_PASSWORD="[REDACTED:env:${hash8(ENV_VALUE)}]"`,
  ],
  [
    "single-quoted",
    `MY_SECRET='${ENV_VALUE}'`,
    `MY_SECRET='[REDACTED:env:${hash8(ENV_VALUE)}]'`,
  ],
  [
    "passwd",
    `PASSWD=${ENV_VALUE} next`,
    `PASSWD=[REDACTED:env:${hash8(ENV_VALUE)}] next`,
  ],
  [
    "credential",
    `GOOGLE_CREDENTIALS=${ENV_VALUE}`,
    `GOOGLE_CREDENTIALS=[REDACTED:env:${hash8(ENV_VALUE)}]`,
  ],
  [
    "api key lower-case",
    `api_key=${ENV_VALUE}&x=1`,
    `api_key=[REDACTED:env:${hash8(ENV_VALUE)}]&x=1`,
  ],
  [
    "json",
    `{"FOO_TOKEN": "${ENV_VALUE}", "n": 1}`,
    `{"FOO_TOKEN": "[REDACTED:env:${hash8(ENV_VALUE)}]", "n": 1}`,
  ],
  [
    "json compact camelCase",
    `{"apiKey":"${ENV_VALUE}"}`,
    `{"apiKey":"[REDACTED:env:${hash8(ENV_VALUE)}]"}`,
  ],
]) {
  test(`masks env-style assignment: ${form}`, () => {
    assert.equal(redactSecrets(text), expected);
  });
}

test("masks env assignments inside JSON-escaped content (tool args, nested JSON)", () => {
  // What JSON.stringify(toolArgs) produces for a bash command and for a
  // tool output that itself contains JSON.
  const args = JSON.stringify({
    command: `export FOO_TOKEN="${ENV_VALUE}" && FOO_KEY=${ENV_VALUE} run`,
  });
  const nested = JSON.stringify({
    output: JSON.stringify({ CLIENT_SECRET: ENV_VALUE }),
  });
  const multiline = JSON.stringify({
    output: `a\nPRIVATE_KEY=${ENV_VALUE}\nb`,
  });
  for (const [label, text] of [
    ["args", args],
    ["nested", nested],
    ["multiline", multiline],
  ]) {
    const out = redactSecrets(text);
    assert.ok(!out.includes(ENV_VALUE), `${label}: ${out}`);
    assert.ok(
      out.includes(`[REDACTED:env:${hash8(ENV_VALUE)}]`),
      `${label}: ${out}`,
    );
    // Still valid JSON after masking.
    assert.doesNotThrow(() => JSON.parse(out), label);
  }
});

// Why: OTLP headers and curl commands carry the credential after a scheme word,
// so masking only up to the first space would leave the credential itself.
for (const [form, text] of [
  ["curl header", `curl -H "Authorization: Bearer ${ENV_VALUE}" https://x`],
  ["json header", JSON.stringify({ Authorization: `Bearer ${ENV_VALUE}` })],
  [
    "json-escaped header",
    JSON.stringify(JSON.stringify({ authorization: `Basic ${ENV_VALUE}` })),
  ],
  ["OTLP headers with scheme", `H='Authorization=Bearer ${ENV_VALUE}'`],
  ["OTLP headers without scheme", `H='Authorization=${ENV_VALUE}'`],
]) {
  test(`masks Authorization credentials: ${form}`, () => {
    const out = redactSecrets(text);
    assertMasked(out, ENV_VALUE, form);
    assert.equal(redactSecrets(out), out, "idempotent");
  });
}

test("negative: Authorization without a credential is left alone", () => {
  for (const t of [
    "Authorization: Bearer $TOKEN",
    "authorization_url=https://example.com/oauth",
    "Bearer tokens are described in the authorization docs",
  ])
    assert.equal(redactSecrets(t), t);
});

test("negative: ordinary text is left alone", () => {
  const benign = [
    "risk-assessment-for-the-whole-project-plan",
    "sk-learn-and-other-libraries-are-great-here",
    "ops_dashboard was updated",
    "the ghp_ prefix marks a GitHub PAT",
    "AKIA is the prefix for AWS access key ids",
    "max_tokens=4096 USE_KEY=true",
    '{"max_tokens": 4096, "inputTokens": 12, "keywords": ["a"]}',
    'export GH_TOKEN=$(gh auth token) && TOKEN="$OTHER"',
    "const monkey = 1; keyboard layout",
    "commit 3f9a1c0e4b5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f",
  ];
  for (const s of benign) assert.equal(redactSecrets(s), s);
});

test("idempotent: redacting twice equals redacting once", () => {
  const text = `export FOO_TOKEN=${ENV_VALUE} ${FAKE.ops} {"API_KEY": "${ENV_VALUE}"}`;
  const once = redactSecrets(text);
  assert.equal(redactSecrets(once), once);
});

test("clampAttr redacts before truncating (secret straddling the 60 KB cut)", () => {
  const big = `${"a ".repeat(30 * 1024 - 100)}${FAKE.ops} tail`;
  const out = clampAttr({ out: big });
  assert.ok(
    !out.includes(FAKE.ops.slice(0, 40)),
    "secret head survived truncation",
  );
});

test("clampAttr masks JSON-stringified tool args", () => {
  const out = clampAttr({
    command: `OP_TOKEN=${FAKE.ops} op whoami`,
    key: FAKE.ghp,
  });
  assertMasked(out, FAKE.ops, "args.ops");
  assertMasked(out, FAKE.ghp, "args.ghp");
});

test("redaction can be disabled (redact: false / PI_OTEL_REDACT=0)", () => {
  setRedactionEnabled(false);
  assert.equal(redactSecrets(FAKE.ops), FAKE.ops);
});

// ---------------------------------------------------------------------------
// End-to-end: SpanTracker → real SDK tracer → RedactingSpanExporter →
// InMemorySpanExporter, the same exporter chain initSdk() installs.

function e2e(captureContent = "full") {
  const memory = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [
      new SimpleSpanProcessor(new RedactingSpanExporter(memory)),
    ],
  });
  const tracker = new SpanTracker({
    tracer: provider.getTracer("test"),
    captureContent,
    spanNaming: "legacy",
    cwd: "/tmp/wd",
    sessionId: () => "sess-1",
  });
  return { memory, tracker };
}

test("e2e: exported pi.tool.output / pi.tool.input with a fake token are masked", () => {
  const { memory, tracker } = e2e();
  tracker.startInteraction(`please use ${FAKE.openai}`);
  tracker.startTurn(0);
  tracker.startLlmRequest("claude-sonnet-4", "anthropic");
  tracker.startTool("call-1", "bash", {
    command: `export OP_SERVICE_ACCOUNT_TOKEN="${FAKE.ops}"; op whoami`,
  });
  tracker.endTool("call-1", {
    isError: false,
    result: {
      content: [{ type: "text", text: `token: ${FAKE.ops}\nGH=${FAKE.ghp}` }],
    },
  });
  tracker.endLlmRequest();
  tracker.endTurn();
  tracker.endInteraction();

  const spans = memory.getFinishedSpans();
  const tool = spans.find((s) => s.name === "pi.tool.bash");
  assert.ok(tool, "tool span exported");
  const output = tool.attributes["pi.tool.output"];
  const input = tool.attributes["pi.tool.input"];
  assert.equal(typeof output, "string");
  assertMasked(output, FAKE.ops, "pi.tool.output");
  assertMasked(output, FAKE.ghp, "pi.tool.output/ghp");
  assertMasked(input, FAKE.ops, "pi.tool.input");
  assert.ok(output.includes(`[REDACTED:ops:${hash8(FAKE.ops)}]`), output);

  // Nothing anywhere in the export carries any fake secret.
  const dump = JSON.stringify(
    spans.map((s) => ({
      n: s.name,
      a: s.attributes,
      e: s.events,
      st: s.status,
    })),
  );
  for (const secret of [FAKE.ops, FAKE.ghp, FAKE.openai]) {
    assert.ok(!dump.includes(secret.slice(-16)), "secret leaked into export");
  }
});

test("e2e: exporter wrapper masks attributes that bypass clampAttr", () => {
  const { memory, tracker } = e2e();
  setRedactionEnabled(true);
  tracker.startInteraction("hi");
  tracker.startTurn(0);
  tracker.startLlmRequest("m", "p");
  // setLlmAttrs passes plain strings straight to setAttribute.
  tracker.setLlmAttrs({ "custom.raw": `x ${FAKE.anthropic} y` });
  tracker.endLlmRequest(new Error(`boom AWS ${FAKE.aws}`));
  tracker.endTurn();
  tracker.endInteraction();
  const llm = memory
    .getFinishedSpans()
    .find((s) => s.name === "pi.llm_request");
  assertMasked(llm.attributes["custom.raw"], FAKE.anthropic, "custom.raw");
  if (llm.status.message !== undefined) {
    assert.ok(!llm.status.message.includes(FAKE.aws), llm.status.message);
  }
  // Derived span keeps working SDK accessors.
  assert.equal(llm.spanContext().traceId.length, 32);
});

test("e2e control: with redaction disabled the fake token reaches the exporter", () => {
  setRedactionEnabled(false);
  const { memory, tracker } = e2e();
  tracker.startInteraction("hi");
  tracker.startTurn(0);
  tracker.startLlmRequest("m", "p");
  tracker.startTool("c", "bash", { command: "x" });
  tracker.endTool("c", { isError: false, result: FAKE.ops });
  tracker.endLlmRequest();
  tracker.endTurn();
  tracker.endInteraction();
  const tool = memory.getFinishedSpans().find((s) => s.name === "pi.tool.bash");
  assert.equal(tool.attributes["pi.tool.output"], FAKE.ops);
});

test("e2e: derived spans serialize through the real OTLP JSON transformer, masked", async () => {
  const { JsonTraceSerializer } = await import(
    "@opentelemetry/otlp-transformer"
  );
  const { redactSpan } = await import("../dist/otel/redact-exporter.js");
  const memory = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(memory)],
  });
  const span = provider.getTracer("t").startSpan("pi.tool.bash");
  span.setAttribute("pi.tool.output", `GH_TOKEN=${FAKE.ghp}`);
  span.addEvent("gen_ai.tool.message", { content: FAKE.ops });
  span.end();
  const body = new TextDecoder().decode(
    JsonTraceSerializer.serializeRequest(
      memory.getFinishedSpans().map(redactSpan),
    ),
  );
  assert.ok(body.includes("pi.tool.output"), "attribute exported");
  assert.ok(body.includes("[REDACTED:"), "marker exported");
  assert.ok(
    !body.includes(FAKE.ghp) && !body.includes(FAKE.ops.slice(-16)),
    body,
  );
});
