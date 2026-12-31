import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clampAttr } from "../dist/attrs.js";
import { redactArgs, redactSecrets } from "../dist/redact.js";

// Every key here is made when the test runs and is thrown away with it.
const PASS = "throwaway-passphrase";
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const ed = generateKeyPairSync("ed25519");
const pem = (key, type, extra = {}) =>
  key.privateKey.export({ type, format: "pem", ...extra }).trim();
const wrap = (s, n = 64) => s.match(new RegExp(`.{1,${n}}`, "g")).join("\n");
const armour = (label, body) =>
  `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`;
const randomB64 = (bytes) => randomBytes(bytes).toString("base64");
const encrypted = { cipher: "aes-256-cbc", passphrase: PASS };

const KEYS = {
  "rsa pkcs8": pem(rsa, "pkcs8"),
  "rsa pkcs1": pem(rsa, "pkcs1"),
  ec: pem(ec, "sec1"),
  ed25519: pem(ed, "pkcs8"),
  "encrypted pkcs8": pem(rsa, "pkcs8", encrypted),
  "legacy encrypted": pem(rsa, "pkcs1", encrypted),
  openssh: armour("OPENSSH PRIVATE KEY", wrap(randomB64(1200), 70)),
  pgp: armour(
    "PGP PRIVATE KEY BLOCK",
    `Version: GnuPG v2\n\n${wrap(randomB64(1200))}\n=AbCd`,
  ),
};

const bodyLines = (key) =>
  key.split("\n").filter((l) => /^[A-Za-z0-9+/=]{16,}$/.test(l));
const indent = (s, p = "    ") =>
  s
    .split("\n")
    .map((l) => p + l)
    .join("\n");
const head = (s) => s.slice(0, Math.floor(s.length * 0.6));
const tail = (s) => s.slice(Math.floor(s.length * 0.4));
const b64 = (s) => Buffer.from(`${s}\n`).toString("base64");

// Ways a tool prints a key.
const TEXT_SHAPES = {
  raw: (k) => k,
  "in prose": (k) => `the key is:\n${k}\nkeep it safe`,
  "JSON once": (k) => JSON.stringify({ output: k }),
  "JSON twice": (k) => JSON.stringify(JSON.stringify({ output: k })),
  "YAML block": (k) => `tls.key: |\n${indent(k)}\nnext: 1`,
  "YAML quoted": (k) => `tls.key: "${k.replaceAll("\n", "\\n")}"`,
  "YAML folded": (k) => `tls.key: >-\n${indent(k.replaceAll("\n", "\n\n"))}`,
  CRLF: (k) => k.replaceAll("\n", "\r\n"),
  "cut without END": head,
  "cut without END, JSON": (k) => JSON.stringify({ out: head(k) }),
  "cut without END, truncation note": (k) => `${head(k)}\n[truncated]`,
  "cut without BEGIN": tail,
  "cut without BEGIN, JSON": (k) => JSON.stringify({ out: tail(k) }),
  "cat -n": (k) =>
    k
      .split("\n")
      .map((l, i) => `     ${i + 1}\t${l}`)
      .join("\n"),
  "grep -n": (k) =>
    k
      .split("\n")
      .map((l, i) => `key.pem:${i + 1}:${l}`)
      .join("\n"),
  diff: (k) => indent(k, "+"),
  "shell assignment": (k) => `TLS_KEY="${k}"`,
  "shell assignment, cut": (k) => `TLS_KEY="${head(k)}`,
  "JSON field": (k) => JSON.stringify({ "tls.key": k }),
};

/** No 24-character stretch of any body line of `key` may be left. */
function assertNoBody(out, key, label) {
  for (const line of bodyLines(key))
    for (let i = 0; i + 24 <= line.length; i += 8)
      assert.ok(
        !out.includes(line.slice(i, i + 24)),
        `${label}: key body survived: ${out.slice(0, 300)}`,
      );
}

for (const [shape, render] of Object.entries(TEXT_SHAPES)) {
  test(`masks a PEM private key: ${shape}`, () => {
    for (const [kind, key] of Object.entries(KEYS)) {
      const out = redactSecrets(render(key));
      assertNoBody(out, key, `${kind}/${shape}`);
      assert.match(out, /\[REDACTED:pem:[0-9a-f]{8}\]/, `${kind}/${shape}`);
      assert.equal(redactSecrets(out), out, `${kind}/${shape}: idempotent`);
    }
  });
}

