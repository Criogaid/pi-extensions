import { distillShellOutput } from "../shell-distill.ts";
import { fileContainsBody, type SpillBatch } from "../spill.ts";
import { isRecord } from "../text.ts";
import { hasLossyNumberOrDuplicateKey } from "./json-fidelity.ts";

const MAX_SCALAR_META_CHARS = 320;

/** Strict allowlists separated by contract (`read` vs `grep`) matching `@criogaid/pi-hashline-edit` `SCRIPT_OUTPUT_SCHEMAS` verbatim. */
const HASHLINE_READ_KEYS = new Set(["text", "nextOffset", "lineTooLong", "outputLimit", "next"]);
const HASHLINE_GREP_KEYS = new Set([
  "text",
  "matches",
  "files",
  "missing",
  "omittedMissing",
  "matchLimit",
  "scanLimit",
  "outputLimit",
  "linePreviewLimit",
  "invalidUtf8",
  "diagnostics",
  "literalPipe",
  "next",
]);
/** Exact Pi `bash`/`powershell` structured output schema (`output`, `truncated`, `exit_code`, `wall_time_seconds`, optional `full_output_path`/`full_output_error`). */
const SHELL_OUTPUT_KEYS = new Set([
  "output",
  "truncated",
  "exit_code",
  "wall_time_seconds",
  "full_output_path",
  "full_output_error",
]);

function isValidHashlineMetaValue(key: string, val: unknown): boolean {
  switch (key) {
    case "nextOffset":
    case "matchLimit":
      return typeof val === "number" && Number.isInteger(val) && val >= 1;
    case "matches":
    case "files":
    case "omittedMissing":
    case "linePreviewLimit":
      return typeof val === "number" && Number.isInteger(val) && val >= 0;
    case "next":
    case "lineTooLong":
    case "outputLimit":
    case "scanLimit":
    case "diagnostics":
      return typeof val === "string";
    case "missing":
    case "invalidUtf8":
      return Array.isArray(val) && val.every((x) => typeof x === "string");
    case "literalPipe":
      return val === true;
    default:
      return false;
  }
}

function isValidShellMetaValue(key: string, val: unknown): boolean {
  switch (key) {
    case "exit_code":
    case "wall_time_seconds":
      return typeof val === "number" && Number.isFinite(val);
    case "full_output_path":
    case "full_output_error":
      return typeof val === "string";
    case "truncated":
      return typeof val === "boolean";
    default:
      return false;
  }
}
const LABEL_WRAPPER_META_KEYS = new Set([
  "i",
  "idx",
  "index",
  "label",
  "name",
  "path",
  "file",
  "host",
  "ok",
  "status",
]);
const ARRAY_ITEM_SEPARATOR_LINE = "---";
const ARRAY_ITEM_INDEX_RE = String.raw`(?:0|[1-9]\d*)`;
const LABELED_ITEM_META_KEYS = [
  ...new Set([
    ...LABEL_WRAPPER_META_KEYS,
    ...HASHLINE_READ_KEYS,
    ...HASHLINE_GREP_KEYS,
    ...SHELL_OUTPUT_KEYS,
  ]),
].filter((key) => key !== "text" && key !== "output");
const LABELED_ITEM_BOUNDARY_RE = new RegExp(
  String.raw`(?:^|\n)${ARRAY_ITEM_SEPARATOR_LINE}\r?\n\[(?:${arrayItemLabel(ARRAY_ITEM_INDEX_RE, false)}|${arrayItemLabel(ARRAY_ITEM_INDEX_RE, true)}|(?:${LABELED_ITEM_META_KEYS.join("|")})=[^\r\n]*)\](?=\r?\n|$)`,
);

const EXPLICIT_SHELL_BODY_RE =
  /(?:^diff --(?:git|cc|combined) |^\[\s*\d+\s*\/\s*\d+\s*\]\s+(?:Building|Compiling|Linking)\b|^(?:=== RUN\s+|--- (?:PASS|FAIL):\s+|FAIL\t|ok\s+\S+\s+\d)|\nCommand exited with code \d+)/m;

