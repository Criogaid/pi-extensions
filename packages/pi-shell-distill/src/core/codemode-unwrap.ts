import { distillShellOutput } from "./shell-distill.ts";
import {
  createSpillBatch,
  fileContainsBody,
  readBoundedSpillFile,
  type SpillBatch,
} from "./spill.ts";

export interface CodemodeDistillOptions {
  /** Optional path to Pi's spilled full output when codemode truncated the payload. */
  readonly fullOutputPath?: string;
  /** Maximum characters in the complete recovered result, including the header and notices. */
  readonly maxOutputChars?: number;
  /** Caller's explicit `max_output_tokens` budget from `// @options:` if present. */
  readonly callerMaxOutputTokens?: number;
  /** Maximum characters for a single embedded git diff block. */
  readonly maxDiffChars?: number;
  /** Maximum characters for an embedded grep fold block. */
  readonly maxGrepChars?: number;
  /** Maximum characters for an embedded wide single line. */
  readonly maxLineChars?: number;
  /** Optional directory for raw backups when embedded shell outputs are lossily distilled. */
  readonly spillDir?: string;
  /** Optional shared per-tool-result spill batch so multiple text runs around images share one spill file. */
  readonly spillBatch?: SpillBatch;
  /**
   * True only when image blocks split a codemode response into multiple text runs, allowing a run
   * to carry a partial consecutive slice `k/N..(k+m-1)/N` instead of the full `1/N..N/N` sequence.
   */
  readonly allowPartialMarkerSequence?: boolean;
  /** True when the enclosing codemode script inspected a file or read an advertised spill backup. */
  readonly skipShellDistill?: boolean;
}

export interface CodemodeDistillResult {
  readonly text: string;
  readonly changed: boolean;
  readonly originalChars: number;
  readonly distilledChars: number;
  readonly unwrappedBlocks: number;
  readonly recoveredTruncation: boolean;
  readonly stages: readonly string[];
}

const DEFAULT_MAX_OUTPUT_CHARS = 38_000;
const MAX_SPILL_READ_BYTES = 2 * 1024 * 1024;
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
    case "lines":
    case "totalLines":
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
    case "truncated":
    case "incomplete":
      return typeof val === "boolean";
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

const HEADER_RE = /^(Script (?:completed|failed)\r?\nWall time [^\r\n]+\r?\nOutput:\r?\n)/;
const EXPLICIT_SHELL_BODY_RE =
  /(?:^diff --(?:git|cc|combined) |^\[\s*\d+\s*\/\s*\d+\s*\]\s+(?:Building|Compiling|Linking)\b|^(?:=== RUN\s+|--- (?:PASS|FAIL):\s+|FAIL\t|ok\s+\S+\s+\d)|\nCommand exited with code \d+)/m;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

/**
 * Strict UTF-8-byte upper-bound token estimate (1 token per UTF-8 byte) so spill recovery
 * can NEVER exceed a caller's explicit `max_output_tokens`, even on control chars (`\x01`)
 * or rare 3/4-byte CJK/Unicode sequences.
 */
function estimateUpperBoundTokens(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

interface EmbeddedShellConfig {
  readonly maxDiffChars?: number;
  readonly maxGrepChars?: number;
  readonly maxLineChars?: number;
  readonly spillDir?: string;
  readonly skipShellDistill?: boolean;
}

/**
 * Normalize a JSON numeric token into a canonical exact decimal form (`sign|digits|exp10`),
 * preserving signed `-0` and running in strictly O(n) linear time without backtracking regexes.
 * Returns null for malformed tokens.
 */
function normalizeExactDecimal(tok: string): string | null {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(tok);
  if (!m) return null;
  const neg = m[1] === "-";
  const intPart = m[2];
  const fracPart = m[3] ?? "";
  const expStr = m[4];
  let exp = 0;
  if (expStr !== undefined) {
    const parsedExp = Number.parseInt(expStr, 10);
    if (!Number.isSafeInteger(parsedExp)) return null;
    exp = parsedExp;
  }

  const allDigits = intPart + fracPart;
  let firstNonZero = 0;
  while (firstNonZero < allDigits.length && allDigits.charCodeAt(firstNonZero) === 48 /* '0' */) {
    firstNonZero++;
  }
  if (firstNonZero === allDigits.length) {
    return neg ? "-0" : "0";
  }
  let lastNonZero = allDigits.length - 1;
  while (lastNonZero > firstNonZero && allDigits.charCodeAt(lastNonZero) === 48 /* '0' */) {
    lastNonZero--;
  }
  const digits = allDigits.slice(firstNonZero, lastNonZero + 1);
  const scale = exp - fracPart.length + (allDigits.length - 1 - lastNonZero);
  return `${neg ? "-" : ""}${digits}e${scale}`;
}

function isLossyJsonNumberToken(tok: string): boolean {
  const rawCanon = normalizeExactDecimal(tok);
  if (rawCanon === null) return true;
  const n = Number(tok);
  if (!Number.isFinite(n)) return true;
  const renderedCanon = normalizeExactDecimal(String(n));
  if (renderedCanon === null) return true;
  return rawCanon !== renderedCanon;
}

/**
 * Single-pass JSON pre-scanner that detects:
 * 1. Any numeric token whose exact mathematical value (or signed `-0`) would change under `JSON.parse` + `String(n)`.
 * 2. Any JSON object containing duplicate member names (which `JSON.parse` would silently overwrite).
 */
function hasLossyNumberOrDuplicateKey(rawJson: string): boolean {
  type Frame =
    | { readonly kind: "arr" }
    | {
        readonly kind: "obj";
        readonly keys: Set<string>;
        phase: "key_or_end" | "key" | "colon" | "value" | "comma_or_end";
      };

  const stack: Frame[] = [];
  let i = 0;
  const len = rawJson.length;

  const markValueDone = () => {
    const top = stack[stack.length - 1];
    if (top?.kind === "obj" && top.phase === "value") top.phase = "comma_or_end";
  };

  while (i < len) {
    const ch = rawJson.charCodeAt(i);
    // Skip JSON whitespace
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      i++;
      continue;
    }
    if (ch === 34 /* " */) {
      const start = i;
      i++;
      while (i < len) {
        const c = rawJson.charCodeAt(i);
        if (c === 92 /* \ */) {
          i += 2;
          continue;
        }
        if (c === 34 /* " */) {
          i++;
          break;
        }
        i++;
      }
      const top = stack[stack.length - 1];
      if (top && top.kind === "obj" && (top.phase === "key_or_end" || top.phase === "key")) {
        try {
          const decodedKey: unknown = JSON.parse(rawJson.slice(start, i));
          if (typeof decodedKey === "string") {
            if (top.keys.has(decodedKey)) return true;
            top.keys.add(decodedKey);
          }
        } catch {
          return true;
        }
        top.phase = "colon";
      } else {
        markValueDone();
      }
      continue;
    }
    if (ch === 123 /* { */) {
      stack.push({ kind: "obj", keys: new Set<string>(), phase: "key_or_end" });
      i++;
      continue;
    }
    if (ch === 125 /* } */) {
      stack.pop();
      markValueDone();
      i++;
      continue;
    }
    if (ch === 91 /* [ */) {
      stack.push({ kind: "arr" });
      i++;
      continue;
    }
    if (ch === 93 /* ] */) {
      stack.pop();
      markValueDone();
      i++;
      continue;
    }
    if (ch === 58 /* : */) {
      const top = stack[stack.length - 1];
      if (top && top.kind === "obj" && top.phase === "colon") {
        top.phase = "value";
      }
      i++;
      continue;
    }
    if (ch === 44 /* , */) {
      const top = stack[stack.length - 1];
      if (top && top.kind === "obj" && top.phase === "comma_or_end") {
        top.phase = "key";
      }
      i++;
      continue;
    }
    if (ch === 45 /* - */ || (ch >= 48 && ch <= 57)) {
      const start = i;
      if (ch === 45) i++;
      while (i < len && rawJson.charCodeAt(i) >= 48 && rawJson.charCodeAt(i) <= 57) i++;
      if (i < len && rawJson.charCodeAt(i) === 46 /* . */) {
        i++;
        while (i < len && rawJson.charCodeAt(i) >= 48 && rawJson.charCodeAt(i) <= 57) i++;
      }
      if (
        i < len &&
        (rawJson.charCodeAt(i) === 101 /* e */ || rawJson.charCodeAt(i) === 69) /* E */
      ) {
        i++;
        if (
          i < len &&
          (rawJson.charCodeAt(i) === 43 /* + */ || rawJson.charCodeAt(i) === 45) /* - */
        )
          i++;
        while (i < len && rawJson.charCodeAt(i) >= 48 && rawJson.charCodeAt(i) <= 57) i++;
      }
      const tok = rawJson.slice(start, i);
      if (isLossyJsonNumberToken(tok)) return true;
      markValueDone();
      continue;
    }
    if (ch === 116 /* t */ || ch === 102 /* f */ || ch === 110 /* n */) {
      while (i < len && rawJson.charCodeAt(i) >= 97 && rawJson.charCodeAt(i) <= 122) i++;
      markValueDone();
      continue;
    }
    i++;
  }
  return false;
}

