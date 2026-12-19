/**
 * The plugin's single result protocol.
 *
 * Presentation and script output share the outcome of one execution. The
 * model gets a compact receipt, rows or both. Details keep the information
 * needed to render and replay it. Reads and searches supply their own data
 * from source rows; mutations project the settled command and commit facts.
 *
 * Throw sites classify failures as `HashlineError` (core/errors.ts); a failure
 * beneath the failing step becomes structured `cause`, never part of `message`.
 *
 * @module pi-hashline-edit/pi
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { CR_HINT } from "./anchor-format.ts";
import { AnchorMismatchError } from "./failure-context.ts";
import { Value } from "typebox/value";
import {
  errorMessage,
  errnoCode,
  filesystemErrorCode,
  HashlineError,
  pathError,
} from "../core/errors.ts";
import { ERROR_DEFINITIONS, type ErrorCode } from "../core/report-facts.ts";
import { boundedText, causeOf } from "./report-cause.ts";
import { leadingEntriesWithin, MAX_UNNARROWED_SCAN_BYTES, type OutputBudgets } from "./budgets.ts";
import { cancellationError } from "./error-text.ts";
import { serializeAbsolutePath } from "./path.ts";
import {
  BOUNDED_LISTS,
  MODEL_OMITTED_FIELDS,
  OUTCOME_NEXT,
  PUBLICATION_NEXT,
  REPORT_SCHEMA,
  WIRE_REPORT_SCHEMA,
  type FailureReport,
  type OutcomeVariant,
  type ModelOmittedField,
  type Report,
  type ReportTool,
  type SuccessOutcome,
  type SuccessReport,
} from "./report-schema.ts";

/** Every result's details carry its report for the TUI; Pi does not send details to the model. */
export interface ReportDetails<TReport extends Report = Report> {
  readonly report: TReport;
  /** Zero-based position of the tool-owned receipt in the content blocks. */
  readonly reportBlockIndex?: number;
}

type Content = AgentToolResult<unknown>["content"];

/** What a report's text states: the originating call supplies its tool and path. */
export type ReportText<R extends Report = Report> = R extends unknown
  ? Omit<R, ModelOmittedField>
  : never;

/** The fields a report states, in schema order; both renderers list them in this order. */
export function reportEntries(report: ReportText): [string, unknown][] {
  return Object.keys(REPORT_SCHEMA.properties).flatMap<[string, unknown]>((key) => {
    // Reports are plain objects; the keys come from the same schema they follow.
    const value = (report as Record<string, unknown>)[key];
    return value === undefined ? [] : [[key, value]];
  });
}

/** The fields a report's text states, in schema order: a result never repeats its call's tool and path. */
function statedFields(report: ReportText): Record<string, unknown> {
  return Object.fromEntries(
    reportEntries(report).filter(([key]) => !MODEL_OMITTED_FIELDS.has(key as ModelOmittedField)),
  );
}

/** Historical receipts were indented. Match their exact encoding only during replay. */
export function renderReport(report: ReportText, legacy = false): string {
  const fields = statedFields(report);
  if (!legacy && fields.matches === 0 && fields.files === 0 && Object.keys(fields).length === 2)
    return "0 matches";
  return JSON.stringify(fields, null, legacy ? 2 : undefined);
}

function checkWireReport(value: unknown): Report | undefined {
  // Report retains the checked variants that TypeBox cannot infer from the assembled union.
  return Value.Check(WIRE_REPORT_SCHEMA, value) ? (value as Report) : undefined;
}

/** Only text reports may omit their tool; the originating call supplies it. */
function decodeReport(text: string, contextTool: ReportTool): Report | undefined {
  if (!text.startsWith("{")) return undefined;
  try {
    // A successful JSON parse starting with '{' produces an object.
    const value = JSON.parse(text) as Record<string, unknown>;
    const hasTool = "tool" in value;
    if (hasTool && value.tool !== contextTool) return undefined;
    return checkWireReport(hasTool ? value : { tool: contextTool, ...value });
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError || error instanceof TypeError)
      return undefined;
    throw error;
  }
}

/**
 * The report a result's details carry, checked once against the wire schema: details also
 * come from saved sessions and other extensions' result hooks, so their shape is unknown.
 */
export function detailsReport(details: unknown, contextTool: ReportTool): Report | undefined {
  const report: unknown =
    typeof details === "object" && details !== null ? Reflect.get(details, "report") : undefined;
  try {
    // Hooks can introduce cycles; reject non-JSON reports before recursive schema validation.
    JSON.stringify(report);
    const checked = report === undefined ? undefined : checkWireReport(report);
    return checked?.tool === contextTool ? checked : undefined;
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return undefined;
    throw error;
  }
}