function isMultilinePayload(s: string): boolean {
  const firstNl = s.indexOf("\n");
  if (firstNl === -1) return false;
  return s.indexOf("\n", firstNl + 1) !== -1 || s.length >= 120;
}

/**
 * Format metadata values unambiguously: `null` -> `null`, whereas the string `"null"` -> `"\"null\""`,
 * and booleans/numbers stay bare while colliding string literals or strings with spaces are JSON-quoted.
 */
function formatMetaValue(v: unknown): string {
  if (v === null) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v === "string") {
    if (
      v === "" ||
      v === "null" ||
      v === "true" ||
      v === "false" ||
      v.startsWith("{") ||
      v.startsWith("[") ||
      /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(v) ||
      /[\s\]"']/.test(v)
    ) {
      return JSON.stringify(v);
    }
    return v;
  }
  return JSON.stringify(v);
}

export interface EmbeddedShellConfig {
  readonly maxDiffChars?: number;
  readonly maxGrepChars?: number;
  readonly maxLineChars?: number;
  readonly skipShellDistill?: boolean;
}

/** Shell text distilled without loss, or whose raw text an existing backup already holds. */
interface DistilledFragment {
  readonly distilled: string;
}

/** Shell text whose distilled form may be used only once its raw text is saved. */
interface PendingSpillFragment {
  readonly rawBody: string;
  readonly distilledText: string;
  readonly noticePrefix: string;
}

/** A piece of rendered output. Plain strings are delivered as they are. */
export type RenderFragment = string | DistilledFragment | PendingSpillFragment;

/**
 * Distill an embedded shell/build/test/diff payload ONLY when it comes from a confirmed
 * shell contract (`exit_code` present) or explicitly matches shell/test/build/diff markers.
 * Returns a structured fragment so spill notices NEVER search/replace inside user text
 * and NO disk writes happen until outer contract & budget gates pass.
 */
function maybeDistillShell(
  meta: Record<string, unknown>,
  body: string,
  { skipShellDistill, ...limits }: EmbeddedShellConfig,
): RenderFragment {
  if (skipShellDistill || !("exit_code" in meta || EXPLICIT_SHELL_BODY_RE.test(body))) return body;
  const d = distillShellOutput(body, {
    ...limits,
    isError: meta.exit_code !== undefined && meta.exit_code !== 0,
  });
  if (!d.changed) return body;
  // Pi's shell envelope omits the command, so ESC bytes in stdout could be literal payload
  // (e.g. `git log -1 --format=%B`) and stripping them needs a backup.
  if (!d.lossy && !body.includes("\x1b")) return { distilled: d.text };
  // Refuse lossy distillation when the raw body has lone UTF-16 surrogates that UTF-8 backups cannot preserve.
  if (!body.isWellFormed()) return body;

  const savedPct = Math.round(((d.originalChars - d.distilledChars) / d.originalChars) * 100);
  const noticePrefix = `\n[distilled ${d.stages.join("+")}: ${d.originalChars}→${d.distilledChars} chars (-${savedPct}%); raw: `;
  // Only trust an existing `full_output_path` if it is a readable regular file whose contents actually contain `body`.
  if (typeof meta.full_output_path === "string" && fileContainsBody(meta.full_output_path, body)) {
    const distilled = `${d.text}${noticePrefix}${meta.full_output_path}]`;
    return distilled.length < body.length ? { distilled } : body;
  }
  return { rawBody: body, distilledText: d.text, noticePrefix };
}

/**
 * Join the fragments, staging the raw text of each pending one that gets shorter. Without a batch, pending
 * fragments keep their raw text.
 */
