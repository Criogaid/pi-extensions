/**
 * Report facts in wire order, the codes that carry them, and their recovery choices.
 * Engines and isolated workers import only the derived types. The host uses the
 * schemas to validate worker replies and build the tool-specific reports.
 */
import { Type, type Static, type TObject, type TProperties, type TSchema } from "typebox";

const count = (description: string) => Type.Integer({ minimum: 1, description });
const opt = Type.Optional;

/** A failure reported beneath the step that failed: our code or Node's errno, its own message, and its causes. */
export const CAUSE_SCHEMA = Type.Cyclic(
  {
    Cause: Type.Object(
      {
        error: opt(Type.String({ description: "Error code of a classified cause." })),
        code: opt(Type.String({ description: "Node errno code, such as EACCES." })),
        message: Type.String(),
        cause: opt(Type.Ref("Cause")),
      },
      { additionalProperties: false },
    ),
  },
  "Cause",
);
export type Cause = Static<typeof CAUSE_SCHEMA>;

export const FRESHNESS_SCHEMA = Type.Union([
  Type.Literal("unchanged"),
  Type.Literal("changed"),
  Type.Literal("missing"),
  Type.Literal("unknown"),
]);

export const EXIT_STATUS_SCHEMA = Type.Union([Type.Literal("succeeded"), Type.Literal("failed")]);
/** A then_run command's final status; `skipped` never started, `cancelled` may have. */
export const COMMAND_STATUS_SCHEMA = Type.Union([
  ...EXIT_STATUS_SCHEMA.anyOf,
  Type.Literal("timeout"),
  Type.Literal("cancelled"),
  Type.Literal("skipped"),
]);

/** One cited anchor's failure with the facts its result carries. */
function anchorFailureSchema<Result extends string, Facts extends TProperties>(
  result: Result,
  facts: Facts,
) {
  return Type.Object(
    {
      field: Type.String(),
      action: Type.String(),
      cited: Type.String(),
      result: Type.Literal(result),
      ...facts,
    },
    { additionalProperties: false },
  );
}

const NOT_SHOWN_SCHEMA = Type.String({
  description: "Why content (shifted) or observed (unresolved) is absent.",
});

export function anchorFailures<T extends TSchema>(observed: T) {
  return Type.Union([
    anchorFailureSchema("shifted", { candidate: Type.String(), content: Type.String() }),
    anchorFailureSchema("shifted", { candidate: Type.String(), notShown: NOT_SHOWN_SCHEMA }),
    anchorFailureSchema("ambiguous", {
      candidates: Type.Array(Type.String(), { minItems: 2 }),
      omittedCandidates: opt(Type.Integer({ minimum: 1 })),
    }),
    anchorFailureSchema("unresolved", { observed }),
    anchorFailureSchema("unresolved", { notShown: NOT_SHOWN_SCHEMA }),
  ]);
}
const ANCHOR_FAILURE_SCHEMA = anchorFailures(Type.String());
export type AnchorFailureFact = Static<typeof ANCHOR_FAILURE_SCHEMA>;

const ARGUMENT_ISSUE_SCHEMA = Type.Object(
  {
    field: Type.String({
      description: "Path of the field in Pi's prepared arguments; `$` for none.",
    }),
    reason: Type.String({ description: "What is wrong with the value; facts only." }),
    fix: opt(
      Type.String({ description: "How to correct it, when the reason alone does not say." }),
    ),
  },
  { additionalProperties: false },
);
export type ArgumentIssue = Static<typeof ARGUMENT_ISSUE_SCHEMA>;

/**
 * Every fact carries its schema and its audience contract here. Model-visible
 * facts must also state the decision their value changes; TUI-only facts omit it.
 */
type FactAudience = "model" | "tui";
type FactDefinition<T extends TSchema = TSchema, A extends FactAudience = FactAudience> = {
  schema: T;
  audience: A;
} & (A extends "model" ? { decision: string } : { decision?: never });

function modelFact<T extends TSchema, const D extends string>(
  schema: T,
  decision: D extends "" ? never : D,
): FactDefinition<T, "model"> {
  return { schema, audience: "model", decision };
}