interface PendingSpillFragment {
  readonly rawBody: string;
  readonly distilledText: string;
  readonly noticePrefix: string;
}

type RenderFragment = string | PendingSpillFragment;

/**
 * Distill an embedded shell/build/test/diff payload ONLY when it comes from a confirmed
 * shell contract (`exit_code` present) or explicitly matches shell/test/build/diff markers.
 * Returns structured fragments so spill notices NEVER search/replace inside user text
 * and NO disk writes happen until outer contract & budget gates pass.
 */
function maybeDistillShell(
  meta: Record<string, unknown>,
  body: string,
  shellCfg: EmbeddedShellConfig,
): { fragments: RenderFragment[]; distilledReady: boolean; hasPendingSpill: boolean } {
  if (shellCfg.skipShellDistill) {
    return { fragments: [body], distilledReady: false, hasPendingSpill: false };
  }
  const exitVal = meta.exit_code ?? meta.code;
  const isConfirmedShell = "exit_code" in meta || EXPLICIT_SHELL_BODY_RE.test(body);
  if (!isConfirmedShell) {
    return { fragments: [body], distilledReady: false, hasPendingSpill: false };
  }
  const cmd =
    typeof meta.command === "string"
      ? meta.command
      : typeof meta.cmd === "string"
        ? meta.cmd
        : undefined;
  const d = distillShellOutput(body, {
    command: cmd,
    isError: exitVal !== undefined && exitVal !== 0,
    maxDiffChars: shellCfg.maxDiffChars,
    maxGrepChars: shellCfg.maxGrepChars,
    maxLineChars: shellCfg.maxLineChars,
    spillDir: shellCfg.spillDir,
  });
  if (!d.changed) return { fragments: [body], distilledReady: false, hasPendingSpill: false };
  // Without knowing the executed command (Pi's shell envelope omits `command`), ESC bytes in stdout
  // could be literal payload (e.g. `git log -1 --format=%B`), so stripping ESC must stay lossy / backed up.
  const treatAnsiAsLossy = cmd === undefined && body.includes("\x1b");
  if (!d.lossy && !treatAnsiAsLossy) {
    return { fragments: [d.text], distilledReady: true, hasPendingSpill: false };
  }
  // Refuse lossy distillation when the raw body has lone UTF-16 surrogates that UTF-8 backups cannot preserve.
  if (!body.isWellFormed())
    return { fragments: [body], distilledReady: false, hasPendingSpill: false };

  // Only trust an existing `full_output_path` if it is a readable regular file whose contents actually contain `body`.
  const existingPath =
    typeof meta.full_output_path === "string" && fileContainsBody(meta.full_output_path, body)
      ? meta.full_output_path
      : undefined;

  const savedPct = Math.round(((d.originalChars - d.distilledChars) / d.originalChars) * 100);
  const noticePrefix = `\n[distilled ${d.stages.join("+")}: ${d.originalChars}→${d.distilledChars} chars (-${savedPct}%); raw: `;

  if (existingPath) {
    const finalText = `${d.text}${noticePrefix}${existingPath}]`;
    if (finalText.length >= body.length) {
      return { fragments: [body], distilledReady: false, hasPendingSpill: false };
    }
    return { fragments: [finalText], distilledReady: true, hasPendingSpill: false };
  }

  return {
    fragments: [
      {
        rawBody: body,
        distilledText: d.text,
        noticePrefix,
      },
    ],
    distilledReady: false,
    hasPendingSpill: true,
  };
}

function materializeFragments(
  fragments: readonly RenderFragment[],
  spillBatch: SpillBatch | null,
): { text: string; anySpillStaged: boolean } {
  let out = "";
  let anySpillStaged = false;
  for (const frag of fragments) {
    if (typeof frag === "string") {
      out += frag;
      continue;
    }
    if (!spillBatch) {
      out += frag.rawBody;
      continue;
    }
    const nextRef = spillBatch.peekNextRef();
    const candidate = `${frag.distilledText}${frag.noticePrefix}${nextRef}]`;
    if (candidate.length < frag.rawBody.length) {
      spillBatch.stage(frag.rawBody);
      out += candidate;
      anySpillStaged = true;
    } else {
      out += frag.rawBody;
    }
  }
  return { text: out, anySpillStaged };
}