/** A standalone diagnostic can survive without details. Multiple blocks may include command output. */
export function reportOf(
  result: { readonly content: Content; readonly details?: unknown },
  tool: ReportTool,
): Report | undefined {
  const report = detailsReport(result.details, tool);
  if (report) return report;
  const [only] = result.content;
  return result.content.length === 1 && only.type === "text"
    ? decodeReport(only.text, tool)
    : undefined;
}

/**
 * The recovery a successful result's facts call for: the rule of the first fact present in
 * OUTCOME_NEXT order, in the producer's selected alternative when that rule names it. The value
 * the rule excepts calls for none, and no later rule applies.
 */
function outcomeNext(report: Report, variant: OutcomeVariant | undefined): string | undefined {
  const rule = OUTCOME_NEXT.find(([fact]) => report[fact] !== undefined);
  if (!rule || report[rule[0]] === rule[2]) return undefined;
  const next = rule[1];
  return typeof next === "object" ? ((variant && next[variant]) ?? next.default) : next;
}

/**
 * The facts every report states as producers gave them, made fit for output: resolved paths
 * spelled as headers spell paths, then each bounded list cut to whole entries within the
 * diagnostic block, counting what it omits.
 */
function boundFacts<R extends Partial<Report>>(report: R, budget: OutputBudgets): R {
  const bounded: Record<string, unknown> = report.missing
    ? { ...report, missing: report.missing.map(serializeAbsolutePath) }
    : { ...report };
  for (const [list, omittedField] of BOUNDED_LISTS) {
    // BOUNDED_LISTS names only array fields of the report.
    const entries = bounded[list] as readonly unknown[] | undefined;
    if (!entries) continue;
    const kept = leadingEntriesWithin(entries, budget.blockBytes);
    if (kept.length === entries.length) continue;
    bounded[list] = kept;
    bounded[omittedField] = entries.length - kept.length;
  }
  // Only bounded lists and their omitted counts changed, and both are report fields.
  return bounded as R;
}

/** Label command data without changing the receipt, reordering attachments or touching Bash's result. */
function commandPayload(payload: Content): Content {
  const [first, ...rest] = payload;
  if (!first) return [];
  const label = "Command output:";
  return first.type === "text"
    ? [{ ...first, text: label + "\n" + first.text }, ...rest]
    : [{ type: "text", text: label }, ...payload];
}

function withCRHint(next: string | undefined, displayedCR: boolean): string | undefined {
  return displayedCR ? (next ? next + " " + CR_HINT : CR_HINT) : next;
}

/** Suppress facts already visible in the payload or originating call. */
export function reportResult<TDetails extends object | undefined>(
  outcome: SuccessOutcome,
  payload: Content,
  budget: OutputBudgets,
  {
    details,
    variant,
    inlineStatus,
    displayedCR = false,
  }: {
    readonly details?: TDetails;
    readonly variant?: OutcomeVariant;
    readonly inlineStatus?: boolean;
    readonly displayedCR?: boolean;
  } = {},
): AgentToolResult<TDetails & ReportDetails<SuccessReport>> {
  const bounded = boundFacts(outcome, budget);
  const command = bounded.then_run;
  // reportEntries copies the stated fields of the report, so the copy keeps its shape.
  const complete = Object.fromEntries(reportEntries(bounded)) as SuccessReport;
  if (bounded.callShowsNextOffset) delete complete.nextOffset;
  if (bounded.payloadShowsCounts) {
    delete complete.matches;
    delete complete.files;
  }
  if (command) complete.then_run = { status: command.status };
  const next = withCRHint(outcomeNext(complete, variant), displayedCR);
  if (next !== undefined) complete.next = next;
  const mutation = complete.publication !== undefined;
  const receipt =
    !inlineStatus &&
    (payload.length === 0 ||
      // Set.has only tests membership, so any report key may be looked up.
      reportEntries(complete).some(([key]) => !MODEL_OMITTED_FIELDS.has(key as ModelOmittedField)))
      ? { type: "text" as const, text: renderReport(complete) }
      : undefined;
  const content = !receipt
    ? payload
    : mutation
      ? [receipt, ...commandPayload(payload)]
      : [...payload, receipt];
  return {
    content,
    details: {
      ...details,
      report: complete,
      ...(receipt ? { reportBlockIndex: mutation ? 0 : payload.length } : {}),
      // The spread keeps the caller's details and adds the ReportDetails fields.
    } as TDetails & ReportDetails<SuccessReport>,
    // Only the settled schema fields go to scripts. "next" is a display instruction.
    ...(mutation
      ? {
          structuredContent: statedFields(bounded) as NonNullable<
            AgentToolResult<unknown>["structuredContent"]
          >,
        }
      : {}),
  };
}

