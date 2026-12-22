import { StringEnum } from "@earendil-works/pi-ai";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

/** Pi's provider-portable string enum (`{ type: "string", enum }`), typed with this package's TypeBox. */
function stringEnum<T extends readonly string[]>(values: T) {
  return Type.Unsafe<T[number]>(StringEnum(values));
}

// Input limits count characters; output budgets (`*Bytes`) count UTF-8 bytes.
export const LIMITS = {
  operations: 50,
  dependencies: 100,
  selectedIds: 5,
  summaryItems: 20,
  summaryBytes: 8_000,
  jsonDepth: 32,
  subjectChars: 240,
  descriptionChars: 8_000,
  progressChars: 2_000,
  skipReasonChars: 500,
  labelChars: 160,
  refChars: 40,
  taskJsonChars: 16_000,
  outputBytes: 24_000,
  contextBytes: 6_000,
  contextFieldChars: 800,
} as const;
export const TASK_STATUSES = ["pending", "in_progress", "completed", "skipped"] as const;
export const DEFAULT_TASK_STATUS = TASK_STATUSES[0];
const StatusSchema = stringEnum(TASK_STATUSES);
const IdSchema = Type.String({
  pattern: "^[1-9][0-9]*$",
  maxLength: String(Number.MAX_SAFE_INTEGER).length,
});
const text = (maxLength: number) => ({
  ...Type.String({ minLength: 1, pattern: "\\S" }),
  maxLength,
});
const MetadataSchema = Type.Record(Type.String(), Type.Unknown());
/** Batch-local name for a task created earlier in the same request. Never stored; starts with a letter so it cannot be an ID. */
const RefSchema = Type.String({ pattern: "^[A-Za-z][A-Za-z0-9_-]*$", maxLength: LIMITS.refChars });
// Enforce uniqueness at runtime in parseRead/validateTaskFields instead of JSON Schema
// `uniqueItems`: OpenAI Codex strict schema compilation rejects `uniqueItems`.
const DependenciesSchema = Type.Array(IdSchema, { maxItems: LIMITS.dependencies });
const RequestDependenciesSchema = Type.Array(Type.Union([IdSchema, RefSchema]), {
  maxItems: LIMITS.dependencies,
});
const requiredFields = {
  subject: text(LIMITS.subjectChars),
  description: text(LIMITS.descriptionChars),
};
const optionalFields = {
  progress: text(LIMITS.progressChars),
  skipReason: text(LIMITS.skipReasonChars),
  owner: text(LIMITS.labelChars),
  activeForm: text(LIMITS.labelChars),
  metadata: MetadataSchema,
};
export const TaskSchema = Type.Object(
  {
    id: IdSchema,
    ...requiredFields,
    status: StatusSchema,
    dependsOn: DependenciesSchema,
    progress: Type.Optional(optionalFields.progress),
    skipReason: Type.Optional(optionalFields.skipReason),
    owner: Type.Optional(optionalFields.owner),
    activeForm: Type.Optional(optionalFields.activeForm),
    metadata: Type.Optional(optionalFields.metadata),
  },
  { additionalProperties: false },
);
const CreateSchema = Type.Object(
  {
    ...requiredFields,
    status: Type.Optional({ ...StatusSchema, default: DEFAULT_TASK_STATUS }),
    dependsOn: Type.Optional(RequestDependenciesSchema),
    progress: Type.Optional(Type.Union([optionalFields.progress, Type.Null()])),
    skipReason: Type.Optional(Type.Union([optionalFields.skipReason, Type.Null()])),
    owner: Type.Optional(Type.Union([optionalFields.owner, Type.Null()])),
    activeForm: Type.Optional(Type.Union([optionalFields.activeForm, Type.Null()])),
    metadata: Type.Optional(Type.Union([optionalFields.metadata, Type.Null()])),
  },
  { additionalProperties: false },
);
const UpdateSchema = Type.Partial(CreateSchema, { additionalProperties: false });
const CreateOperationSchema = Type.Object(
  { action: Type.Literal("create"), ref: Type.Optional(RefSchema), task: CreateSchema },
  { additionalProperties: false },
);
const UpdateOperationSchema = Type.Object(
  { action: Type.Literal("update"), id: Type.Union([IdSchema, RefSchema]), set: UpdateSchema },
  { additionalProperties: false },
);
const DeleteOperationSchema = Type.Object(
  { action: Type.Literal("delete"), id: Type.Union([IdSchema, RefSchema]) },
  { additionalProperties: false },
);
const OPERATION_SCHEMAS = {
  create: CreateOperationSchema,
  update: UpdateOperationSchema,
  delete: DeleteOperationSchema,
} as const;
export const WriteSchema = Type.Object(
  {
    operations: Type.Array(
      Type.Union([CreateOperationSchema, UpdateOperationSchema, DeleteOperationSchema]),
      {
        minItems: 1,
        maxItems: LIMITS.operations,
      },
    ),
  },
  { additionalProperties: false },
);
export const ReadSchema = Type.Object(
  {
    view: Type.Optional(stringEnum(["summary", "details"] as const)),
    scope: Type.Optional(stringEnum(["active", "all"] as const)),
    afterId: Type.Optional(IdSchema),
    ids: Type.Optional(Type.Array(IdSchema, { minItems: 1, maxItems: LIMITS.selectedIds })),
  },
  { additionalProperties: false },
);
export type Task = Readonly<Static<typeof TaskSchema>>;
export type TaskStatus = Task["status"];
export type WriteInput = Static<typeof WriteSchema>;
export type TaskOperation = WriteInput["operations"][number];
export type ReadInput = Static<typeof ReadSchema>;
export type TaskPatch = Extract<TaskOperation, { action: "update" }>["set"];