function tuiFact<T extends TSchema>(schema: T): FactDefinition<T, "tui"> {
  return { schema, audience: "tui" };
}

/**
 * Every fact a report can carry beside the envelope, in output order: failure
 * facts first, then each tool's outcome, freshness, and the command.
 */
export const FACT_FIELDS = {
  // Argument rejection (argument-error.ts).
  issues: modelFact(
    Type.Array(ARGUMENT_ISSUE_SCHEMA),
    "Correct the reported argument issues before retrying.",
  ),
  omittedIssues: modelFact(
    count("Issues omitted from the byte budget."),
    "Know that the bounded argument report is incomplete.",
  ),
  schemaLimited: modelFact(
    Type.Literal(true, {
      description: "A native diagnostic allowance was reached; more issues may exist.",
    }),
    "Know that native validation may have omitted additional issues.",
  ),
  missing: modelFact(
    Type.Array(Type.String(), {
      description: "Resolved paths that do not exist; shows where a relative path led.",
    }),
    "Correct the missing paths and search them again, or use create mode for a new file.",
  ),
  omittedMissing: modelFact(
    count("Missing paths omitted from the byte budget."),
    "Know that the missing list is incomplete.",
  ),

  // Anchor verification (failure-context.ts).
  failures: modelFact(
    Type.Array(ANCHOR_FAILURE_SCHEMA),
    "Choose a verified anchor or reread before retrying.",
  ),
  omittedFailures: modelFact(
    count("Failures omitted from the byte budget."),
    "Know that anchor evidence is incomplete.",
  ),
  candidateNeighborhoods: modelFact(
    Type.Array(
      Type.Object(
        { lines: Type.String(), rows: Type.Array(Type.String()) },
        { additionalProperties: false },
      ),
      {
        description: "Rows near shifted or ambiguous candidates, excluding rows shown in failures.",
      },
    ),
    "Use nearby rows to confirm a shifted or ambiguous candidate before retrying.",
  ),
  omittedNeighborhoodRows: modelFact(
    count("Neighborhood rows omitted from the byte budget."),
    "Know that candidate context is incomplete.",
  ),

  // Overlap (core/apply.ts, core/replace.ts).
  conflict: modelFact(
    Type.Array(Type.String(), {
      description: "The first conflicting pair of inputs found; more conflicts may exist.",
    }),
    "Merge or separate the conflicting edits or rules before retrying.",
  ),

  // Replacement rules (core/replace.ts).
  unmatched: modelFact(
    Type.Array(Type.String(), { description: "Rules that match nothing." }),
    "Correct the target rules using read or grep before retrying.",
  ),
  omittedUnmatched: modelFact(
    count("Unmatched rules omitted from the byte budget."),
    "Know that the unmatched list is incomplete.",
  ),
  line: modelFact(
    Type.Integer({ minimum: 1, description: "Line where the conflicting match starts." }),
    "Locate the first conflicting match when correcting the request.",
  ),

  // Regex workers (regex-worker.ts).
  timeoutMs: modelFact(
    Type.Integer({ minimum: 1 }),
    "Narrow or simplify the timed-out pattern before retrying.",
  ),
  exitCode: tuiFact(Type.Union([Type.Integer(), Type.Null()])),

  // Read window (tools/read.ts).
  totalLines: modelFact(
    Type.Integer({ minimum: 0, description: "Lines in the file." }),
    "Set offset to a line the file has.",
  ),

  // read outcome; outputLimit below is shared with grep.
  nextOffset: modelFact(Type.Integer({ minimum: 1 }), "Use nextOffset to continue reading."),
  lineTooLong: modelFact(
    Type.String({ description: "Byte limit that prevented the first selected line from fitting." }),
    "Inspect the oversized line with an appropriate tool before editing it.",
  ),

  // grep outcome; matches is also replace's match count.
  matches: modelFact(
    Type.Integer({ minimum: 0 }),
    "Change the pattern or scope when zero; otherwise check the total against the rows shown or the replacements intended.",
  ),
  files: modelFact(
    Type.Integer({ minimum: 0 }),
    "Know how many files matched when the payload does not show every file.",
  ),
  matchLimit: modelFact(
    Type.Integer({ minimum: 1, description: "The match limit that stopped the search." }),
    "Raise the limit when more matches are needed.",
  ),
  scanLimit: modelFact(
    Type.String({
      description:
        "Bytes of files read when every file was a candidate; later files were not searched.",
    }),
    "Narrow the search or add text every match must contain to search the remaining files.",
  ),
  outputLimit: modelFact(
    Type.String({ description: "The output byte budget that cut the result." }),
    "Remove context or narrow the scope to see omitted output.",
  ),
  linePreviewLimit: modelFact(
    Type.Integer({ description: "UTF-16 units kept in a cut line preview." }),
    "Inspect the full line with a tool that supports its encoding before rewriting a partial preview.",
  ),
  invalidUtf8: modelFact(
    Type.Array(Type.String(), {
      description: "Files with invalid UTF-8 shown as plain previews.",
    }),
    "Do not use malformed preview rows as edit anchors.",
  ),
  diagnostics: modelFact(
    Type.String({ description: "Search diagnostics; results cover confirmed matches." }),
    "Treat the result as confirmed matches only; remove the stated cause or narrow the scope to search what was missed.",
  ),
  literalPipe: modelFact(
    Type.Literal(true, {
      description: "A literal pattern contains |, which matches only the | character.",
    }),
    "Separate pattern alternatives or keep the pattern literal.",
  ),

  // Commit-layer observation after publication.
  freshness: modelFact(
    FRESHNESS_SCHEMA,
    "Read the file before further edits when the current content is not known to be unchanged.",
  ),
  freshnessError: modelFact(
    CAUSE_SCHEMA,
    "Use the freshness recovery instruction when the post-commit observation failed.",
  ),

  // The model and TUI report only the follow-up status. Bash owns the command payloads.
  then_run: modelFact(
    Type.Object({ status: COMMAND_STATUS_SCHEMA }, { additionalProperties: false }),
    "Act on the failure the output shows, and run the command separately when it did not run.",
  ),
  progressError: tuiFact(CAUSE_SCHEMA),
} as const satisfies Record<string, FactDefinition>;