/** Copy only bounded evidence. Never infer raw rows from the model's rendered anchors. */
function failureResult(
  report: FailureReport,
  error: unknown,
): AgentToolResult<ReportDetails<FailureReport>> {
  // reportEntries copies the stated fields of the report, so the copy keeps its shape.
  const complete = Object.fromEntries(reportEntries(report)) as FailureReport;
  const script = statedFields(complete);
  delete script.next;
  if (error instanceof AnchorMismatchError && complete.error === "ANCHOR_MISMATCH") {
    delete script.omittedFailures;
    delete script.candidateNeighborhoods;
    delete script.omittedNeighborhoodRows;
    Object.assign(script, error.recovery);
  }
  if (complete.scanLimit !== undefined) script.scanLimit = MAX_UNNARROWED_SCAN_BYTES;
  return {
    content: [{ type: "text", text: renderReport(complete) }],
    details: { report: complete },
    // Field selection above drops the static schema type, but all values come from JSON facts.
    structuredContent: script as NonNullable<AgentToolResult<unknown>["structuredContent"]>,
    isError: true,
  };
}

/** Where a failure happened, as the caller knows it. */
export interface FailureContext {
  /** The path or paths the call names, as supplied. */
  readonly path?: string | readonly string[];
  readonly signal: AbortSignal;
  readonly budget: OutputBudgets;
}

/** What a mutation tool states about its failure beside the classified error. */
type MutationFailureFacts = Pick<FailureReport, "publication" | "then_run" | "progressError">;

function classify(error: unknown, signal: AbortSignal): HashlineError {
  if (error instanceof HashlineError) return error;
  // Pi's native tools and Node report cancellation with their own errors.
  if (signal.aborted) return cancellationError();
  const path = pathError(error);
  if (path) return path;
  const code: ErrorCode = filesystemErrorCode(error) ?? "UNCLASSIFIED";
  const cause = error instanceof Error ? error.cause : undefined;
  const diagnostic = errorMessage(error);
  const errno = errnoCode(error);
  const message = errno && !diagnostic.includes(errno) ? `${errno}: ${diagnostic}` : diagnostic;
  return new HashlineError(code, message, { cause });
}

/** The recovery of a failure: publication first, then the throw site's alternative or the code's default. */
function failureNext(
  failure: HashlineError | undefined,
  publication: Report["publication"],
): string | undefined {
  if (publication === "PUBLISHED" || publication === "UNKNOWN")
    return PUBLICATION_NEXT[publication];
  if (!failure) return undefined;
  // Only some definitions declare next, and failure.next names one of that code's variants.
  const next = (ERROR_DEFINITIONS[failure.errorCode] as { next?: Record<string, string> }).next;
  return next?.[(failure.next as string | undefined) ?? "default"];
}

/** Classify a caught failure, retaining the caller's settled facts if inspection fails. */
export function describeFailure(
  tool: ReportTool,
  error: unknown,
  context: FailureContext,
  facts: MutationFailureFacts = {},
): FailureReport {
  const { budget, signal } = context;
  // The report only reads the path; the cast drops readonly from the caller's list.
  const envelope = { tool, path: context.path as Report["path"] };
  try {
    const failure = classify(error, signal);
    return boundFacts(
      // The constructor ties the facts to the code; the union cannot carry that link.
      {
        ...failure.facts,
        ...envelope,
        ...facts,
        error: failure.errorCode,
        message: boundedText(failure.message, budget.fieldBytes),
        cause: causeOf(failure.cause, budget.fieldBytes),
        next: withCRHint(
          failureNext(failure, facts.publication),
          failure instanceof AnchorMismatchError && failure.displayedCR,
        ),
      } as FailureReport,
      budget,
    );
  } catch {
    // Preserve the original diagnostic and the mutation facts known before inspection failed.
    // UNCLASSIFIED carries no facts beyond the envelope and mutation facts.
    return {
      ...envelope,
      ...facts,
      error: "UNCLASSIFIED",
      message: boundedText(errorMessage(error), budget.fieldBytes),
      next: failureNext(undefined, facts.publication),
    } as FailureReport;
  }
}

/** Run one tool execution, returning any failure as its report. */
export async function runTool<T>(
  tool: ReportTool,
  context: FailureContext,
  run: () => Promise<T>,
  describe: typeof describeFailure = describeFailure,
): Promise<T | AgentToolResult<ReportDetails<FailureReport>>> {
  try {
    return await run();
  } catch (error) {
    return failureResult(describe(tool, error, context), error);
  }
}