export function materializeFragments(
  fragments: readonly RenderFragment[],
  spillBatch: SpillBatch | null,
): { readonly text: string; readonly hasDistilledShell: boolean } {
  let text = "";
  let hasDistilledShell = false;
  for (const frag of fragments) {
    if (typeof frag === "string") {
      text += frag;
      continue;
    }
    if ("distilled" in frag) {
      text += frag.distilled;
      hasDistilledShell = true;
      continue;
    }
    const { rawBody, distilledText, noticePrefix } = frag;
    const candidate = spillBatch && `${distilledText}${noticePrefix}${spillBatch.peekNextRef()}]`;
    if (spillBatch && candidate && candidate.length < rawBody.length) {
      spillBatch.stage(rawBody);
      text += candidate;
      hasDistilledShell = true;
    } else {
      text += rawBody;
    }
  }
  return { text, hasDistilledShell };
}

interface RenderedContract {
  /** The contract and, in angle brackets, the ones it wraps. */
  readonly kind: string;
  readonly fragments: readonly RenderFragment[];
  /** The renderer itself prepended a synthetic `[meta]` header; never set for literal payload text. */
  readonly hasHeader: boolean;
}

function isExactSettledFulfilled(obj: Record<string, unknown>): boolean {
  return Object.keys(obj).length === 2 && obj.status === "fulfilled" && "value" in obj;
}

function isExactSettledRejected(obj: Record<string, unknown>): boolean {
  return Object.keys(obj).length === 2 && obj.status === "rejected" && "reason" in obj;
}

function arrayItemLabel(index: number | string, rejected: boolean): string {
  return rejected ? `${index} rejected` : String(index);
}

/** The `[key=value …]` line for every field but `payloadKey`, or null when a field cannot be shown there. */
function renderMetaHeader(
  value: Record<string, unknown>,
  payloadKey: string,
  isValid: (key: string, field: unknown) => boolean = () => true,
): string | null {
  const parts: string[] = [];
  for (const [key, field] of Object.entries(value)) {
    if (key === payloadKey) continue;
    const shown = formatMetaValue(field);
    if (!isValid(key, field) || shown.length > MAX_SCALAR_META_CHARS) return null;
    parts.push(`${key}=${shown}`);
  }
  const header = parts.length > 0 ? `[${parts.join(" ")}]\n` : "";
  return header.isWellFormed() ? header : null;
}

function withHeader(
  kind: string,
  header: string,
  fragments: readonly RenderFragment[],
): RenderedContract {
  return {
    kind,
    fragments: header ? [header, ...fragments] : fragments,
    hasHeader: header !== "",
  };
}

/**
 * Collapse contract-kind tokens that share an identical unwrapped surface representation
 * (`read_obj` vs `string`, `label_obj:result<...>` vs `label_obj:value<...>`, and nested `settled<...>` wrappers).
 */
function canonicalSurfaceShape(kind: string): string {
  let out = kind
    .replace(/\bread_obj\b/g, "string")
    .replace(/\blabel_obj:(?:result|value)</g, "label_obj<");
  while (true) {
    const idx = out.indexOf("settled<");
    if (idx === -1) break;
    let depth = 1;
    let k = idx + "settled<".length;
    while (k < out.length && depth > 0) {
      if (out[k] === "<") depth++;
      else if (out[k] === ">") depth--;
      k++;
    }
    if (depth !== 0) break;
    out = `${out.slice(0, idx)}${out.slice(idx + "settled<".length, k - 1)}${out.slice(k)}`;
  }
  return out;
}

/**
 * Homogeneous array of <= 64 items from ONE supported contract family
 * (e.g. `Promise.allSettled([...])`, array of strings, array of `{text}`, or array of `{output}`).
 * Mixing distinct shapes (e.g. `[str, {text: str}]`) or unrecognized objects keeps the array verbatim.
 */