export type FactName = keyof typeof FACT_FIELDS;
export type FactSchema<Name extends FactName> = (typeof FACT_FIELDS)[Name]["schema"];

/** Facts of one code: the named fields, each optional unless listed as required. */
export function facts<
  const R extends readonly FactName[],
  const O extends readonly FactName[] = [],
>(required: R, optional?: O) {
  const properties: TProperties = {};
  for (const name of required) properties[name] = FACT_FIELDS[name].schema;
  for (const name of optional ?? []) properties[name] = opt(FACT_FIELDS[name].schema);
  // A single mapped property set preserves required keys in TypeBox's static inference.
  return Type.Object(
    properties as {
      [K in R[number] | O[number]]: K extends R[number]
        ? FactSchema<K>
        : ReturnType<typeof Type.Optional<FactSchema<K>>>;
    },
    { additionalProperties: false },
  );
}
const NONE = facts([]);

/** Tools whose reports carry publication, freshness and the then_run outcome. */
export const MUTATION_TOOLS = ["edit", "replace", "write"] as const;
export const NON_MUTATION_TOOLS = ["read", "grep"] as const;
export const REPORT_TOOLS = [...NON_MUTATION_TOOLS, ...MUTATION_TOOLS] as const;

/**
 * tools limits the script declaration to the operations that can emit this error.
 * Shared errors omit it. Invalid arguments reject before execution.
 * next.default is the usual recovery. Only named alternatives can override it.
 * Once a mutation reached or may have reached the file, PUBLICATION_NEXT replaces them.
 */
