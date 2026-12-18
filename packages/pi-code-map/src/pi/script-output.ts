import { type Static, Type } from "typebox";
import type { DirectoryFile, DirectoryOutline } from "../core/directory.ts";
import type { Failure } from "../core/errors.ts";
import { formatAnchor } from "../core/hash.ts";
import { joinLogicalLines } from "../core/lines.ts";
import type { LocateReport, QueryReport, ReportedDef } from "../core/locate.ts";
import type { RefGroup } from "../core/locate/render.ts";
import type { FileOutline, OutlineEntry } from "../core/outline/types.ts";
import type { DeliveredSlice, SlicePage, SourceRange, SymbolSpan } from "../core/slice-page.ts";
import type { SlicePlan } from "../core/slice.ts";
import { splitBudget, utf8Bytes } from "../core/text.ts";

/** Default UTF-8 bytes of the serialized symbols or files returned for one requested path. */
const OUTLINE_PATH_BYTES = 24_000;
/** Default UTF-8 bytes of the serialized definitions and references of one `locate` call, without its bodies. */
const LOCATE_INDEX_BYTES = 24_000;

const EXACT = { additionalProperties: false } as const;
const COUNT = Type.Integer({ minimum: 0 });
const LINE = Type.Integer({ minimum: 1 });
const NAME = Type.String();
const KIND = Type.String();
const LINE_NUMBER = Type.Number({ minimum: 1, multipleOf: 1, maximum: Number.MAX_SAFE_INTEGER });

export const LINE_RANGE_SCHEMA = Type.Object({ start: LINE_NUMBER, end: LINE_NUMBER }, EXACT);

// Scripts that ask for a tool by name see tuples as `unknown[]`. Only a description on the array property itself is
// shown there, so each array of tuples names its positions.

const ERROR = {
  error: Type.String({ description: "Stable code such as PATH_NOT_FOUND" }),
  message: Type.String(),
};
const REQUEST_ERROR = { error: Type.Optional(ERROR.error), message: Type.Optional(ERROR.message) };
const FAILED_ITEM_SCHEMA = Type.Object({ path: Type.String(), ...ERROR }, EXACT);
const FAILED_REQUEST_SCHEMA = Type.Object(
  {
    ...ERROR,
    path: Type.Optional(Type.String()),
    maxBytes: Type.Optional(
      Type.Integer({ minimum: 0, description: "Largest file searched, in bytes" }),
    ),
  },
  EXACT,
);
const TRUNCATED = Type.Optional(Type.Literal(true, { description: "Cut by the output budget" }));

const ANCHORED_LINES = Type.Array(Type.Tuple([Type.String(), Type.String()]), {
  description: "[anchor, content], anchor is LINE#HASH for edit",
});
const PLAIN_ROWS = {
  start: LINE,
  text: Type.String({
    description:
      'Complete lines from start joined by LF (CRLF after a line ending in CR); split with /\\r?\\n/, not "\\n"',
  }),
};

const SYMBOL_SPANS = Type.Array(Type.Tuple([NAME, LINE, LINE]), {
  description: "[qualifiedName, start, end], the full source span even when the slice is cut",
});
const SLICES = Type.Array(
  Type.Union([
    Type.Object({ ...PLAIN_ROWS, symbols: Type.Optional(SYMBOL_SPANS) }, EXACT),
    Type.Object({ lines: ANCHORED_LINES, symbols: Type.Optional(SYMBOL_SPANS) }, EXACT),
  ]),
);
const RANGES = Type.Array(LINE_RANGE_SCHEMA, {
  description:
    "Unread lines. Pass as ranges with the same anchors and contextLines 0, at most 32 per call",
});

const SLICE_FILE_SCHEMA = Type.Object(
  {
    path: Type.String(),
    slices: SLICES,
    dependencies: Type.Optional(SLICES),
    missingSymbols: Type.Optional(Type.Array(Type.String())),
    truncated: TRUNCATED,
    remaining: Type.Optional(RANGES),
    remainingDependencies: Type.Optional(RANGES),
    pendingSymbols: Type.Optional(
      Type.Array(Type.Tuple([NAME, LINE, LINE]), {
        description: "[qualifiedName, start, end] of symbols without any returned line",
      }),
    ),
    lineTooLong: Type.Optional(
      Type.Literal(true, {
        description:
          "The first unread line alone exceeds the budget, so reading it again cannot succeed",
      }),
    ),
  },
  EXACT,
);