function renderArray(
  items: readonly unknown[],
  shellCfg: EmbeddedShellConfig,
  depth: number,
): RenderedContract | null {
  if (items.length === 0 || items.length > 64) return null;
  let anyUnwrapped = false;
  let family: string | null = null;
  let isSettledArray = false;
  const settledKindByShape = new Map<string, string>();
  const fragments: RenderFragment[] = [];
  for (const [i, item] of items.entries()) {
    if (i > 0) fragments.push(`\n${ARRAY_ITEM_SEPARATOR_LINE}\n`);
    if (isRecord(item) && isExactSettledRejected(item)) {
      if (family !== null && !isSettledArray) return null;
      isSettledArray = true;
      const isMultiline = typeof item.reason === "string" && isMultilinePayload(item.reason);
      const reason =
        typeof item.reason === "string" && isMultiline ? item.reason : formatMetaValue(item.reason);
      if (!reason.isWellFormed()) return null;
      if (isMultiline) anyUnwrapped = true;
      fragments.push(`[${arrayItemLabel(i, true)}]\n${reason}`);
      continue;
    }
    const sub = renderKnownContract(item, shellCfg, depth + 1);
    if (!sub) return null;
    const isSettled = sub.kind.startsWith("settled<");
    if (isSettledArray || isSettled) {
      if (!isSettled || (family !== null && !isSettledArray)) return null;
      isSettledArray = true;
      // Bare `string`, Hashline `read` (`{text}`), labeled `result` vs `value`, and nested `settled<...>`
      // unwrap without distinct surface headers; reject mixing visually colliding contracts in `allSettled`.
      const innerKind = sub.kind.slice("settled<".length, -1);
      const shape = canonicalSurfaceShape(innerKind);
      if ((settledKindByShape.get(shape) ?? innerKind) !== innerKind) return null;
      settledKindByShape.set(shape, innerKind);
    } else if (family !== null && family !== sub.kind) {
      return null;
    }
    family = sub.kind;
    anyUnwrapped = true;
    if (!sub.hasHeader) fragments.push(`[${arrayItemLabel(i, false)}]\n`);
    fragments.push(...sub.fragments);
  }
  if (!anyUnwrapped) return null;
  // A separator followed by a renderer header can be read as another item.
  const isAmbiguous = fragments
    .flatMap((frag) =>
      typeof frag === "string"
        ? [frag]
        : "distilled" in frag
          ? [frag.distilled]
          : [frag.rawBody, frag.distilledText],
    )
    .some((text) => LABELED_ITEM_BOUNDARY_RE.test(text));
  if (isAmbiguous) return null;
  const settledKinds = [...settledKindByShape.values()].sort().join("|") || "rejected";
  return {
    kind: isSettledArray ? `array<settled<${settledKinds}>>` : `array<${family}>`,
    fragments,
    hasHeader: false,
  };
}

/**
 * Strictly unwrap ONLY known Pi / Hashline / Promise.allSettled tool envelopes and plain
 * JSON-encoded multiline strings so arbitrary user JSON objects are never structurally
 * rewritten or semantically altered. Anything else gives null.
 */