const ErrorCodeSchema = stringEnum([
  "INVALID_ARGUMENTS",
  "NOT_FOUND",
  "INVALID_GRAPH",
  "ABORTED",
  "STORAGE_ERROR",
] as const);
export class TaskError extends Error {
  readonly code: Static<typeof ErrorCodeSchema>;
  readonly field: string;
  readonly index?: number;
  readonly id?: string;

  constructor(
    code: Static<typeof ErrorCodeSchema>,
    field: string,
    rule: string,
    options: ErrorOptions & { index?: number; id?: string } = {},
  ) {
    const recovery =
      code === "STORAGE_ERROR"
        ? "In-memory task state unchanged. Disk state uncertain. Reload the session and verify before retrying creates."
        : "Task state unchanged.";
    super(`${field}: ${rule}. ${recovery}`, options);
    this.code = code;
    this.field = field;
    this.index = options.index;
    this.id = options.id;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkSchema<S extends TSchema>(schema: S, value: unknown, field: string): Static<S> {
  if (!Value.Check(schema, value)) {
    const error = Value.Errors(schema, value)[0];
    const suffix =
      error?.keyword === "additionalProperties"
        ? `/${error.params.additionalProperties.join(",")}`
        : "";
    throw new TaskError(
      "INVALID_ARGUMENTS",
      `${field}${error?.instancePath ?? ""}${suffix}`,
      // TypeBox reports an unexpected key as a false schema at that key; say what it means.
      error?.keyword === "boolean"
        ? "is not an allowed field"
        : (error?.message ?? "must match the declared schema"),
    );
  }
  return value;
}

export function validate<S extends TSchema>(schema: S, value: unknown, field: string): Static<S> {
  return checkSchema(schema, toPlainJson(value, field), field);
}

function assertUniqueItems(values: readonly string[], field: string): void {
  if (new Set(values).size !== values.length)
    throw new TaskError("INVALID_ARGUMENTS", field, "must not contain duplicate items");
}

export function parseRead(value: unknown): ReadInput {
  const input = validate(ReadSchema, value, "query");
  if (input.view === "details") {
    if (!input.ids || input.scope !== undefined || input.afterId !== undefined)
      throw new TaskError(
        "INVALID_ARGUMENTS",
        "query",
        "details requires ids and forbids scope and afterId",
      );
    assertUniqueItems(input.ids, "query/ids");
  } else if (input.ids !== undefined) {
    throw new TaskError("INVALID_ARGUMENTS", "ids", "is only allowed with view details");
  }
  return input;
}

/** Validate once and return a plain copy so later reads cannot observe a value that changes or throws. */
function toPlainJson(value: unknown, field: string): unknown {
  try {
    return cloneJsonValue(value, field, new Set());
  } catch (error) {
    if (error instanceof TaskError) throw error;
    // Inspecting hostile values (throwing getters or proxy traps) must fail closed, not escape as a raw error.
    throw new TaskError("INVALID_ARGUMENTS", field, "must contain readable JSON values", {
      cause: error,
    });
  }
}
function cloneJsonValue(value: unknown, field: string, ancestors: Set<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  // Negative zero would persist as 0, so the live and restored state would differ.
  if (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)) return value;
  if (typeof value !== "object" || ancestors.has(value) || ancestors.size >= LIMITS.jsonDepth)
    throw new TaskError(
      "INVALID_ARGUMENTS",
      field,
      `must contain finite, acyclic JSON values within ${LIMITS.jsonDepth} nesting levels`,
    );
  if (
    // Read toJSON directly instead of checking `in`: a Proxy whose get trap throws must fail here.
    typeof (value as { toJSON?: unknown }).toJSON === "function" ||
    (!Array.isArray(value) &&
      Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null)
  )
    throw new TaskError("INVALID_ARGUMENTS", field, "must contain only JSON objects and arrays");
  if (Array.isArray(value)) {
    const keys = Object.keys(value);
    if (keys.length !== value.length || keys.some((key, index) => key !== String(index)))
      throw new TaskError(
        "INVALID_ARGUMENTS",
        field,
        "must contain arrays whose enumerable keys are exactly their indices",
      );
  }
  ancestors.add(value);
  const copy = Array.isArray(value)
    ? value.map((child) => cloneJsonValue(child, field, ancestors))
    : Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, cloneJsonValue(child, field, ancestors)]),
      );
  ancestors.delete(value);
  return copy;
}