const OUTLINE_SYMBOL = [NAME, LINE, LINE, KIND, Type.String()] as const;
const OUTLINE_SYMBOL_SCHEMA = Type.Union([
  Type.Tuple([...OUTLINE_SYMBOL]),
  Type.Tuple([...OUTLINE_SYMBOL, COUNT]),
]);
const OMITTED_SYMBOLS = Type.Optional(COUNT);

const FILE_OUTLINE_SCHEMA = Type.Object(
  {
    path: Type.String(),
    symbols: Type.Array(OUTLINE_SYMBOL_SCHEMA, {
      description: "[qualifiedName, start, end, kind, signature, depth?], depth omitted when 0",
    }),
    omittedSymbols: OMITTED_SYMBOLS,
    unsupported: Type.Optional(Type.Literal(true, { description: "No parser for this file type" })),
    truncated: TRUNCATED,
  },
  EXACT,
);

const DIRECTORY_FILE_SCHEMA = Type.Object(
  {
    path: Type.String(),
    symbols: Type.Array(
      Type.Union([
        Type.Tuple([NAME, LINE, LINE, KIND]),
        Type.Tuple([NAME, LINE, LINE, KIND, Type.Null(), COUNT]),
      ]),
      { description: "[qualifiedName, start, end, kind, null?, depth?], first 6 symbols" },
    ),
    omittedSymbols: OMITTED_SYMBOLS,
  },
  EXACT,
);

const DIRECTORY_OUTLINE_SCHEMA = Type.Object(
  {
    path: Type.String(),
    files: Type.Array(Type.Union([DIRECTORY_FILE_SCHEMA, FAILED_ITEM_SCHEMA])),
    unscannedFiles: Type.Optional(
      Type.Integer({ minimum: 1, description: "Source files past the 60-file scan limit" }),
    ),
    omittedFiles: Type.Optional(
      Type.Integer({ minimum: 1, description: "Scanned files left out by the output budget" }),
    ),
    truncated: TRUNCATED,
  },
  EXACT,
);

const DEF_FIELDS = [Type.String(), OUTLINE_SYMBOL_SCHEMA] as const;
const ENCLOSING_FIELDS = [NAME, LINE, LINE, KIND] as const;
const QUERY_SCHEMA = Type.Object(
  {
    query: Type.String(),
    defs: Type.Optional(
      Type.Array(Type.Union([Type.Tuple([...DEF_FIELDS]), Type.Tuple([...DEF_FIELDS, COUNT])]), {
        description:
          "[path, [qualifiedName, start, end, kind, signature, depth?], bodyIndex?], best match first, bodyIndex is a 0-based index in bodies",
      }),
    ),
    refs: Type.Optional(
      Type.Array(
        Type.Tuple([
          Type.String(),
          Type.Union([
            Type.Null(),
            Type.Tuple([...ENCLOSING_FIELDS]),
            Type.Tuple([...ENCLOSING_FIELDS, Type.String()]),
          ]),
          Type.Array(Type.Tuple([LINE, Type.String()])),
        ]),
        {
          description:
            "[path, enclosing, [[line, snippet], ...]], enclosing is [qualifiedName, start, end, kind, signature?] or null at top level",
        },
      ),
    ),
    omittedDefs: Type.Optional(
      Type.Integer({ minimum: 1, description: "Known definitions not returned" }),
    ),
    omittedRefs: Type.Optional(
      Type.Integer({ minimum: 1, description: "Known reference lines not returned" }),
    ),
  },
  EXACT,
);

const BODIES_SCHEMA = Type.Array(
  Type.Union([
    Type.Object({ path: Type.String(), ...PLAIN_ROWS, truncated: TRUNCATED }, EXACT),
    Type.Object({ path: Type.String(), lines: ANCHORED_LINES, truncated: TRUNCATED }, EXACT),
  ]),
);