export const ERROR_DEFINITIONS = {
  INVALID_ARGUMENTS: { tools: [], facts: facts(["issues"], ["omittedIssues", "schemaLimited"]) },
  OPERATION_ABORTED: { facts: NONE },
  PATH_NOT_FOUND: {
    facts: facts([], ["missing", "omittedMissing"]),
    next: {
      default: "Check the path.",
      useCreate: 'Use mode "create" to create a new file.',
      useGlob: "Use an existing directory as path and a filename wildcard as glob.",
    },
  },
  FILESYSTEM_ERROR: { facts: NONE },
  FILE_CHANGED: {
    facts: NONE,
    next: { default: "Retry the call." },
  },
  UNSUPPORTED_ENCODING: { facts: NONE },
  UNSUPPORTED_TEXT: { facts: NONE },
  INVALID_UNICODE: { facts: NONE },
  ANCHOR_MISMATCH: {
    tools: ["edit"],
    facts: facts(
      ["failures"],
      ["omittedFailures", "candidateNeighborhoods", "omittedNeighborhoodRows"],
    ),
    next: {
      default:
        "Confirm a candidate or observed anchor is the intended target before reusing it. Otherwise use read or grep with anchors: true.",
    },
  },
  OVERLAPPING_EDITS: {
    tools: ["edit"],
    facts: facts(["conflict"]),
    next: {
      default: "Merge them into one step per range or position.",
    },
  },
  NO_MATCH: {
    tools: ["replace"],
    facts: facts(["unmatched"], ["omittedUnmatched"]),
    next: {
      default:
        "Verify the target text with read or grep; check case sensitivity or regex flags if applicable.",
    },
  },
  OVERLAPPING_MATCHES: {
    tools: ["replace"],
    facts: facts(["conflict", "line"]),
    next: {
      default:
        "Change the conflicting rules so their matches do not overlap, or merge them into one rule.",
    },
  },
  REGEX_TIMEOUT: { tools: ["grep", "replace"], facts: facts(["timeoutMs"]) },
  REGEX_WORKER_FAILED: { tools: ["grep", "replace"], facts: facts([], ["exitCode"]) },
  TARGET_EXISTS: {
    tools: ["write"],
    facts: NONE,
    next: {
      default:
        'Check the path and read the existing file. Use mode "overwrite" only if replacing that file is intended.',
    },
  },
  OFFSET_PAST_END: {
    tools: ["read"],
    facts: facts(["totalLines"]),
    next: {
      default: "Set offset to at most totalLines, or omit it.",
      emptyFile: "Omit offset to read from the start.",
    },
  },
  NOT_REGULAR_FILE: {
    facts: NONE,
    next: { default: "Use the path of a regular file." },
  },
  MULTIPLE_HARD_LINKS: { tools: MUTATION_TOOLS, facts: NONE },
  SYMLINK_UNRESOLVED: { tools: MUTATION_TOOLS, facts: NONE },
  PUBLISH_FAILED: { tools: MUTATION_TOOLS, facts: NONE },
  POST_PROCESS_FAILED: { tools: MUTATION_TOOLS, facts: NONE },
  SEARCH_INCOMPLETE: {
    tools: ["grep"],
    facts: facts(["diagnostics"], ["scanLimit", "missing", "omittedMissing"]),
  },
  RIPGREP_FAILED: { tools: ["grep"], facts: NONE },
  UNSUPPORTED_PATH: { tools: ["grep"], facts: NONE },
  UNCLASSIFIED: { facts: NONE },
} as const satisfies Record<
  string,
  {
    facts: TObject;
    tools?: readonly (typeof REPORT_TOOLS)[number][];
    next?: { default: string } & Record<string, string>;
  }
>;

type Definitions = typeof ERROR_DEFINITIONS;
export type ErrorCode = keyof Definitions;
// Object.keys widens to string; ERROR_DEFINITIONS is a const literal keyed by ErrorCode.
export const ERROR_CODES = Object.keys(ERROR_DEFINITIONS) as ErrorCode[];
/** The facts a failure of `code` carries. */
export type ErrorFacts<C extends ErrorCode> = C extends ErrorCode
  ? keyof Static<Definitions[C]["facts"]> extends never
    ? Readonly<Record<string, never>>
    : Static<Definitions[C]["facts"]>
  : never;
/** Recovery alternatives a throw site may select for `code`. */
export type NextVariant<C extends ErrorCode> = Definitions[C] extends {
  next: infer N;
}
  ? Exclude<keyof N, "default">
  : never;
