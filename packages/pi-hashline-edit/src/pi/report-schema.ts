/** Pi's tool, script and replay schemas, built from the common report facts and native Bash output. */
import { Type, type Static, type TObject, type TProperties, type TSchema } from "typebox";
import {
  anchorFailures,
  CAUSE_SCHEMA,
  COMMAND_STATUS_SCHEMA,
  ERROR_CODES,
  ERROR_DEFINITIONS,
  type ErrorCode,
  EXIT_STATUS_SCHEMA,
  FACT_FIELDS,
  type FactName,
  facts,
  type FactSchema,
  FRESHNESS_SCHEMA,
  MUTATION_TOOLS,
  NON_MUTATION_TOOLS,
  REPORT_TOOLS,
} from "../core/report-facts.ts";
import { literalUnion } from "./schema.ts";
import { BASH_OUTPUT_SCHEMA } from "./native-bash.ts";

const opt = Type.Optional;
export type ReportTool = (typeof REPORT_TOOLS)[number];
export type MutationToolName = (typeof MUTATION_TOOLS)[number];
export type Freshness = Static<typeof FRESHNESS_SCHEMA>;
export type CommandStatus = Static<typeof COMMAND_STATUS_SCHEMA>;

const PUBLICATION_SCHEMA = Type.Union([
  Type.Literal("NOT_PUBLISHED"),
  Type.Literal("PUBLISHED"),
  Type.Literal("UNKNOWN"),
]);
export type PublicationStatus = Static<typeof PUBLICATION_SCHEMA>;

export const COMMAND_IMAGE_SCHEMA = Type.Object(
  { type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() },
  { additionalProperties: false },
);

/** A then_run command's session tool result, as the TUI renders it. */
const COMMAND_RESULT_SCHEMA = Type.Object(
  {
    content: Type.Array(
      Type.Union([
        Type.Object(
          {
            type: Type.Literal("text"),
            text: Type.String(),
            textSignature: opt(Type.String()),
          },
          { additionalProperties: false },
        ),
        COMMAND_IMAGE_SCHEMA,
      ]),
    ),
    details: opt(Type.Unknown()),
  },
  { additionalProperties: false },
);
export type CommandResult = Static<typeof COMMAND_RESULT_SCHEMA>;