type ContractKind = string;

interface ContractRenderResult {
  readonly matched: boolean;
  readonly contractKind: ContractKind;
  readonly fragments: RenderFragment[];
  readonly distilledReady: boolean;
  readonly hasPendingSpill: boolean;
  /** True only when the renderer itself prepended a synthetic `[meta]` header (never from literal payload text). */
  readonly hasRenderedHeader?: boolean;
}

function isExactSettledFulfilled(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  return keys.length === 2 && obj.status === "fulfilled" && "value" in obj;
}

function isExactSettledRejected(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  return keys.length === 2 && obj.status === "rejected" && "reason" in obj;
}

function arrayItemLabel(index: number | string, rejected: boolean): string {
  return rejected ? `${index} rejected` : String(index);
}

function renderMetaPrefix(meta: Record<string, unknown>): string {
  const parts = Object.entries(meta)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${formatMetaValue(v)}`);
  return parts.length > 0 ? `[${parts.join(" ")}]\n` : "";
}

const NO_CONTRACT_MATCH: ContractRenderResult = {
  matched: false,
  contractKind: "none",
  fragments: [],
  distilledReady: false,
  hasPendingSpill: false,
};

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
 * Strictly unwrap ONLY known Pi / Hashline / Promise.allSettled tool envelopes and plain
 * JSON-encoded multiline strings so arbitrary user JSON objects are never structurally
 * rewritten or semantically altered.
 */
function renderKnownContract(
  value: unknown,
  shellCfg: EmbeddedShellConfig,
  depth = 0,
): ContractRenderResult {
  if (depth > 3) return NO_CONTRACT_MATCH;

  // 1. Plain multiline string (e.g. a script returning only a tool's text field).
  if (typeof value === "string") {
    if (!value.isWellFormed() || !isMultilinePayload(value)) return NO_CONTRACT_MATCH;
    const d = maybeDistillShell({}, value, shellCfg);
    return {
      matched: true,
      contractKind: "string",
      fragments: d.fragments,
      distilledReady: d.distilledReady,
      hasPendingSpill: d.hasPendingSpill,
    };
  }

  // 2. Homogeneous array of <= 64 items from ONE supported contract family
  // (e.g. `Promise.allSettled([...])`, array of strings, array of `{text}`, or array of `{output}`).
  // Mixing distinct shapes (e.g. `[str, {text: str}]`) or unrecognized objects aborts array unwrapping.
  if (Array.isArray(value)) {
    if (value.length === 0 || value.length > 64) {
      return NO_CONTRACT_MATCH;
    }
    let anyUnwrapped = false;
    let distilledReady = false;
    let hasPendingSpill = false;
    let family: ContractKind | null = null;
    let isSettledArray = false;
    const settledInnerKinds = new Set<string>();
    const settledShapeToKind = new Map<string, string>();
    const fragments: RenderFragment[] = [];
    for (let i = 0; i < value.length; i++) {
      if (i > 0) fragments.push(`\n${ARRAY_ITEM_SEPARATOR_LINE}\n`);
      const item = value[i];
      if (isRecord(item) && isExactSettledRejected(item)) {
        if (family !== null && !isSettledArray) return NO_CONTRACT_MATCH;
        isSettledArray = true;
        const isMultilineReason =
          typeof item.reason === "string" && isMultilinePayload(item.reason);
        const reasonStr = isMultilineReason
          ? (item.reason as string)
          : formatMetaValue(item.reason);
        if (!reasonStr.isWellFormed()) return NO_CONTRACT_MATCH;
        if (isMultilineReason) anyUnwrapped = true;
        fragments.push(`[${arrayItemLabel(i, true)}]\n${reasonStr}`);
        continue;
      }
      const sub = renderKnownContract(item, shellCfg, depth + 1);
      if (sub.matched) {
        const subIsSettled = sub.contractKind.startsWith("settled<");
        if (isSettledArray || subIsSettled) {
          if (!subIsSettled || (family !== null && !isSettledArray)) return NO_CONTRACT_MATCH;
          isSettledArray = true;
          const innerKind = sub.contractKind.slice("settled<".length, -1);
          // Bare `string`, Hashline `read` (`{text}`), labeled `result` vs `value`, and nested `settled<...>`
          // unwrap without distinct surface headers; reject mixing visually colliding contracts in `allSettled`.
          const surfaceShape = canonicalSurfaceShape(innerKind);
          const prevKind = settledShapeToKind.get(surfaceShape);
          if (prevKind !== undefined && prevKind !== innerKind) {
            return NO_CONTRACT_MATCH;
          }
          settledShapeToKind.set(surfaceShape, innerKind);
          settledInnerKinds.add(innerKind);
          family = sub.contractKind;
        } else if (family === null) {
          family = sub.contractKind;
        } else if (family !== sub.contractKind) {
          return NO_CONTRACT_MATCH;
        }
        anyUnwrapped = true;
        if (sub.distilledReady) distilledReady = true;
        if (sub.hasPendingSpill) hasPendingSpill = true;
        if (!sub.hasRenderedHeader) {
          fragments.push(`[${arrayItemLabel(i, false)}]\n`);
        }
        fragments.push(...sub.fragments);
      } else {
        return NO_CONTRACT_MATCH;
      }
    }
    if (!anyUnwrapped || (!isSettledArray && family === null)) return NO_CONTRACT_MATCH;
    // A separator followed by a renderer header can be read as another item.
    if (
      fragments.some((frag) => {
        if (typeof frag === "string") return LABELED_ITEM_BOUNDARY_RE.test(frag);
        return (
          LABELED_ITEM_BOUNDARY_RE.test(frag.rawBody) ||
          LABELED_ITEM_BOUNDARY_RE.test(frag.distilledText)
        );
      })
    ) {
      return NO_CONTRACT_MATCH;
    }
    const arrKind = isSettledArray
      ? `array<settled<${settledInnerKinds.size > 0 ? [...settledInnerKinds].sort().join("|") : "rejected"}>>`
      : `array<${family}>`;
    return { matched: true, contractKind: arrKind, fragments, distilledReady, hasPendingSpill };
  }

  if (!isRecord(value)) return NO_CONTRACT_MATCH;
  const keys = Object.keys(value);

  // 3. Exact Promise.allSettled fulfilled envelope: { status: "fulfilled", value: <known> }
  if (isExactSettledFulfilled(value)) {
    const inner = renderKnownContract(value.value, shellCfg, depth + 1);
    if (!inner.matched) return NO_CONTRACT_MATCH;
    return { ...inner, contractKind: `settled<${inner.contractKind}>` };
  }

  // 4. Exact Hashline `read` OR `grep` contract (`grep` requires both `matches` and `files`).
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
    const meta: Record<string, unknown> = {};
    for (const k of keys) {
      if (k === "text") continue;
      if (!isValidHashlineMetaValue(k, value[k])) {
        return NO_CONTRACT_MATCH;
      }
      if (formatMetaValue(value[k]).length > MAX_SCALAR_META_CHARS) {
        return NO_CONTRACT_MATCH;
      }
      meta[k] = value[k];
    }
    const prefix = renderMetaPrefix(meta);
    if (!prefix.isWellFormed()) return NO_CONTRACT_MATCH;
    return {
      matched: true,
      contractKind: isHashlineGrep ? "grep_obj" : "read_obj",
      fragments: prefix ? [prefix, value.text] : [value.text],
      distilledReady: false,
      hasPendingSpill: false,
      hasRenderedHeader: Boolean(prefix),
    };
  }

  // 5. Exact Pi bash/powershell contract: requires `output`, `truncated`, `exit_code`, and `wall_time_seconds`.
  // Strings with lone UTF-16 surrogates (`!isWellFormed()`) cannot round-trip through UTF-8 spill files -> keep JSON verbatim.
  if (
    typeof value.output === "string" &&
    value.output.isWellFormed() &&
    typeof value.truncated === "boolean" &&
    typeof value.exit_code === "number" &&
    Number.isFinite(value.exit_code) &&
    typeof value.wall_time_seconds === "number" &&
    Number.isFinite(value.wall_time_seconds) &&
    isMultilinePayload(value.output) &&
    keys.every((k) => SHELL_OUTPUT_KEYS.has(k))
  ) {
    const meta: Record<string, unknown> = {};
    for (const k of keys) {
      if (k === "output") continue;
      if (!isValidShellMetaValue(k, value[k])) {
        return NO_CONTRACT_MATCH;
      }
      if (formatMetaValue(value[k]).length > MAX_SCALAR_META_CHARS) {
        return NO_CONTRACT_MATCH;
      }
      meta[k] = value[k];
    }
    const prefix = renderMetaPrefix(meta);
    if (!prefix.isWellFormed()) return NO_CONTRACT_MATCH;
    const d = maybeDistillShell(meta, value.output, shellCfg);
    return {
      matched: true,
      contractKind: "shell_obj",
      fragments: prefix ? [prefix, ...d.fragments] : d.fragments,
      distilledReady: d.distilledReady,
      hasPendingSpill: d.hasPendingSpill,
      hasRenderedHeader: Boolean(prefix),
    };
  }

  // 6. Simple labeled wrapper around a known contract: requires at least one metadata label key
  // (e.g. { i: 0, path: "a.ts", result: ... }) so bare ambiguous `{result: body}` vs `{value: body}` stay verbatim.
  const payloadKeys = keys.filter((k) => k === "result" || k === "value");
  if (
    payloadKeys.length === 1 &&
    keys.length >= 2 &&
    keys.every((k) => k === payloadKeys[0] || LABEL_WRAPPER_META_KEYS.has(k))
  ) {
    const pKey = payloadKeys[0];
    const outerMeta: Record<string, unknown> = {};
    for (const k of keys) {
      if (k === pKey) continue;
      if (formatMetaValue(value[k]).length > MAX_SCALAR_META_CHARS) {
        return NO_CONTRACT_MATCH;
      }
      outerMeta[k] = value[k];
    }
    const inner = renderKnownContract(value[pKey], shellCfg, depth + 1);
    if (inner.matched) {
      const prefix = renderMetaPrefix(outerMeta);
      if (!prefix.isWellFormed()) return NO_CONTRACT_MATCH;
      return {
        matched: true,
        contractKind: `label_obj:${pKey}<${inner.contractKind}>`,
        fragments: prefix ? [prefix, ...inner.fragments] : inner.fragments,
        distilledReady: inner.distilledReady,
        hasPendingSpill: inner.hasPendingSpill,
        hasRenderedHeader: Boolean(prefix || inner.hasRenderedHeader),
      };
    }
  }

  return NO_CONTRACT_MATCH;
}

interface UnwrapResult {
  readonly fragments: RenderFragment[];
  readonly unwrapped: boolean;
  readonly distilledReady: boolean;
  readonly hasPendingSpill: boolean;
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

function unwrapJsonBlock(block: string, shellCfg: EmbeddedShellConfig): UnwrapResult {
  // Trim ONLY RFC 8259 JSON whitespace (space, tab, CR, LF) so Unicode whitespace like U+00A0 NBSP
  // never causes a non-JSON plain-text block to pass JSON.parse.
  const trimmed = trimJsonWhitespace(block);
  const maybeJson =
    trimmed.length >= 40 &&
    (trimmed.startsWith("{") || trimmed.startsWith('"') || trimmed.startsWith("["));

  const tryExplicitShellFallback = (): UnwrapResult => {
    if (trimmed.length >= 400 && EXPLICIT_SHELL_BODY_RE.test(trimmed)) {
      const d = maybeDistillShell({}, block, shellCfg);
      if (d.distilledReady || d.hasPendingSpill) {
        return {
          fragments: d.fragments,
          unwrapped: false,
          distilledReady: d.distilledReady,
          hasPendingSpill: d.hasPendingSpill,
        };
      }
    }
    return { fragments: [block], unwrapped: false, distilledReady: false, hasPendingSpill: false };
  };

  if (!maybeJson) {
    return tryExplicitShellFallback();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Non-JSON shell transcripts starting with `[` (e.g. `[1/40] Building ...`) or `{` fall back to explicit shell distillation.
    return tryExplicitShellFallback();
  }

  // Never let JSON.parse silently round/underflow numeric literals or overwrite duplicate object keys.
  const unsafeJson = hasLossyNumberOrDuplicateKey(trimmed);
  const res = unsafeJson ? NO_CONTRACT_MATCH : renderKnownContract(parsed, shellCfg);
  if (!res.matched) {
    return { fragments: [block], unwrapped: false, distilledReady: false, hasPendingSpill: false };
  }
  return {
    fragments: res.fragments,
    unwrapped: true,
    distilledReady: res.distilledReady,
    hasPendingSpill: res.hasPendingSpill,
  };
}

const TRAILER_PREFIX_RE =
  /(?:^|\r?\n)(<console_output>|Script error:|Note: models\.generateImages\(\)|\[Image )/g;
const SAVED_IMAGE_PREFIX = "[Image saved to ";
const SAVED_IMAGE_DETAILS_RE = / \([a-z]+\/[a-z0-9.+-]+, [^)\r\n]/;
const FAILED_IMAGE_TRAILER_RE =
  /^\[Image \([a-z]+\/[a-z0-9.+-]+, [^\r\n)]+\) could not be saved: [^\r\n]+\]/;

function isImageTrailerLine(line: string): boolean {
  if (!line.startsWith(SAVED_IMAGE_PREFIX)) return FAILED_IMAGE_TRAILER_RE.test(line);

  // A saved-image size cannot cross `)`. Check each span once, including when the path contains ` (`.
  let start = SAVED_IMAGE_PREFIX.length + 1; // The path contains at least one character.
  for (let close = line.indexOf(")", start); close !== -1; close = line.indexOf(")", start)) {
    if (line[close + 1] === "]" && SAVED_IMAGE_DETAILS_RE.test(line.slice(start, close)))
      return true;
    start = close + 1;
  }
  return false;
}

function findTrailerStart(body: string, allowStart: boolean): number {
  for (const match of body.matchAll(TRAILER_PREFIX_RE)) {
    const prefix = match[1];
    const atStart = match[0] === prefix;
    if (atStart && !allowStart) continue;
    const end = match.index + match[0].length;
    if (prefix === "[Image ") {
      let lineEnd = end;
      while (lineEnd < body.length && body[lineEnd] !== "\r" && body[lineEnd] !== "\n") lineEnd++;
      if (!isImageTrailerLine(body.slice(end - prefix.length, lineEnd))) continue;
    } else if (atStart && (prefix === "<console_output>" || prefix === "Script error:")) {
      if (end < body.length && body[end] !== "\n" && !body.startsWith("\r\n", end)) continue;
    }
    return match.index;
  }
  return -1;
}

const CONSOLE_TAG_LINE_RE = /(?:^|\r?\n)(<\/?console_output>)(?=\r?\n|$)/g;
const HOST_ERROR_LINE_GLOBAL_RE =
  /(?:^|\r?\n)([ \t]*(?:Caused by:[ \t]*|Script[ \t]+)?(?:[A-Za-z_][\w.]*)?(?:Error|Exception):[ \t]*(?:[^\s][^\r\n]*|(?:[ \t]*\r?\n)+[ \t]*[^\s][^\r\n]*))/gi;

/**
 * Collect `<console_output>` / `</console_output>` line transitions in one O(N) pass so
 * marker validation can check console-block nesting in O(M) without rescanning `body`.
 */
function collectConsoleTagEvents(body: string): Array<{ pos: number; open: boolean }> {
  if (!body.includes("<console_output>")) return [];
  const events: Array<{ pos: number; open: boolean }> = [];
  for (const m of body.matchAll(CONSOLE_TAG_LINE_RE)) {
    events.push({ pos: m.index, open: m[1] === "<console_output>" });
  }
  return events;
}

interface TransformedCodemodeBody {
  readonly mainFragments: RenderFragment[];
  readonly trailer: string;
  readonly unwrappedBlocks: number;
  readonly distilledReady: boolean;
  readonly hasPendingSpill: boolean;
}

const CODEMODE_MARKER_RE = /(?:^|(?<=\n))==> text ([1-9]\d*)\/([1-9]\d*) <==(?=\r?\n|$)/g;
const CODEMODE_ANY_MARKER_RE = /(?:^|(?<=\n))==> text \d+\/\d+ <==(?=\r?\n|$)/;

interface ValidatedRunMarkers {
  readonly matches: RegExpMatchArray[];
  readonly firstIdx: number;
  readonly total: number;
}

/**
 * Validate `==> text k/N <==` markers inside a single text body in O(N + M):
 * - Pi 1.7.0 emits numbered markers only when `N >= 2` (never `1/1`), in strictly consecutive order.
 * - No host trailer (`<console_output>`, `Script error:`, etc.) may precede the first marker.
 * - No marker may sit inside an open `<console_output>` block (whether closed later or unterminated to EOF).
 */
function extractValidatedRunMarkers(body: string): ValidatedRunMarkers | null {
  const rawMatches = [...body.matchAll(CODEMODE_MARKER_RE)];
  if (rawMatches.length === 0) return null;
  const firstPos = rawMatches[0].index ?? 0;
  const total = Number.parseInt(rawMatches[0][2], 10);
  const firstIdx = Number.parseInt(rawMatches[0][1], 10);
  // Pi 1.7.0 always places the first `==> text k/N <==` marker at offset 0 of the body (never after prose or a trailer).
  if (
    firstPos !== 0 ||
    !Number.isFinite(total) ||
    total < 2 ||
    firstIdx < 1 ||
    firstIdx + rawMatches.length - 1 > total
  ) {
    return null;
  }
  const consoleEvents = collectConsoleTagEvents(body);
  let evIdx = 0;
  let consoleOpen = false;
  for (let i = 0; i < rawMatches.length; i++) {
    const pos = rawMatches[i].index ?? 0;
    while (evIdx < consoleEvents.length && consoleEvents[evIdx].pos < pos) {
      consoleOpen = consoleEvents[evIdx].open;
      evIdx++;
    }
    if (consoleOpen) return null;
    if (i > 0) {
      const idxVal = Number.parseInt(rawMatches[i][1], 10);
      const totVal = Number.parseInt(rawMatches[i][2], 10);
      if (totVal !== total || idxVal !== firstIdx + i) return null;
    }
  }
  return { matches: rawMatches, firstIdx, total };
}

/**
 * Verify that contiguous text runs split across non-text (image) blocks collectively carry a
 * complete, consecutive Pi `==> text 1/N .. N/N <==` (`N >= 2`) sequence before enabling
 * per-run partial marker matching. Rejects lone literal `2/2` markers preceded by an image.
 */
export function hasCompleteMarkerSequenceAcrossRuns(runs: readonly string[]): boolean {
  let sharedTotal = -1;
  let expectedNext = 1;
  for (let i = 0; i < runs.length; i++) {
    let body = runs[i];
    if (i === 0) {
      const hm = HEADER_RE.exec(body);
      if (hm) body = body.slice(hm[1].length);
    }
    if (!body.includes("==> text ")) continue;
    const validated = extractValidatedRunMarkers(body);
    if (!validated) return false;
    if (sharedTotal === -1) {
      sharedTotal = validated.total;
    } else if (validated.total !== sharedTotal) {
      return false;
    }
    if (validated.firstIdx !== expectedNext) return false;
    expectedNext += validated.matches.length;
  }
  return sharedTotal >= 2 && expectedNext === sharedTotal + 1;
}

function transformCodemodeBody(
  body: string,
  shellCfg: EmbeddedShellConfig,
  allowPartialMarkerSequence = false,
): TransformedCodemodeBody {
  // Resolve host `==> text M/N <==` chunk markers BEFORE extracting any trailing `<console_output>` / `Script error:`
  // so a trailer-like line inside a non-final plain-text chunk can never hide later markers and split the chunk.
  const validated = extractValidatedRunMarkers(body);
  const matches =
    validated &&
    (allowPartialMarkerSequence ||
      (validated.firstIdx === 1 && validated.matches.length === validated.total))
      ? validated.matches
      : [];

  let mainBody = body;
  let trailer = "";
  if (matches.length === 0) {
    // If `body` contains literal/rejected `==> text M/N <==` transcript lines, keep the whole run
    // verbatim rather than falling through to raw JSON or explicit-shell distillation.
    if (CODEMODE_ANY_MARKER_RE.test(body)) {
      return {
        mainFragments: [body],
        trailer: "",
        unwrappedBlocks: 0,
        distilledReady: false,
        hasPendingSpill: false,
      };
    }
    const trailerStart = findTrailerStart(mainBody, true);
    if (trailerStart !== -1) {
      trailer = mainBody.slice(trailerStart);
      mainBody = mainBody.slice(0, trailerStart);
    }
    const res = unwrapJsonBlock(mainBody, shellCfg);
    return {
      mainFragments: res.fragments,
      trailer,
      unwrappedBlocks: res.unwrapped ? 1 : 0,
      distilledReady: res.distilledReady,
      hasPendingSpill: res.hasPendingSpill,
    };
  }

  // Only extract a host trailer when it occurs inside the FINAL chunk (after the last `==> text M/N <==` marker).
  const lastMarker = matches[matches.length - 1];
  const lastContentStart = (lastMarker.index ?? 0) + lastMarker[0].length;
  const trailerStart = findTrailerStart(body.slice(lastContentStart), false);
  if (trailerStart !== -1) {
    const absIdx = lastContentStart + trailerStart;
    trailer = body.slice(absIdx);
    mainBody = body.slice(0, absIdx);
  }

  const mainFragments: RenderFragment[] = [];
  let unwrappedBlocks = 0;
  let distilledReady = false;
  let hasPendingSpill = false;

  const leading = mainBody.slice(0, matches[0].index);
  if (leading.length > 0) mainFragments.push(leading);

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const start = (m.index ?? 0) + m[0].length;
    const isLast = i + 1 === matches.length;
    const end = !isLast ? (matches[i + 1].index ?? mainBody.length) : mainBody.length;
    const afterMarker = mainBody.slice(start, end);
    const leadSep = afterMarker.startsWith("\r\n")
      ? "\r\n"
      : afterMarker.startsWith("\n")
        ? "\n"
        : "";
    const rawSlice = leadSep.length > 0 ? afterMarker.slice(leadSep.length) : afterMarker;
    // Strip only the inter-chunk separator matching `leadSep` so a bare trailing `\r` inside a chunk
    // before Pi's LF chunk delimiter (`literal\r\n==> text 2/2 <==`) is never lost on reconstruction.
    const trailSep = isLast
      ? ""
      : leadSep === "\r\n" && rawSlice.endsWith("\r\n")
        ? "\r\n"
        : rawSlice.endsWith("\n")
          ? "\n"
          : "";
    const rawChunk = trailSep.length > 0 ? rawSlice.slice(0, -trailSep.length) : rawSlice;
    const res = unwrapJsonBlock(rawChunk, shellCfg);
    if (res.unwrapped) unwrappedBlocks++;
    if (res.distilledReady) distilledReady = true;
    if (res.hasPendingSpill) hasPendingSpill = true;
    mainFragments.push(`${m[0]}${leadSep}`, ...res.fragments);
    if (trailSep.length > 0) mainFragments.push(trailSep);
  }

  return {
    mainFragments,
    trailer,
    unwrappedBlocks,
    distilledReady,
    hasPendingSpill,
  };
}

const CODEMODE_OPTIONS_PREFIX = "// @options:";

/**
 * Extract `max_output_tokens` (including 0) from a `codemode` script's first-line `// @options: {...}`
 * matching Pi 1.7.0's `parseCodemodeSource` verbatim (exact `"// @options:"` prefix, embedded CR preserved,
 * non-empty trailing source, and validated fields).
 */
export function parseCallerMaxOutputTokens(code: string | undefined): number | undefined {
  if (!code || code.trim() === "") return undefined;
  const nlIdx = code.indexOf("\n");
  const rawFirst = (nlIdx === -1 ? code : code.slice(0, nlIdx)).replace(/\r$/, "");
  const trimmed = rawFirst.trimStart();
  if (!trimmed.startsWith(CODEMODE_OPTIONS_PREFIX)) return undefined;
  const rest = nlIdx === -1 ? "" : code.slice(nlIdx);
  if (rest.trim() === "") return undefined;
  const directive = trimmed.slice(CODEMODE_OPTIONS_PREFIX.length).trim();
  if (directive === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(directive);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const fields = parsed as Record<string, unknown>;
    for (const key of Object.keys(fields)) {
      if (key !== "max_output_tokens" && key !== "timeout_ms") return undefined;
    }
    const timeoutMs = fields.timeout_ms;
    if (
      timeoutMs !== undefined &&
      (typeof timeoutMs !== "number" ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs <= 0 ||
        timeoutMs > 2_147_483_647)
    ) {
      return undefined;
    }
    const val = fields.max_output_tokens;
    if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) {
      return val;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const TRAILING_HOST_NOTICE_RE =
  /^\[(?:Full output:|Could not save the full output:|Image saved|Saved image|Image \([^\r\n]+ could not be saved:)[^\r\n]*\]$/i;
const TRUNCATION_MARKER_EXACT_RE = /^…(?:(\d+)\s+tokens\s+)?[^…\r\n]*truncated…$/;

function tokenEstimateMatchesUtf16Len(utf16Len: number, expectedTokens: number): boolean {
  return expectedTokens === Math.ceil(utf16Len / 4);
}

function countLineSegments(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

/**
 * Verify that the visible preview content after Pi's `Warning: truncated output` banner actually
 * derives from `fullRaw` (strictly O(N) via precomputed LCP/LCS, preserving payload leading/trailing
 * CR/LF bytes, validating Pi's UTF-16 token/line counts and omitted-token count, and scanning every
 * ellipsis position so adjacent literal `…truncated` text never shadows the host delimiter), and
 * return the host-added trailing notice lines on a match.
 */
function matchPreviewAgainstFullRaw(body: string, fullRaw: string): string | null {
  if (!body.startsWith("Warning: truncated output")) return null;
  let start = 0;
  let expectedOrigTokens: number | null = null;
  let expectedLines: number | null = null;

  const firstNl = body.indexOf("\n");
  if (firstNl === -1) return null;
  const bannerIsCrlf = firstNl > 0 && body[firstNl - 1] === "\r";
  const line1 = body.slice(0, bannerIsCrlf ? firstNl - 1 : firstNl);
  const origTokM = /\(original token count:\s*(\d+)\)/i.exec(line1);
  if (origTokM) expectedOrigTokens = Number.parseInt(origTokM[1], 10);
  start = firstNl + 1;

  if (body.startsWith("Total output lines:", start)) {
    const secondNl = body.indexOf("\n", start);
    if (secondNl === -1) return null;
    const line2 = body.slice(
      start,
      secondNl > start && body[secondNl - 1] === "\r" ? secondNl - 1 : secondNl,
    );
    const linesM = /^Total output lines:\s*(\d+)$/i.exec(line2);
    if (linesM) expectedLines = Number.parseInt(linesM[1], 10);
    start = secondNl + 1;
  }

  // Consume at most one blank separator line matching the banner's own EOL (preserve payload leading CR/LF).
  if (bannerIsCrlf && body[start] === "\r" && body[start + 1] === "\n") start += 2;
  else if (!bannerIsCrlf && body[start] === "\n") start += 1;

  // Strip trailing host notices (`[Full output: ...]`, `[Image saved: ...]`) in strictly O(N) reverse scan,
  // matching the notice separator's own EOL so any payload-final `\r` or `\n` stays intact.
  let end = body.length;
  let strippedNotice = false;
  let noticeSepIsCrlf = false;
  const collectedNotices: string[] = [];
  while (end > start) {
    let probeEnd = end;
    if (!strippedNotice) {
      while (probeEnd > start && (body[probeEnd - 1] === "\n" || body[probeEnd - 1] === "\r")) {
        probeEnd--;
      }
    }
    const prevNl = body.lastIndexOf("\n", probeEnd - 1);
    const lineStart = prevNl < start ? start : prevNl + 1;
    const lineText = body.slice(lineStart, probeEnd);
    if (!TRAILING_HOST_NOTICE_RE.test(lineText)) break;
    collectedNotices.push(lineText.trim());
    strippedNotice = true;
    end = lineStart;
    if (end > start && body[end - 1] === "\n") {
      end--;
      if (end > start && body[end - 1] === "\r") {
        end--;
        noticeSepIsCrlf = true;
      } else {
        noticeSepIsCrlf = false;
      }
    }
  }
  if (strippedNotice) {
    // Pi inserts `\n\n` (or `\r\n\r\n`) before the notice block; consume at most one matching blank line.
    if (noticeSepIsCrlf) {
      if (end >= start + 2 && body[end - 2] === "\r" && body[end - 1] === "\n") end -= 2;
    } else if (end > start && body[end - 1] === "\n") {
      end -= 1;
    }
  }
  const trailingNotices = collectedNotices.reverse().join("\n");

  if (
    expectedOrigTokens !== null &&
    !tokenEstimateMatchesUtf16Len(fullRaw.length, expectedOrigTokens)
  ) {
    return null;
  }
  if (expectedLines !== null && countLineSegments(fullRaw) !== expectedLines) {
    return null;
  }

  const stripped = body.slice(start, end);
  if (stripped.length === 0) return null;

  // Precompute longest common prefix & suffix lengths ONCE in O(N) so every candidate marker checks in O(1).
  const minLen = Math.min(stripped.length, fullRaw.length);
  let lcp = 0;
  while (lcp < minLen && stripped.charCodeAt(lcp) === fullRaw.charCodeAt(lcp)) lcp++;
  let lcs = 0;
  while (
    lcs < minLen &&
    stripped.charCodeAt(stripped.length - 1 - lcs) === fullRaw.charCodeAt(fullRaw.length - 1 - lcs)
  ) {
    lcs++;
  }

  // Scan every `…` occurrence (without skipping past the closing `…`) so adjacent literal `…truncated`
  // at the head cut cannot shadow the immediately following host `…N tokens truncated…` delimiter.
  let openEllipsis = stripped.indexOf("…");
  while (openEllipsis !== -1) {
    const closeEllipsis = stripped.indexOf("…", openEllipsis + 1);
    if (closeEllipsis === -1) break;
    const markerLen = closeEllipsis - openEllipsis + 1;
    if (markerLen <= 64) {
      const m = TRUNCATION_MARKER_EXACT_RE.exec(stripped.slice(openEllipsis, closeEllipsis + 1));
      if (m) {
        const headLen = openEllipsis;
        const tailLen = stripped.length - (closeEllipsis + 1);
        if (
          (headLen > 0 || tailLen > 0) &&
          headLen <= lcp &&
          tailLen <= lcs &&
          headLen + tailLen <= fullRaw.length
        ) {
          if (m[1] === undefined) return trailingNotices;
          const expectedOmitted = Number.parseInt(m[1], 10);
          const removedRaw = fullRaw.length - headLen - tailLen;
          // Pi's `truncateOutput` computes `removed = combined.length - headChars - tailChars` before
          // surrogate-safe `sliceHead`/`sliceTail` may back off by 1 UTF-16 unit at a split surrogate pair.
          const headAtSurrogate =
            headLen + 1 < fullRaw.length &&
            fullRaw.charCodeAt(headLen) >= 0xd800 &&
            fullRaw.charCodeAt(headLen) <= 0xdbff &&
            fullRaw.charCodeAt(headLen + 1) >= 0xdc00 &&
            fullRaw.charCodeAt(headLen + 1) <= 0xdfff;
          const tailCut = fullRaw.length - tailLen;
          const tailAtSurrogate =
            tailCut >= 2 &&
            fullRaw.charCodeAt(tailCut - 2) >= 0xd800 &&
            fullRaw.charCodeAt(tailCut - 2) <= 0xdbff &&
            fullRaw.charCodeAt(tailCut - 1) >= 0xdc00 &&
            fullRaw.charCodeAt(tailCut - 1) <= 0xdfff;
          const minRemoved = Math.max(
            0,
            removedRaw - (headAtSurrogate ? 1 : 0) - (tailAtSurrogate ? 1 : 0),
          );
          if (
            expectedOmitted >= Math.ceil(minRemoved / 4) &&
            expectedOmitted <= Math.ceil(removedRaw / 4)
          ) {
            return trailingNotices;
          }
        }
      }
    }
    openEllipsis = closeEllipsis;
  }

  return fullRaw.includes(stripped) ? trailingNotices : null;
}

/**
 * Unwrap known-contract JSON-stringified multiline tool envelopes (`Promise.allSettled`,
 * Hashline `read`/`grep`, Pi `bash`/`powershell`, plain multiline strings) inside Pi `codemode`
 * text outputs into clean raw-text blocks, leaving arbitrary custom JSON objects verbatim.
 * For spill recovery, deliver the complete candidate if it fits both budgets or keep Pi's preview.
 */
export function distillCodemodeOutput(
  rawText: string,
  options: CodemodeDistillOptions = {},
): CodemodeDistillResult {
  const originalChars = rawText.length;
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;

  const headerMatch = HEADER_RE.exec(rawText);
  const header = headerMatch ? headerMatch[1] : "";
  const body = headerMatch ? rawText.slice(header.length) : rawText;
  const spillBatch = options.spillBatch ?? createSpillBatch("codemode-shell", options.spillDir);
  const shellCfg: EmbeddedShellConfig = {
    maxDiffChars: options.maxDiffChars,
    maxGrepChars: options.maxGrepChars,
    maxLineChars: options.maxLineChars,
    spillDir: options.spillDir,
    skipShellDistill: options.skipShellDistill,
  };

  const unchanged = (): CodemodeDistillResult => ({
    text: rawText,
    changed: false,
    originalChars,
    distilledChars: originalChars,
    unwrappedBlocks: 0,
    recoveredTruncation: false,
    stages: [],
  });

  const leadingBodyNl = body.startsWith("\r\n") ? "\r\n" : body.startsWith("\n") ? "\n" : "";
  const trimmedTruncBody = leadingBodyNl ? body.slice(leadingBodyNl.length) : body;
  if (options.fullOutputPath && trimmedTruncBody.startsWith("Warning: truncated output")) {
    const fullRaw = readBoundedSpillFile(options.fullOutputPath, MAX_SPILL_READ_BYTES);
    const trailingNotices =
      fullRaw !== null ? matchPreviewAgainstFullRaw(trimmedTruncBody, fullRaw) : null;
    if (fullRaw !== null && trailingNotices !== null) {
      const transformed = transformCodemodeBody(fullRaw, shellCfg);
      if (
        transformed.unwrappedBlocks > 0 ||
        transformed.distilledReady ||
        transformed.hasPendingSpill
      ) {
        const suffix = trailingNotices ? `\n\n${trailingNotices}` : "";
        const hostErrLines = [...trimmedTruncBody.matchAll(HOST_ERROR_LINE_GLOBAL_RE)].map(
          (m) => m[1],
        );

        const tryCommitRecovery = (batch: SpillBatch | null): CodemodeDistillResult | null => {
          const mat = materializeFragments(transformed.mainFragments, batch);
          const distilledShell = transformed.distilledReady || mat.anySpillStaged;
          if (transformed.unwrappedBlocks === 0 && !distilledShell) {
            batch?.rollback();
            return null;
          }

          const candidate = `${header}${leadingBodyNl}${mat.text}${transformed.trailer}${suffix}`;
          const fitsCallerTokens =
            options.callerMaxOutputTokens === undefined ||
            estimateUpperBoundTokens(candidate) <= options.callerMaxOutputTokens;
          if (candidate.length > maxOutputChars || !fitsCallerTokens || candidate === rawText) {
            batch?.rollback();
            return unchanged();
          }

          // Embedded shell folding can change a complete error line that Pi's preview already shows.
          const normalizedCandidate = candidate.replace(/\r\n/g, "\n");
          const lostVisibleHostError = hostErrLines.some(
            (errLine) => !normalizedCandidate.includes(errLine.replace(/\r\n/g, "\n").trim()),
          );
          if (lostVisibleHostError) {
            batch?.rollback();
            return null;
          }

          if (batch && mat.anySpillStaged && !batch.commit()) {
            return null;
          }

          const stages = ["codemode_spill_recover"];
          if (transformed.unwrappedBlocks > 0) stages.push("codemode_raw_unwrap");
          if (distilledShell) stages.push("codemode_shell_distill");
          return {
            text: candidate,
            changed: true,
            originalChars,
            distilledChars: candidate.length,
            unwrappedBlocks: transformed.unwrappedBlocks,
            recoveredTruncation: true,
            stages,
          };
        };

        const primary = tryCommitRecovery(spillBatch);
        if (primary) return primary;
        // Retry without lossy shell folding when the backup write fails or folding changes visible errors.
        if (
          transformed.hasPendingSpill &&
          (transformed.unwrappedBlocks > 0 || transformed.distilledReady)
        ) {
          const fallback = tryCommitRecovery(null);
          if (fallback) return fallback;
        }
      }
    }

    return unchanged();
  }

  const transformed = transformCodemodeBody(
    body,
    shellCfg,
    Boolean(options.allowPartialMarkerSequence),
  );

  const tryCommitNormal = (batch: SpillBatch | null): CodemodeDistillResult | null => {
    const mat = materializeFragments(transformed.mainFragments, batch);
    const distilledShell = transformed.distilledReady || mat.anySpillStaged;
    const stages: string[] = [];
    if (transformed.unwrappedBlocks > 0) stages.push("codemode_raw_unwrap");
    if (distilledShell) stages.push("codemode_shell_distill");

    const candidate = `${header}${mat.text}${transformed.trailer}`;
    if (stages.length === 0 || candidate === rawText || candidate.length > originalChars) {
      batch?.rollback();
      return null;
    }

    if (batch && mat.anySpillStaged && !batch.commit()) {
      return null;
    }

    return {
      text: candidate,
      changed: true,
      originalChars,
      distilledChars: candidate.length,
      unwrappedBlocks: transformed.unwrappedBlocks,
      recoveredTruncation: false,
      stages,
    };
  };

  const primary = tryCommitNormal(spillBatch);
  if (primary) return primary;
  if (
    transformed.hasPendingSpill &&
    (transformed.unwrappedBlocks > 0 || transformed.distilledReady)
  ) {
    const fallback = tryCommitNormal(null);
    if (fallback) return fallback;
  }

  return unchanged();
}