export const SCRIPT_OUTPUT_SCHEMAS = {
  locate: Type.Union([
    Type.Object(
      {
        results: Type.Array(QUERY_SCHEMA),
        bodies: Type.Optional(BODIES_SCHEMA),
        omittedBodies: Type.Optional(
          Type.Integer({
            minimum: 1,
            description: "Selected definitions without any returned line",
          }),
        ),
        scanLimit: Type.Optional(
          Type.Integer({ minimum: 1, description: "Scan stopped at this many files per pass" }),
        ),
        parseLimit: Type.Optional(
          Type.Integer({ minimum: 1, description: "Parsing stopped at this many files per pass" }),
        ),
        matchLimit: Type.Optional(
          Type.Literal(true, { description: "Stopped at the matches allowed per file or scan" }),
        ),
        failedFiles: Type.Optional(Type.Array(FAILED_ITEM_SCHEMA)),
        truncated: TRUNCATED,
      },
      EXACT,
    ),
    FAILED_REQUEST_SCHEMA,
  ]),
  outline: Type.Object(
    {
      results: Type.Array(
        Type.Union([FILE_OUTLINE_SCHEMA, DIRECTORY_OUTLINE_SCHEMA, FAILED_ITEM_SCHEMA]),
        {
          description: "One per requested path, in order",
        },
      ),
      ...REQUEST_ERROR,
    },
    EXACT,
  ),
  read_slice: Type.Union([
    Type.Object(
      {
        files: Type.Array(Type.Union([SLICE_FILE_SCHEMA, FAILED_ITEM_SCHEMA]), {
          description: "One per requested file, in order",
        }),
        ...REQUEST_ERROR,
      },
      EXACT,
    ),
    FAILED_REQUEST_SCHEMA,
  ]),
};

export type ScriptOutput<T extends keyof typeof SCRIPT_OUTPUT_SCHEMAS> = Static<
  (typeof SCRIPT_OUTPUT_SCHEMAS)[T]
>;
type FailedItem = Static<typeof FAILED_ITEM_SCHEMA>;
type OutlineSymbol = Static<typeof OUTLINE_SYMBOL_SCHEMA>;
type SliceOutput = Static<typeof SLICES>[number];
type QueryOutput = Static<typeof QUERY_SCHEMA>;
type DefOutput = NonNullable<QueryOutput["defs"]>[number];
type RefOutput = NonNullable<QueryOutput["refs"]>[number];

/** How source lines are handed to a script. */
interface RowFormat {
  readonly anchors: boolean;
  readonly hashLen: number;
}

export function textContent(text: string) {
  return [{ type: "text" as const, text }];
}

export function failedItem(path: string, { error, message }: Failure): FailedItem {
  return { path, error, message };
}

/** `failure` describes a batch in which every item failed. */
export function outlineOutput(
  results: ScriptOutput<"outline">["results"],
  failure?: Failure,
): ScriptOutput<"outline"> {
  return { results, ...(failure ? { error: failure.error, message: failure.message } : {}) };
}

/** `failure` describes a batch in which every file failed. */
export function sliceOutput(
  files: (Static<typeof SLICE_FILE_SCHEMA> | FailedItem)[],
  failure?: Failure,
): ScriptOutput<"read_slice"> {
  return { files, ...(failure ? { error: failure.error, message: failure.message } : {}) };
}

/** Serialized size of a record in an array, in UTF-8 bytes. */
function recordBytes(record: unknown): number {
  return utf8Bytes(JSON.stringify(record)) + 1;
}

/** Leading records that fit in `maxBytes`. */
function takeRecords<T>(records: readonly T[], maxBytes: number): T[] {
  let remaining = maxBytes;
  const end = records.findIndex((record) => {
    remaining -= recordBytes(record);
    return remaining < 0;
  });
  return end === -1 ? [...records] : records.slice(0, end);
}

/** An optional count, left out when there is nothing to report. */
function countField<Key extends string>(key: Key, count: number): { [K in Key]?: number } {
  const field: { [K in Key]?: number } = {};
  if (count > 0) field[key] = count;
  return field;
}

const CUT = { truncated: true } as const;

function sourceRows(
  lines: readonly string[],
  start: number,
  { anchors, hashLen }: RowFormat,
): { start: number; text: string } | { lines: [string, string][] } {
  return anchors
    ? { lines: lines.map((content, i) => [formatAnchor(start + i, content, hashLen), content]) }
    : { start, text: joinLogicalLines(lines) };
}

