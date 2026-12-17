/** Codes for failures a caller can act on. Shared meanings keep the spelling `@criogaid/pi-hashline-edit` uses. */
export type ErrorCode =
  | "BATCH_FAILED"
  | "FILESYSTEM_ERROR"
  | "FILE_TOO_LARGE"
  | "INVALID_ARGUMENTS"
  | "NOT_REGULAR_FILE"
  | "OFFSET_PAST_END"
  | "PATH_NOT_FOUND"
  | "UNCLASSIFIED"
  | "UNSUPPORTED_ENCODING"
  | "UNSUPPORTED_TEXT";

/** Facts a script needs to recover, beside the code and message. */
export interface ErrorFacts {
  readonly path?: string;
  readonly maxBytes?: number;
}

export interface Failure extends ErrorFacts {
  readonly error: ErrorCode;
  readonly message: string;
}

/** A failure classified where its cause is known. `message` starts with the code; `detail` leaves it out. */
export class CodeMapError extends Error {
  readonly code: ErrorCode;
  readonly detail: string;
  readonly facts: ErrorFacts;

  constructor(code: ErrorCode, detail: string, facts: ErrorFacts = {}) {
    super(`${code}: ${detail}`);
    this.name = "CodeMapError";
    this.code = code;
    this.detail = detail;
    this.facts = facts;
  }
}

/** Errors without a known cause stay `UNCLASSIFIED`; their message is never parsed for a type. */
export function failureOf(err: unknown): Failure {
  if (err instanceof CodeMapError) return { error: err.code, message: err.detail, ...err.facts };
  return { error: "UNCLASSIFIED", message: err instanceof Error ? err.message : String(err) };
}

export function formatFailure({ error, message }: Failure): string {
  return error === "UNCLASSIFIED" ? message : `${error}: ${message}`;
}