const B64_SHAPES = {
  plain: b64,
  "YAML value": (k) => `tls.key: ${b64(k)}\n`,
  "JSON field": (k) => JSON.stringify({ data: { "tls.key": b64(k) } }),
  "wrapped lines": (k) => wrap(b64(k), 76),
  indented: (k) => `data: |\n${indent(wrap(b64(k), 76))}`,
  "space wrapped": (k) => wrap(b64(k), 76).replaceAll("\n", " "),
  "cut at the end": (k) => head(b64(k)),
  "cut at the start": (k) => tail(b64(k)),
  "text before BEGIN": (k) => b64(`Bag Attributes\nfriendlyName: x\n${k}`),
  base64url: (k) => Buffer.from(k).toString("base64url"),
};

for (const [shape, render] of Object.entries(B64_SHAPES)) {
  test(`masks a base64 encoded private key: ${shape}`, () => {
    for (const kind of ["rsa pkcs8", "rsa pkcs1", "encrypted pkcs8"]) {
      const text = render(KEYS[kind]);
      const out = redactSecrets(text);
      assert.match(out, /\[REDACTED:/, `${kind}/${shape}`);
      // Every long base64 stretch of the input is gone.
      for (const chunk of text.match(/[A-Za-z0-9+/_-]{32,}/g))
        assert.ok(!out.includes(chunk.slice(0, 32)), `${kind}/${shape}`);
    }
  });
}

// The CRC line of an armoured PGP key follows a data line that can be short.
test("masks a PGP key with BEGIN cut off and a short last data line", () => {
  const body = wrap(randomB64(144));
  const out = redactSecrets(
    `${body}\nAbCd\n=AbCd\n-----END PGP PRIVATE KEY BLOCK-----`,
  );
  assertNoBody(out, body, "pgp tail");
});

// A narrow pane or `fold` leaves short pieces between the long ones.
test("masks a cut-off key whose lines were re-wrapped", () => {
  const key = KEYS["rsa pkcs8"];
  const folded = key
    .split("\n")
    .map((l) => wrap(l, 60))
    .join("\n");
  for (const [label, text] of [
    ["no END", head(folded)],
    ["no BEGIN", tail(folded)],
  ]) {
    const out = redactSecrets(text);
    for (const line of text.split("\n").filter((l) => /^\S{24,}$/.test(l)))
      assert.ok(!out.includes(line.slice(0, 24)), `${label}: ${out}`);
  }
});

test("masks a re-wrapped tail whose last line wrapped in two", () => {
  // Full 64-column lines only, so the last one also splits into 60 + 4.
  const lines = wrap(randomB64(960))
    .split("\n")
    .flatMap((l) => wrap(l, 60).split("\n"));
  const out = redactSecrets(`${lines.join("\n")}\n-----END PRIVATE KEY-----`);
  for (const line of lines.filter((l) => l.length === 60))
    assert.ok(!out.includes(line), out);
});

test("masks a whole key inside long log lines", () => {
  const key = KEYS["rsa pkcs8"];
  const logged = key
    .split("\n")
    .map((l) => `${"service ".repeat(120)}| ${l}`)
    .join("\n");
  assertNoBody(
    redactSecrets(logged).replaceAll("service ", ""),
    key,
    "log lines",
  );
});

test("certificates, requests and public keys stay readable", () => {
  const cert = armour("CERTIFICATE", wrap(randomB64(900)));
  const pub = rsa.publicKey.export({ type: "spki", format: "pem" }).trim();
  for (const text of [
    cert,
    `${cert}\n${cert}`,
    armour("CERTIFICATE REQUEST", wrap(randomB64(600))),
    pub,
    armour("PGP PUBLIC KEY BLOCK", wrap(randomB64(600))),
    `ssh-ed25519 ${randomB64(51)} user@example`,
    JSON.stringify({ "tls.crt": cert }),
    `tls.crt: |\n${indent(cert)}`,
    // No "=" padding: the older `env` rule can mistake it for `…KEY=`.
    `tls.crt: ${Buffer.from(cert.padEnd(Math.ceil(cert.length / 3) * 3, "\n")).toString("base64")}`,
    "a PEM file starts with -----BEGIN PRIVATE KEY----- and ends with -----END PRIVATE KEY-----.",
    'if (s.startsWith("-----BEGIN RSA PRIVATE KEY-----")) return;',
    `sha512-${randomB64(63)}`,
    `data:image/png;base64,${randomB64(3000)}`,
  ])
    assert.equal(redactSecrets(text), text);
});

test("a certificate and key bundle loses only the key", () => {
  const first = armour("CERTIFICATE", wrap(randomB64(900)));
  const last = armour("CERTIFICATE", wrap(randomB64(900)));
  const out = redactSecrets(`${first}\n${KEYS["rsa pkcs8"]}\n${last}\n`);
  assert.ok(out.includes(first) && out.includes(last), out);
  assertNoBody(out, KEYS["rsa pkcs8"], "bundle");
});

test("a key straddling the 60 KB cut is masked before truncation", () => {
  const out = clampAttr(`${"a ".repeat(30 * 1024 - 300)}${KEYS["rsa pkcs8"]}`);
  assertNoBody(out, KEYS["rsa pkcs8"], "clamp");
});

// Why: redaction runs synchronously inside Pi, so a slow pattern freezes the
// session. Sizes grow so that a quadratic rule fails fast instead of hanging.
const BEGIN = "-----BEGIN PRIVATE KEY-----";
const END = "-----END PRIVATE KEY-----";
for (const [name, unit] of Object.entries({
  backslashes: "\\",
  "identifier run": "a",
  "repeated key word": "KEY",
  "quoted key word": '"KEY',
  "BEGIN lines": `${BEGIN}\n`,
  "BEGIN with short words": `${BEGIN} ${"A".repeat(15)} `,
  "END after base64": `${"A".repeat(64)}\n${END}\n`,
  "END lines": `${END}\n`,
  base64: "Ab+/",
  "escaped newlines": "\\n",
  spaces: " ",
})) {
  test(`stays fast on 1 MB of bad input: ${name}`, () => {
    for (const size of [1 << 10, 4 << 10, 16 << 10, 64 << 10, 1 << 20]) {
      const text = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      const start = performance.now();
      redactSecrets(text);
      const ms = performance.now() - start;
      assert.ok(ms < 1500, `${size} bytes took ${ms.toFixed(0)} ms`);
    }
  });
}

test("keys that only look anchored mid-identifier are still masked", () => {
  for (const text of [
    "url=https://x.test/?api_key=s3cr3t-FAKE-value",
    "foo=BAR_KEY=s3cr3t-FAKE-value",
    "--api-key=s3cr3t-FAKE-value",
    "1.DB_PASSWORD=s3cr3t-FAKE-value",
  ])
    assert.ok(!redactSecrets(text).includes("s3cr3t"), text);
});

const TOKEN = `pylf_v1_eu_${randomBytes(20).toString("hex")}`;
const OPAQUE = randomBytes(16).toString("hex");

test("redactArgs masks tokens, assignments and the value of secret flags", () => {
  const out = redactArgs([
    "pi",
    "-p",
    `my token is ${TOKEN}`,
    "--api-key",
    OPAQUE,
    `--client-secret=${OPAQUE}`,
    "--model",
    "x/y",
  ]).join(" ");
  assert.ok(!out.includes(TOKEN) && !out.includes(OPAQUE), out);
  assert.ok(out.endsWith("--model x/y"), out);
});

// The SDK detects process.command_args itself, outside the redacting exporters,
// so only a real export shows what leaves the process.
async function exported(redact) {
  const bodies = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      bodies.push([req.url, Buffer.concat(chunks).toString()]);
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "pi-otel-args-"));
  const script = join(dir, "child.mjs");
  const dist = new URL("../dist/", import.meta.url).href;
  const modules = new URL("../node_modules/", import.meta.url).href;
  writeFileSync(
    script,
    `import { initSdk, shutdownSdk } from "${dist}otel/sdk.js";
import { trace, metrics } from "${modules}@opentelemetry/api/build/src/index.js";
import { logs } from "${modules}@opentelemetry/api-logs/build/src/index.js";
initSdk({
  enabled: true, redact: ${redact}, protocol: "http/json",
  endpoint: "http://127.0.0.1:${server.address().port}",
  headers: {}, serviceName: "t", cwd: "/tmp", resourceAttributes: {},
  sampleRatio: 1, logLevel: "ERROR",
  signals: { traces: true, metrics: true, logs: true },
});
trace.getTracer("t").startSpan("s").end();
logs.getLogger("t").emit({ body: "b" });
metrics.getMeter("t").createCounter("c").add(1);
await shutdownSdk();
`,
  );
  const child = spawn(
    process.execPath,
    [script, `my token is ${TOKEN}`, "--api-key", OPAQUE],
    { stdio: "ignore" },
  );
  const code = await new Promise((r) => child.on("close", r));
  server.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(code, 0);
  return bodies;
}

test("e2e: process.command_args leaves masked on traces, logs and metrics", async () => {
  const bodies = await exported(true);
  for (const signal of ["traces", "logs", "metrics"]) {
    const sent = bodies.filter(([url]) => url.endsWith(signal));
    assert.ok(sent.length, `no ${signal} export`);
    for (const [, body] of sent) {
      assert.ok(body.includes("process.command_args"), signal);
      assert.ok(body.includes("[REDACTED:"), signal);
      assert.ok(!body.includes(TOKEN) && !body.includes(OPAQUE), signal);
    }
  }
});

test("e2e control: with redaction off the command line leaves as typed", async () => {
  const dump = JSON.stringify(await exported(false));
  assert.ok(dump.includes(TOKEN) && dump.includes(OPAQUE));
});