function symbolSpans(symbols: readonly SymbolSpan[]): [string, number, number][] {
  return symbols.map(({ name, start, end }) => [name, start, end]);
}

function plainRanges(ranges: readonly SourceRange[]): { start: number; end: number }[] {
  return ranges.map(({ start, end }) => ({ start, end }));
}

export function sliceFileOutput(
  plan: SlicePlan,
  page: SlicePage,
): Static<typeof SLICE_FILE_SCHEMA> {
  const toSlice = ({ start, end, symbols }: DeliveredSlice): SliceOutput => ({
    ...sourceRows(plan.lines.slice(start - 1, end), start, plan),
    ...(symbols.length > 0 ? { symbols: symbolSpans(symbols) } : {}),
  });
  const { remaining, remainingDependencies, pendingSymbols } = page;
  return {
    path: plan.path,
    slices: page.primary.map(toSlice),
    ...(page.dependencies.length > 0 ? { dependencies: page.dependencies.map(toSlice) } : {}),
    ...(plan.missingSymbols.length > 0 ? { missingSymbols: [...plan.missingSymbols] } : {}),
    ...(remaining.length + remainingDependencies.length > 0 ? CUT : {}),
    ...(remaining.length > 0 ? { remaining: plainRanges(remaining) } : {}),
    ...(remainingDependencies.length > 0
      ? { remainingDependencies: plainRanges(remainingDependencies) }
      : {}),
    ...(pendingSymbols.length > 0 ? { pendingSymbols: symbolSpans(pendingSymbols) } : {}),
    ...(page.lineTooLong ? { lineTooLong: true } : {}),
  };
}

function outlineSymbol({
  qualifiedName,
  startLine,
  endLine,
  kind,
  signature,
  depth,
}: OutlineEntry): OutlineSymbol {
  return depth > 0
    ? [qualifiedName, startLine, endLine, kind, signature, depth]
    : [qualifiedName, startLine, endLine, kind, signature];
}

export function fileOutlineOutput(
  { path, language, entries }: FileOutline,
  maxBytes = OUTLINE_PATH_BYTES,
): Static<typeof FILE_OUTLINE_SCHEMA> {
  const symbols = takeRecords(entries.map(outlineSymbol), maxBytes);
  const omitted = entries.length - symbols.length;
  return {
    path,
    symbols,
    ...countField("omittedSymbols", omitted),
    ...(language === "unsupported" ? { unsupported: true } : {}),
    ...(omitted > 0 ? CUT : {}),
  };
}

function directoryFile(file: DirectoryFile): Static<typeof DIRECTORY_FILE_SCHEMA> | FailedItem {
  if ("failure" in file) return failedItem(file.path, file.failure);
  return {
    path: file.path,
    symbols: file.entries.map(({ qualifiedName, startLine, endLine, kind, depth }) =>
      depth > 0
        ? [qualifiedName, startLine, endLine, kind, null, depth]
        : [qualifiedName, startLine, endLine, kind],
    ),
    ...countField("omittedSymbols", file.omittedSymbols),
  };
}

export function directoryOutput(
  directory: DirectoryOutline,
  maxBytes = OUTLINE_PATH_BYTES,
): Static<typeof DIRECTORY_OUTLINE_SCHEMA> {
  const files = takeRecords(directory.files.map(directoryFile), maxBytes);
  const omitted = directory.files.length - files.length;
  return {
    path: directory.path,
    files,
    ...countField("unscannedFiles", directory.unscannedFiles),
    ...countField("omittedFiles", omitted),
    ...(omitted > 0 ? CUT : {}),
  };
}

function defOutput({ path, entry, bodyIndex }: ReportedDef): DefOutput {
  const symbol = outlineSymbol(entry);
  return bodyIndex === undefined ? [path, symbol] : [path, symbol, bodyIndex];
}