/** Fusion updates cross RPC and transcript boundaries before a final tool report exists. */
export const ACTION_FUSION_PROGRESS_SCHEMA = Type.Object(
  {
    toolCallId: Type.String(),
    commandText: Type.String(),
    command: Type.Union([COMMAND_STATUS_SCHEMA, Type.Literal("waiting"), Type.Literal("running")]),
    freshness: FRESHNESS_SCHEMA,
    result: opt(COMMAND_RESULT_SCHEMA),
    mutationCompleted: Type.Boolean(),
    timing: opt(
      Type.Object(
        {
          timeoutSeconds: Type.Number({ exclusiveMinimum: 0 }),
          remainingSeconds: Type.Integer({ minimum: 0 }),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);
export type ActionFusionProgress = Static<typeof ACTION_FUSION_PROGRESS_SCHEMA>;

/**
 * List facts the report layer cuts to whole leading entries within the diagnostic block, each
 * with the fact that counts the entries it omitted.
 */
export const BOUNDED_LISTS = [
  ["missing", "omittedMissing"],
  ["unmatched", "omittedUnmatched"],
  ["failures", "omittedFailures"],
] as const satisfies readonly (readonly [FactName, FactName])[];
type TuiOnlyFactName = {
  [Name in FactName]: (typeof FACT_FIELDS)[Name]["audience"] extends "tui" ? Name : never;
}[FactName];
export type ModelOmittedField = "tool" | "path" | TuiOnlyFactName;

/** Fields whose values are kept for TUI/host but omitted from model text. */
export const MODEL_OMITTED_FIELDS: ReadonlySet<ModelOmittedField> = new Set<ModelOmittedField>([
  "tool",
  "path",
  ...Object.entries(FACT_FIELDS)
    .filter(([, definition]) => definition.audience === "tui")
    // Object.entries widens names to string; the filter kept only TUI-audience facts.
    .map(([name]) => name as TuiOnlyFactName),
]);

/** The guideline that ranks a report's own `next` above the general guidelines, which never restate it. */
export const NEXT_GUIDELINE =
  "When a tool report includes next, follow it for that result; it takes precedence over these guidelines.";

/** Text shared by success and failure: a file whose current anchors are unknown must be read first. */
const REREAD = "Read the file with anchors: true before further edits.";

/** Once a mutation reached or may have reached the file, a retry could apply it twice. */
export const PUBLICATION_NEXT = {
  PUBLISHED: `The change is saved; do not repeat it. ${REREAD}`,
  UNKNOWN:
    "The change may or may not be saved. Read the file, and repeat the change only if it is missing.",
} as const satisfies Record<Exclude<PublicationStatus, "NOT_PUBLISHED">, string>;

/** The byte budget cut a grep payload: context rows go first, and without them only a narrower search helps. */
const OUTPUT_LIMIT_NEXT = {
  default: "Narrow path, glob, or pattern to see the omitted output.",
  contextRows: "Set context to 0 to see more of the omitted matches.",
} as const;

/** Recovery alternatives the producing layer may select for a successful result. */
export type OutcomeVariant = Exclude<keyof typeof OUTPUT_LIMIT_NEXT, "default">;

/** One recovery, or a default with the named alternatives its producer may select. */
type OutcomeNext =
  | string
  | ({ readonly default: string } & Partial<Record<OutcomeVariant, string>>);

/** One fact's recovery; `except` is a value of that fact which needs none. */
type OutcomeRule =
  | {
      [F in FactName]: readonly [fact: F, next: OutcomeNext, except?: Static<FactSchema<F>>];
    }[FactName]
  | readonly [fact: "publication", next: string, except?: PublicationStatus];

/**
 * Recovery after a successful result. The first listed fact present decides; its excepted value
 * yields no next. A fact absent from this list needs no recovery beyond itself.
 */
export const OUTCOME_NEXT: readonly OutcomeRule[] = [
  // A file that no longer exists has no anchors to refresh, and its earlier content is gone.
  ["freshness", REREAD, "missing"],
  [
    "publication",
    "The file already has this content; nothing was written, so do not repeat the call.",
    "PUBLISHED",
  ],
  [
    "lineTooLong",
    "Inspect the line in chunks with bash, or use replace for a known literal or regex change; a smaller limit cannot split a line.",
  ],
  ["nextOffset", "If you need more lines, set offset to nextOffset."],
  // Ahead of grep's limits: repeating the corrected search states them again.
  [
    "missing",
    "Only the existing paths were searched. Correct the missing paths and repeat the search.",
  ],
  // Ahead of matchLimit: once the byte budget cuts the output, raising limit shows nothing more.
  ["outputLimit", OUTPUT_LIMIT_NEXT],
  ["matchLimit", "If you need more matches, raise limit to include rows after the last one shown."],
  [
    "literalPipe",
    "If you meant alternatives, give each as its own pattern item. Otherwise, keep literal matching.",
  ],
  [
    "scanLimit",
    "Narrow path or glob, or add text every match must contain, to search the remaining files.",
  ],
  [
    "linePreviewLimit",
    "For paths listed in invalidUtf8, inspect the full line with bash; otherwise use read before rewriting a partial preview.",
  ],
];

/** The report envelope and facts, in output order; `next` is always last. */
export const REPORT_SCHEMA = Type.Object({
  error: opt(literalUnion(ERROR_CODES)),
  tool: Type.String(),
  path: opt(Type.Union([Type.String(), Type.Array(Type.String())])),
  publication: opt(PUBLICATION_SCHEMA),
  message: opt(Type.String()),
  cause: opt(CAUSE_SCHEMA),
  ...(Object.fromEntries(
    Object.entries(FACT_FIELDS).map(([name, definition]) => [name, opt(definition.schema)]),
    // Object.fromEntries loses per-key types; each entry wraps FACT_FIELDS[name].schema.
  ) as { [K in FactName]: ReturnType<typeof Type.Optional<FactSchema<K>>> }),
  next: opt(Type.String()),
});
type ReportFields = Static<typeof REPORT_SCHEMA>;

const FILE_PUBLICATION = { publication: PUBLICATION_SCHEMA };
const MUTATION_OUTPUT = {
  ...facts([], ["freshness", "freshnessError"]).properties,
  then_run: opt(
    Type.Union([
      FACT_FIELDS.then_run.schema,
      Type.Object(
        {
          status: EXIT_STATUS_SCHEMA,
          ...BASH_OUTPUT_SCHEMA.properties,
        },
        { additionalProperties: false },
      ),
    ]),
  ),
};

/** Model and TUI facts, before suppressing facts already present in the payload. */
const OUTCOME_SCHEMAS = {
  read: facts([], ["nextOffset", "lineTooLong", "outputLimit"]),
  grep: facts(
    ["matches", "files"],
    [
      "missing",
      "omittedMissing",
      "matchLimit",
      "scanLimit",
      "outputLimit",
      "linePreviewLimit",
      "invalidUtf8",
      "diagnostics",
      "literalPipe",
    ],
  ),
  edit: Type.Object({ ...FILE_PUBLICATION, ...MUTATION_OUTPUT }, { additionalProperties: false }),
  replace: Type.Object(
    {
      ...FILE_PUBLICATION,
      ...facts(["matches"]).properties,
      ...MUTATION_OUTPUT,
    },
    { additionalProperties: false },
  ),
  write: Type.Object({ ...FILE_PUBLICATION, ...MUTATION_OUTPUT }, { additionalProperties: false }),
} satisfies Record<ReportTool, TObject>;

const ANCHORED_LINE = Type.Tuple([Type.String(), Type.String()]);
const READ_PAGE = {
  nextOffset: opt(FACT_FIELDS.nextOffset.schema),
  truncated: opt(Type.Literal(true)),
  lineTooLong: opt(Type.Literal(true)),
};
const CLOSED = { additionalProperties: false };
const READ_TEXT = Type.Object({ text: Type.String(), ...READ_PAGE }, CLOSED);
const READ_LINES = Type.Object(
  {
    lines: Type.Array(ANCHORED_LINE, {
      description: "[anchor, content] per complete line. Pass anchor to edit.",
    }),
    ...READ_PAGE,
  },
  CLOSED,
);
export type ReadPage = Static<typeof READ_TEXT> | Static<typeof READ_LINES>;

const lineIndex = (description: string) =>
  opt(Type.Array(Type.Integer({ minimum: 0 }), { description }));
const GREP_FILE = Type.Object(
  {
    path: Type.String(),
    lines: Type.Array(
      Type.Tuple([Type.Union([Type.String(), Type.Integer({ minimum: 1 })]), Type.String()]),
      {
        description:
          "[anchor, content] or [line, content] per row. Only string anchors are editable.",
      },
    ),
    matchIndices: lineIndex("Zero-based indices in lines. Omitted when every row matches."),
    previewIndices: lineIndex(
      "Zero-based indices of shortened previews in lines. See invalidUtf8 for encoding errors.",
    ),
  },
  CLOSED,
);
const SCAN_BYTES = opt(
  Type.Integer({ minimum: 1, description: "Byte limit reached while scanning candidate files." }),
);
const GREP_OUTPUT = Type.Object(
  {
    files: Type.Array(GREP_FILE),
    matchedLines: opt(Type.Integer({ minimum: 0 })),
    matchedFiles: opt(Type.Integer({ minimum: 0 })),
    ...facts(
      [],
      ["missing", "omittedMissing", "matchLimit", "invalidUtf8", "diagnostics", "literalPipe"],
    ).properties,
    scanLimit: SCAN_BYTES,
    truncated: opt(Type.Literal(true)),
  },
  CLOSED,
);
export type GrepScriptOutput = Static<typeof GREP_OUTPUT>;

const RECOVERY = {
  failures: Type.Array(anchorFailures(ANCHORED_LINE), {
    description: "An observed row is [anchor, content]. Check its target before retrying.",
  }),
  candidateNeighborhoods: opt(
    Type.Array(
      Type.Object(
        {
          lines: Type.String(),
          rows: Type.Array(ANCHORED_LINE, { description: "[anchor, content] per nearby line." }),
        },
        CLOSED,
      ),
    ),
  ),
  ...facts([], ["omittedFailures", "omittedNeighborhoodRows"]).properties,
};
export type AnchorRecovery = Static<TObject<typeof RECOVERY>>;

function scriptErrorFields(tool: ReportTool) {
  const codes = ERROR_CODES.filter((code) => {
    const definition = ERROR_DEFINITIONS[code];
    return !("tools" in definition) || definition.tools.some((name) => name === tool);
  });
  return {
    error: literalUnion(codes),
    message: Type.String(),
    cause: opt(CAUSE_SCHEMA),
    ...facts([], ["missing", "omittedMissing"]).properties,
  };
}

function mutationErrorFields(tool: MutationToolName) {
  return {
    ...scriptErrorFields(tool),
    ...FILE_PUBLICATION,
    then_run: REPORT_SCHEMA.properties.then_run,
  };
}

export const SCRIPT_OUTPUT_SCHEMAS = {
  read: Type.Union([
    READ_TEXT,
    READ_LINES,
    Type.Object({ text: Type.String(), nativeRead: Type.Literal(true) }, CLOSED),
    Type.Object(
      { ...scriptErrorFields("read"), totalLines: opt(FACT_FIELDS.totalLines.schema) },
      CLOSED,
    ),
  ]),
  grep: Type.Union([
    GREP_OUTPUT,
    Type.Object(
      {
        ...scriptErrorFields("grep"),
        scanLimit: SCAN_BYTES,
        diagnostics: opt(FACT_FIELDS.diagnostics.schema),
        timeoutMs: opt(FACT_FIELDS.timeoutMs.schema),
      },
      CLOSED,
    ),
  ]),
  edit: Type.Union([
    OUTCOME_SCHEMAS.edit,
    Type.Object(
      {
        ...mutationErrorFields("edit"),
        ...RECOVERY,
        failures: opt(RECOVERY.failures),
        conflict: opt(FACT_FIELDS.conflict.schema),
      },
      CLOSED,
    ),
  ]),
  replace: Type.Union([
    OUTCOME_SCHEMAS.replace,
    Type.Object(
      {
        ...mutationErrorFields("replace"),
        ...facts([], ["conflict", "line", "unmatched", "omittedUnmatched", "timeoutMs"]).properties,
      },
      CLOSED,
    ),
  ]),
  write: Type.Union([OUTCOME_SCHEMAS.write, Type.Object(mutationErrorFields("write"), CLOSED)]),
} satisfies Record<ReportTool, TSchema>;
/** Argument rejections may omit message; Pi supplies none for them. */
const MESSAGE_OPTIONAL = "INVALID_ARGUMENTS" satisfies ErrorCode;

const isMutationTool = (tool: ReportTool): tool is MutationToolName =>
  // Widen the tuple so includes accepts any report tool; MUTATION_TOOLS is a subset of ReportTool.
  (MUTATION_TOOLS as readonly ReportTool[]).includes(tool);
const COMMON_WIRE_FIELDS = {
  path: REPORT_SCHEMA.properties.path,
  next: REPORT_SCHEMA.properties.next,
};
const MUTATION_WIRE_FIELDS = {
  publication: REPORT_SCHEMA.properties.publication,
  then_run: REPORT_SCHEMA.properties.then_run,
  progressError: REPORT_SCHEMA.properties.progressError,
};
const MUTATION_PRESENTATION = { progressError: REPORT_SCHEMA.properties.progressError };
const FAILURE_SCHEMAS = [
  { tool: literalUnion(NON_MUTATION_TOOLS) },
  { tool: literalUnion(MUTATION_TOOLS), ...MUTATION_WIRE_FIELDS },
].flatMap((toolFields) =>
  ERROR_CODES.map((code) =>
    Type.Object(
      {
        ...COMMON_WIRE_FIELDS,
        ...toolFields,
        cause: REPORT_SCHEMA.properties.cause,
        error: Type.Literal(code),
        message: code === MESSAGE_OPTIONAL ? REPORT_SCHEMA.properties.message : Type.String(),
        ...ERROR_DEFINITIONS[code].facts.properties,
      },
      { additionalProperties: false },
    ),
  ),
);
const SUCCESS_SCHEMAS = REPORT_TOOLS.map((tool) =>
  Type.Object(
    {
      ...COMMON_WIRE_FIELDS,
      ...Type.Pick(REPORT_SCHEMA, Object.keys(OUTCOME_SCHEMAS[tool].properties)).properties,
      ...(isMutationTool(tool) ? MUTATION_PRESENTATION : {}),
      tool: Type.Literal(tool),
    },
    { additionalProperties: false },
  ),
);
/** Closed records after the originating call supplies the tool; failure facts remain code-specific. */
export const WIRE_REPORT_SCHEMA = Type.Union([...FAILURE_SCHEMAS, ...SUCCESS_SCHEMAS]);

type SuccessFactNames = {
  [Tool in ReportTool]: keyof SuccessFacts<Tool>;
}[ReportTool];
type ErrorFactNames = {
  [Code in ErrorCode]: keyof Static<(typeof ERROR_DEFINITIONS)[Code]["facts"]>;
}[ErrorCode];
type UnusedFactNames = Exclude<
  FactName,
  SuccessFactNames | ErrorFactNames | keyof typeof MUTATION_PRESENTATION
>;
// Compilation fails here, naming the fact, when no tool, code, or mutation field carries it.
({}) satisfies Record<UnusedFactNames, never>;

// Static counterparts of the per-tool and per-code wire schemas above, built from the same fields.
type Fields<P extends TProperties> = Static<TObject<P>>;
type Envelope = Fields<typeof COMMON_WIRE_FIELDS>;
type FailureToolFields =
  | ({ tool: MutationToolName } & Fields<typeof MUTATION_WIRE_FIELDS>)
  | { tool: (typeof NON_MUTATION_TOOLS)[number] };

/** Success facts before projecting them into the model, script, and TUI results. */
export type SuccessFacts<T extends ReportTool> = Static<(typeof OUTCOME_SCHEMAS)[T]>;

/** The tool's own part of a mutation outcome. Publication comes directly from the commit. */
export type MutationFacts<T extends MutationToolName> = {
  [K in T]: ReportVariant<
    { tool: K } & Omit<
      SuccessFacts<K>,
      keyof typeof FILE_PUBLICATION | keyof typeof MUTATION_OUTPUT
    >
  >;
}[T];

// Absent fields stay readable as undefined without admitting another variant's facts.
type ReportVariant<T> = T extends unknown
  ? T & { [K in Exclude<keyof ReportFields, keyof T>]?: never }
  : never;

type SuccessEnvelope<T extends ReportTool> = { tool: T } & Pick<Envelope, "path"> &
  (T extends MutationToolName ? Fields<typeof MUTATION_PRESENTATION> : unknown);

/** Producer facts are complete. The visibility flags only control what the report repeats. */
export type SuccessOutcome = {
  [T in ReportTool]: ReportVariant<SuccessEnvelope<T> & SuccessFacts<T>> & {
    callShowsNextOffset?: T extends "read" ? true : never;
    payloadShowsCounts?: T extends "grep" ? true : never;
  };
}[ReportTool];

/** A success report may leave out facts the payload or originating call already shows. */
export type SuccessReport = {
  [T in ReportTool]: ReportVariant<
    SuccessEnvelope<T> &
      Pick<ReportFields, Extract<keyof SuccessFacts<T>, keyof ReportFields> | "next">
  >;
}[ReportTool];

/** A failure report: its code's facts, with message required except where MESSAGE_OPTIONAL allows. */
export type FailureReport = {
  [C in ErrorCode]: ReportVariant<
    Envelope &
      FailureToolFields & { error: C } & Pick<ReportFields, "cause"> &
      (C extends typeof MESSAGE_OPTIONAL ? { message?: string } : { message: string }) &
      Static<(typeof ERROR_DEFINITIONS)[C]["facts"]>
  >;
}[ErrorCode];

/** A checked report retains the tool or error code that determines its facts. */
export type Report = SuccessReport | FailureReport;