function renderKnownContract(
  value: unknown,
  shellCfg: EmbeddedShellConfig,
  depth = 0,
): RenderedContract | null {
  if (depth > 3) return null;

  // Plain multiline string (e.g. a script returning only a tool's text field).
  if (typeof value === "string") {
    if (!value.isWellFormed() || !isMultilinePayload(value)) return null;
    return withHeader("string", "", [maybeDistillShell({}, value, shellCfg)]);
  }
  if (Array.isArray(value)) return renderArray(value, shellCfg, depth);
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);

  // Exact Promise.allSettled fulfilled envelope: { status: "fulfilled", value: <known> }
  if (isExactSettledFulfilled(value)) {
    const inner = renderKnownContract(value.value, shellCfg, depth + 1);
    return inner && { ...inner, kind: `settled<${inner.kind}>` };
  }

  // Exact Hashline `read` OR `grep` contract (`grep` requires both `matches` and `files`).
  const isHashlineRead = keys.every((k) => HASHLINE_READ_KEYS.has(k));
  const isHashlineGrep =
    typeof value.matches === "number" &&
    typeof value.files === "number" &&
    keys.every((k) => HASHLINE_GREP_KEYS.has(k));
  if (
    typeof value.text === "string" &&
    value.text.isWellFormed() &&
    isMultilinePayload(value.text) &&
    (isHashlineRead || isHashlineGrep)
  ) {
    const header = renderMetaHeader(value, "text", isValidHashlineMetaValue);
    if (header === null) return null;
    return withHeader(isHashlineGrep ? "grep_obj" : "read_obj", header, [value.text]);
  }

  // Exact Pi bash/powershell contract: requires `output`, `truncated`, `exit_code`, and `wall_time_seconds`.
  // Strings with lone UTF-16 surrogates (`!isWellFormed()`) cannot round-trip through UTF-8 spill files -> keep JSON verbatim.
  if (
    typeof value.output === "string" &&
    value.output.isWellFormed() &&
    "truncated" in value &&
    "exit_code" in value &&
    "wall_time_seconds" in value &&
    isMultilinePayload(value.output) &&
    keys.every((k) => SHELL_OUTPUT_KEYS.has(k))
  ) {
    const header = renderMetaHeader(value, "output", isValidShellMetaValue);
    if (header === null) return null;
    return withHeader("shell_obj", header, [maybeDistillShell(value, value.output, shellCfg)]);
  }

  // Simple labeled wrapper around a known contract: requires at least one metadata label key
  // (e.g. { i: 0, path: "a.ts", result: ... }) so bare ambiguous `{result: body}` vs `{value: body}` stay verbatim.
  const [payloadKey, ...otherPayloads] = keys.filter((k) => k === "result" || k === "value");
  if (
    payloadKey === undefined ||
    otherPayloads.length > 0 ||
    keys.length < 2 ||
    !keys.every((k) => k === payloadKey || LABEL_WRAPPER_META_KEYS.has(k))
  ) {
    return null;
  }
  const header = renderMetaHeader(value, payloadKey);
  const inner =
    header === null ? null : renderKnownContract(value[payloadKey], shellCfg, depth + 1);
  return header && inner
    ? withHeader(`label_obj:${payloadKey}<${inner.kind}>`, header, inner.fragments)
    : null;
}

/** O(1)/O(ws) RFC 8259 JSON whitespace trimmer (space, tab, CR, LF only) avoiding quadratic regex backtracking on interior spaces. */
function trimJsonWhitespace(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end) {
    const c = s.charCodeAt(start);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) start++;
    else break;
  }
  while (end > start) {
    const c = s.charCodeAt(end - 1);
    if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) end--;
    else break;
  }
  return start === 0 && end === s.length ? s : s.slice(start, end);
}

/** Unwrap one text block of a script's output, or distill it when it is a shell transcript itself. */
export function unwrapJsonBlock(
  block: string,
  shellCfg: EmbeddedShellConfig,
): { readonly fragments: readonly RenderFragment[]; readonly unwrapped: boolean } {
  const verbatim = { fragments: [block], unwrapped: false };
  // Trim ONLY RFC 8259 JSON whitespace (space, tab, CR, LF) so Unicode whitespace like U+00A0 NBSP
  // never causes a non-JSON plain-text block to pass JSON.parse.
  const trimmed = trimJsonWhitespace(block);
  if (trimmed.length >= 40 && /^[{"[]/.test(trimmed)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Shell transcripts can start like JSON, e.g. `[1/40] Building ...`.
    }
    if (parsed !== undefined) {
      // Never let JSON.parse silently round/underflow numeric literals or overwrite duplicate object keys.
      const contract = hasLossyNumberOrDuplicateKey(trimmed)
        ? null
        : renderKnownContract(parsed, shellCfg);
      return contract ? { fragments: contract.fragments, unwrapped: true } : verbatim;
    }
  }
  if (trimmed.length < 400 || !EXPLICIT_SHELL_BODY_RE.test(trimmed)) return verbatim;
  return { fragments: [maybeDistillShell({}, block, shellCfg)], unwrapped: false };
}