function refOutput({ path, enclosing, isOverloaded, lines }: RefGroup): RefOutput {
  const rows = lines.map(([line, snippet]): [number, string] => [line, snippet]);
  if (!enclosing) return [path, null, rows];
  const { qualifiedName, startLine, endLine, kind, signature } = enclosing;
  return isOverloaded
    ? [path, [qualifiedName, startLine, endLine, kind, signature], rows]
    : [path, [qualifiedName, startLine, endLine, kind], rows];
}

/** Leading reference groups that fit in `maxBytes`. The last one may keep only its leading lines. */
function takeRefs(refs: readonly RefOutput[], maxBytes: number): RefOutput[] {
  const taken = takeRecords(refs, maxBytes);
  const next = refs[taken.length];
  if (next) {
    const [path, enclosing, rows] = next;
    const used = taken.reduce(
      (total, ref) => total + recordBytes(ref),
      recordBytes([path, enclosing, []]),
    );
    const fitting = takeRecords(rows, maxBytes - used);
    if (fitting.length > 0) taken.push([path, enclosing, fitting]);
  }
  return taken;
}

function countRefLines(refs: readonly RefOutput[]): number {
  return refs.reduce((total, [, , rows]) => total + rows.length, 0);
}

function queryOutputs(
  queries: readonly QueryReport[],
  indexBytes: number,
): {
  readonly results: QueryOutput[];
  readonly truncated: boolean;
} {
  const records = queries.map(({ defs, refs }) => ({
    defs: defs?.map(defOutput),
    refs: refs?.map(refOutput),
  }));
  const sizeOf = (list: readonly unknown[] = []) =>
    list.reduce<number>((total, record) => total + recordBytes(record), 0);
  const budgets = splitBudget(
    records.flatMap(({ defs, refs }) => [sizeOf(defs), sizeOf(refs)]),
    indexBytes,
  );
  let truncated = false;
  const results = queries.map((report, i): QueryOutput => {
    const all = records[i];
    const defs = all.defs && takeRecords(all.defs, budgets[2 * i]);
    const refs = all.refs && takeRefs(all.refs, budgets[2 * i + 1]);
    const cutDefs = (all.defs?.length ?? 0) - (defs?.length ?? 0);
    const cutRefs = countRefLines(all.refs ?? []) - countRefLines(refs ?? []);
    if (cutDefs + cutRefs > 0) truncated = true;
    return {
      query: report.query,
      ...(defs ? { defs } : {}),
      ...(refs ? { refs } : {}),
      ...countField("omittedDefs", report.omittedDefs + cutDefs),
      ...countField("omittedRefs", report.omittedRefs + cutRefs),
    };
  });
  return { results, truncated };
}

export function locateOutput(
  report: LocateReport,
  format: RowFormat,
  indexBytes = LOCATE_INDEX_BYTES,
): ScriptOutput<"locate"> {
  const { results, truncated } = queryOutputs(report.queries, indexBytes);
  // Index and body budgets are independent. If a definition was cut, keep its body only when
  // another returned definition points to it. The tuples here belong to this result.
  const byBody = Map.groupBy(
    results.flatMap((query) => query.defs ?? []),
    (def) => def[2],
  );
  let nextIndex = 0;
  let omittedBodies = report.omittedBodies;
  const bodies = report.bodies?.flatMap((body, index) => {
    const defs = byBody.get(index);
    if (!defs) {
      omittedBodies += body.definitionCount;
      return [];
    }
    for (const def of defs) def[2] = nextIndex;
    nextIndex++;
    return [
      {
        path: body.path,
        ...sourceRows(body.lines, body.start, format),
        ...(body.truncated ? CUT : {}),
      },
    ];
  });
  const isCut = truncated || omittedBodies > 0 || bodies?.some((body) => body.truncated);
  return {
    results,
    ...(bodies ? { bodies } : {}),
    ...countField("omittedBodies", omittedBodies),
    ...(report.scanLimit !== undefined ? { scanLimit: report.scanLimit } : {}),
    ...(report.parseLimit !== undefined ? { parseLimit: report.parseLimit } : {}),
    ...(report.matchLimit ? { matchLimit: true } : {}),
    ...(report.failedFiles.length > 0
      ? {
          failedFiles: report.failedFiles.map((failure) => failedItem(failure.path ?? "", failure)),
        }
      : {}),
    ...(isCut ? CUT : {}),
  };
}
