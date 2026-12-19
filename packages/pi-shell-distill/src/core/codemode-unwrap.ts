import {
  type EmbeddedShellConfig,
  materializeFragments,
  type RenderFragment,
  unwrapJsonBlock,
} from "./codemode/contracts.ts";
import {
  CODEMODE_ANY_MARKER_RE,
  CODEMODE_HEADER_RE,
  extractValidatedRunMarkers,
  findTrailerStart,
} from "./codemode/markers.ts";
import { matchPreviewAgainstFullRaw } from "./codemode/preview.ts";
import { createSpillBatch, readBoundedSpillFile, type SpillBatch } from "./spill.ts";
import { isRecord } from "./text.ts";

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
  readonly stages: readonly string[];
}

const DEFAULT_MAX_OUTPUT_CHARS = 38_000;
const MAX_SPILL_READ_BYTES = 2 * 1024 * 1024;

/**
 * Strict UTF-8-byte upper-bound token estimate (1 token per UTF-8 byte) so spill recovery
 * can NEVER exceed a caller's explicit `max_output_tokens`, even on control chars (`\x01`)
 * or rare 3/4-byte CJK/Unicode sequences.
 */
function estimateUpperBoundTokens(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

const HOST_ERROR_LINE_GLOBAL_RE =
  /(?:^|\r?\n)([ \t]*(?:Caused by:[ \t]*|Script[ \t]+)?(?:[A-Za-z_][\w.]*)?(?:Error|Exception):[ \t]*(?:[^\s][^\r\n]*|(?:[ \t]*\r?\n)+[ \t]*[^\s][^\r\n]*))/gi;

interface TransformedBody {
  readonly fragments: readonly RenderFragment[];
  /** Host text after the script's own output, such as its console block or error. */
  readonly trailer: string;
  readonly unwrapped: boolean;
}

function transformCodemodeBody(
  body: string,
  shellCfg: EmbeddedShellConfig,
  allowPartialMarkerSequence = false,
): TransformedBody {
  // Resolve host `==> text M/N <==` chunk markers BEFORE extracting any trailing `<console_output>` / `Script error:`
  // so a trailer-like line inside a non-final plain-text chunk can never hide later markers and split the chunk.
  const validated = extractValidatedRunMarkers(body);
  const isUsable =
    validated &&
    (allowPartialMarkerSequence ||
      (validated.firstIdx === 1 && validated.matches.length === validated.total));
  if (!isUsable) {
    // If `body` contains literal/rejected `==> text M/N <==` transcript lines, keep the whole run
    // verbatim rather than falling through to raw JSON or explicit-shell distillation.
    if (CODEMODE_ANY_MARKER_RE.test(body))
      return { fragments: [body], trailer: "", unwrapped: false };
    const trailerStart = findTrailerStart(body, true);
    const mainEnd = trailerStart === -1 ? body.length : trailerStart;
    return {
      ...unwrapJsonBlock(body.slice(0, mainEnd), shellCfg),
      trailer: body.slice(mainEnd),
    };
  }

  const { matches } = validated;
  let mainBody = body;
  let trailer = "";
  // Only extract a host trailer when it occurs inside the FINAL chunk (after the last `==> text M/N <==` marker).
  const lastMarker = matches[matches.length - 1];
  const lastContentStart = (lastMarker.index ?? 0) + lastMarker[0].length;
  const trailerStart = findTrailerStart(body.slice(lastContentStart), false);
  if (trailerStart !== -1) {
    const absIdx = lastContentStart + trailerStart;
    trailer = body.slice(absIdx);
    mainBody = body.slice(0, absIdx);
  }

  const fragments: RenderFragment[] = [];
  let unwrapped = false;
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
    if (res.unwrapped) unwrapped = true;
    fragments.push(`${m[0]}${leadSep}`, ...res.fragments);
    if (trailSep.length > 0) fragments.push(trailSep);
  }

  return { fragments, trailer, unwrapped };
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
    if (!isRecord(parsed)) return undefined;
    const fields = parsed;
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

/** What a result needs besides its transformed body. */
interface Delivery {
  readonly prefix: string;
  readonly suffix: string;
  readonly stages: readonly string[];
  accepts(candidate: string): boolean;
}

/** Render a transformed body and save the raw shell text it folds, or give null and leave nothing staged. */
function deliver(
  { fragments, trailer, unwrapped }: TransformedBody,
  { prefix, suffix, stages, accepts }: Delivery,
  batch: SpillBatch | null,
): CodemodeDistillResult | null {
  const { text: main, hasDistilledShell } = materializeFragments(fragments, batch);
  const text = `${prefix}${main}${trailer}${suffix}`;
  if (!(unwrapped || hasDistilledShell) || !accepts(text)) {
    batch?.rollback();
    return null;
  }
  if (batch && !batch.commit()) return null;
  return {
    text,
    changed: true,
    stages: [
      ...stages,
      ...(unwrapped ? ["codemode_raw_unwrap"] : []),
      ...(hasDistilledShell ? ["codemode_shell_distill"] : []),
    ],
  };
}

/** The complete error lines that Pi's truncated preview shows, all of which a recovered result must still show. */
function keepsVisibleErrors(preview: string, candidate: string): boolean {
  const normalized = candidate.replace(/\r\n/g, "\n");
  return [...preview.matchAll(HOST_ERROR_LINE_GLOBAL_RE)].every((m) =>
    normalized.includes(m[1].replace(/\r\n/g, "\n").trim()),
  );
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
  const { fullOutputPath, callerMaxOutputTokens } = options;
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const header = CODEMODE_HEADER_RE.exec(rawText)?.[1] ?? "";
  const body = rawText.slice(header.length);
  const shellCfg: EmbeddedShellConfig = {
    maxDiffChars: options.maxDiffChars,
    maxGrepChars: options.maxGrepChars,
    maxLineChars: options.maxLineChars,
    skipShellDistill: options.skipShellDistill,
  };

  let transformed: TransformedBody;
  let delivery: Delivery;
  const leadingNl = /^\r?\n/.exec(body)?.[0] ?? "";
  const preview = body.slice(leadingNl.length);
  if (fullOutputPath && preview.startsWith("Warning: truncated output")) {
    const fullRaw = readBoundedSpillFile(fullOutputPath, MAX_SPILL_READ_BYTES);
    const notices = fullRaw === null ? null : matchPreviewAgainstFullRaw(preview, fullRaw);
    if (fullRaw === null || notices === null) return { text: rawText, changed: false, stages: [] };
    transformed = transformCodemodeBody(fullRaw, shellCfg);
    delivery = {
      prefix: header + leadingNl,
      suffix: notices ? `\n\n${notices}` : "",
      stages: ["codemode_spill_recover"],
      accepts: (candidate) =>
        candidate.length <= maxOutputChars &&
        (callerMaxOutputTokens === undefined ||
          estimateUpperBoundTokens(candidate) <= callerMaxOutputTokens) &&
        keepsVisibleErrors(preview, candidate),
    };
  } else {
    transformed = transformCodemodeBody(body, shellCfg, options.allowPartialMarkerSequence);
    delivery = {
      prefix: header,
      suffix: "",
      stages: [],
      accepts: (candidate) => candidate !== rawText && candidate.length <= rawText.length,
    };
  }

  const spillBatch = options.spillBatch ?? createSpillBatch("codemode-shell");
  return (
    deliver(transformed, delivery, spillBatch) ??
    // Retry without lossy shell folding when the backup write fails or folding changes visible errors.
    deliver(transformed, delivery, null) ?? { text: rawText, changed: false, stages: [] }
  );
}
