/**
 * Secret redaction for exported telemetry content.
 *
 * Applied at two layers:
 *   1. `clampAttr` (attrs.ts) — every content attribute/event value pi-otel
 *      builds (prompts, tool input/output, gen_ai messages) passes through it
 *      before truncation, so a secret is never cut in half by the 60 KB clamp.
 *   2. The redacting exporters (otel/redact-exporter.ts) — the export-side
 *      choke point: every string attribute, event attribute, status message
 *      and log body pi-otel's SDK exports is scrubbed again, so a path that
 *      skips `clampAttr` cannot leak.
 *
 * Replacement format: `[REDACTED:<kind>:<sha256-hex-prefix-8>]`, e.g.
 * `[REDACTED:ops:3f9a1c0e]`. Zero characters of the secret are kept; the
 * 8-hex sha256 prefix lets you correlate occurrences and check a candidate
 * secret locally (`printf %s "$secret" | sha256sum | cut -c1-8`). Note that
 * a low-entropy value (e.g. a short password in `PASSWORD=...`) is
 * guess-confirmable from its hash prefix; provider tokens are not.
 *
 * Output is idempotent: already-redacted markers are never re-matched.
 */

import { createHash } from "node:crypto";

let enabled = true;

/** Process-global switch; set from config (`redact` / PI_OTEL_REDACT). */
export function setRedactionEnabled(on: boolean): void {
  enabled = on;
}

export function isRedactionEnabled(): boolean {
  return enabled;
}

function marker(kind: string, secret: string): string {
  const h = createHash("sha256").update(secret).digest("hex").slice(0, 8);
  return `[REDACTED:${kind}:${h}]`;
}

// Token must start at a non-token char, or right after a JSON escape such as
// `\n` / `\t` / `\r` (JSON-stringified content keeps those as two chars, so a
// plain negative lookbehind on [A-Za-z0-9] would miss `\nghp_…`).
const START = String.raw`(?:(?<=\\[nrt])|(?<![A-Za-z0-9_\-]))`;

const TOKEN_PATTERNS: Array<[kind: string, re: RegExp]> = [
  // 1Password service-account tokens: ops_ + long base64(url) blob (~800 chars).
  ["ops", new RegExp(String.raw`${START}ops_[A-Za-z0-9_\-+/=.]{50,}`, "g")],
  // Anthropic before OpenAI: sk-ant- would otherwise be tagged openai.
  [
    "anthropic",
    new RegExp(String.raw`${START}sk-ant-[A-Za-z0-9_\-]{20,}`, "g"),
  ],
  // OpenAI sk-, sk-proj-, sk-svcacct-, sk-admin-. Must contain a digit so
  // hyphenated prose like "sk-learn-and-other-..." does not match.
  [
    "openai",
    new RegExp(
      String.raw`${START}sk-(?=[A-Za-z0-9_\-]*[0-9])[A-Za-z0-9_\-]{20,}`,
      "g",
    ),
  ],
  [
    "github",
    new RegExp(
      `${START}(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})`,
      "g",
    ),
  ],
  ["slack", new RegExp(String.raw`${START}xox[abpr]-[A-Za-z0-9\-]{10,}`, "g")],
  ["aws", /(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])/g],
  // Pydantic Logfire: pylf_v1_<region>_...
  ["logfire", new RegExp(String.raw`${START}pylf_[A-Za-z0-9_\-]{20,}`, "g")],
  // `Authorization: Bearer v` / `Authorization=Basic v`, plain or JSON-escaped.
  // Matches scheme and credential together: the env-style pass below stops at
  // whitespace and would mask only the scheme.
  [
    "auth",
    /(?<=authorization\\*["']?\s*[:=]\s*\\*["']?)(?:Bearer|Basic)\s+(?!\[REDACTED|\$)[A-Za-z0-9._~+/=-]{8,}/gi,
  ],
];

// Env-style key: an identifier containing one of the sensitive words.
const KEY = String.raw`(?:[A-Za-z_][A-Za-z0-9_.\-]*?)?(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTHORIZATION(?![A-Za-z0-9_]))[A-Za-z0-9_.\-]*`;
// Value must not be an already-redacted marker or a shell variable/command
// reference (`TOKEN=$(op read …)`, `TOKEN="$OTHER"` are not secrets).
const NOT_REF = String.raw`(?!\[REDACTED|\$)`;

// JSON form, plain or JSON-escaped: "FOO_TOKEN": "v"  /  \"FOO_TOKEN\": \"v\"
const JSON_ASSIGN = new RegExp(
  String.raw`(\\*")(${KEY})\1(\s*:\s*)(\\*")${NOT_REF}((?:[^"\\]|\\[^"])+?)(?=\4)`,
  "gi",
);

// Shell/env form: [export ]FOO_TOKEN=v | ="v" | ='v' | =\"v\" (JSON-escaped).
const SHELL_ASSIGN = new RegExp(
  String.raw`(${KEY}=)(?:(\\*")${NOT_REF}([^"\\\n]+)|(')${NOT_REF}([^'\n]+)|${NOT_REF}([^\s"'\\\x60;&|<>()]+))`,
  "gi",
);

// Numbers and booleans are config, not secrets (`max_tokens=4096`, `USE_KEY=true`).
function isBenign(v: string): boolean {
  return /^(?:[0-9]{1,8}|true|false|null|none|yes|no)$/i.test(v);
}

/** Mask secrets in a string. No-op when redaction is disabled. */
export function redactSecrets(input: string): string {
  if (!enabled || !input) return input;
  let s = input;
  for (const [kind, re] of TOKEN_PATTERNS) {
    s = s.replace(re, (m) => marker(kind, m));
  }
  s = s.replace(
    JSON_ASSIGN,
    (m, q: string, key: string, sep: string, vq: string, val: string) =>
      isBenign(val) ? m : `${q}${key}${q}${sep}${vq}${marker("env", val)}`,
  );
  s = s.replace(
    SHELL_ASSIGN,
    (
      m,
      lhs: string,
      dq?: string,
      dv?: string,
      sq?: string,
      sv?: string,
      bare?: string,
    ) => {
      const v = dv ?? sv ?? bare;
      if (v === undefined || isBenign(v)) return m;
      if (dv !== undefined) return `${lhs}${dq}${marker("env", dv)}`;
      if (sv !== undefined) return `${lhs}${sq}${marker("env", sv)}`;
      return `${lhs}${marker("env", v)}`;
    },
  );
  return s;
}

/** Redact a string or string[] attribute value; other types pass through. */
export function redactValue<T>(v: T): T {
  if (!enabled) return v;
  if (typeof v === "string") return redactSecrets(v) as T;
  if (Array.isArray(v))
    return v.map((x) => (typeof x === "string" ? redactSecrets(x) : x)) as T;
  return v;
}

/** Shallow-copy an attributes record with every string value redacted. */
export function redactAttributes<T extends Record<string, unknown>>(
  attrs: T | undefined,
): T | undefined {
  if (!enabled || !attrs) return attrs;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) out[k] = redactValue(v);
  return out as T;
}