export function validateTaskFields(patch: TaskPatch, field: string): void {
  // TypeBox counts graphemes; JSON Schema consumers count code points. Enforce the portable bound here.
  for (const key of [
    "subject",
    "description",
    "progress",
    "skipReason",
    "owner",
    "activeForm",
  ] as const) {
    const value = patch[key];
    const limit = TaskSchema.properties[key].maxLength;
    if (typeof value === "string" && Array.from(value).length > limit)
      throw new TaskError(
        "INVALID_ARGUMENTS",
        `${field}/${key}`,
        `must contain at most ${limit} Unicode code points`,
      );
  }
  if (patch.dependsOn) assertUniqueItems(patch.dependsOn, `${field}/dependsOn`);
}

/**
 * A union reports only its first branch's failure ("requires task" for a bad update). Validate each operation
 * against the branch its `action` names so the error points at the real problem.
 */
function checkOperations(value: unknown): void {
  const operations = isRecord(value) ? value.operations : undefined;
  if (!Array.isArray(operations)) return;
  for (const [index, operation] of operations.entries()) {
    if (!isRecord(operation)) continue;
    const field = `write/operations/${index}`;
    const branch =
      typeof operation.action === "string" && Object.hasOwn(OPERATION_SCHEMAS, operation.action)
        ? // Object.hasOwn checked that the action names one of the schemas.
          OPERATION_SCHEMAS[operation.action as keyof typeof OPERATION_SCHEMAS]
        : undefined;
    if (!branch)
      throw new TaskError(
        "INVALID_ARGUMENTS",
        `${field}/action`,
        "must be one of create, update, delete",
      );
    checkSchema(branch, operation, field);
  }
}

export function parseWrite(value: unknown): WriteInput {
  value = toPlainJson(value, "write");
  checkOperations(value);
  const input = checkSchema(WriteSchema, value, "write");
  for (const [index, op] of input.operations.entries()) {
    const patch = op.action === "create" ? op.task : op.action === "update" ? op.set : undefined;
    if (patch) validateTaskFields(patch, `operations/${index}`);
  }
  return input;
}

export const SummarySchema = Type.Object(
  {
    id: IdSchema,
    subject: TaskSchema.properties.subject,
    status: StatusSchema,
    owner: TaskSchema.properties.owner,
    blockedBy: Type.Array(IdSchema),
  },
  { additionalProperties: false },
);
export const SummaryPageSchema = Type.Object(
  {
    view: Type.Literal("summary"),
    scope: Type.Union([Type.Literal("active"), Type.Literal("all")]),
    tasks: Type.Array(SummarySchema),
    total: Type.Integer(),
    omitted: Type.Integer(),
    nextAfterId: Type.Optional(IdSchema),
  },
  { additionalProperties: false },
);
export const DetailPageSchema = Type.Object(
  {
    view: Type.Literal("details"),
    tasks: Type.Array(
      Type.Object(
        { ...TaskSchema.properties, blockedBy: Type.Array(IdSchema) },
        { additionalProperties: false },
      ),
    ),
    nextIds: Type.Array(IdSchema),
  },
  { additionalProperties: false },
);
export const WriteResultSchema = Type.Object(
  {
    changed: Type.Boolean(),
    outcomes: Type.Array(
      Type.Object(
        {
          action: Type.Union([
            Type.Literal("create"),
            Type.Literal("update"),
            Type.Literal("delete"),
          ]),
          id: IdSchema,
          ref: Type.Optional(RefSchema),
          released: Type.Optional(Type.Array(IdSchema)),
          changed: Type.Boolean(),
        },
        { additionalProperties: false },
      ),
    ),
    active: SummaryPageSchema,
    nextReady: Type.Optional(SummarySchema),
  },
  { additionalProperties: false },
);
export const FailureSchema = Type.Object(
  {
    error: ErrorCodeSchema,
    field: Type.String(),
    message: Type.String(),
    index: Type.Optional(Type.Integer({ minimum: 0, maximum: LIMITS.operations - 1 })),
    id: Type.Optional(IdSchema),
    active: Type.Optional(SummaryPageSchema),
  },
  { additionalProperties: false },
);
export type Failure = Static<typeof FailureSchema>;
