/**
 * Tool failures return `isError: true` with a `structuredContent` object of this shape, so a
 * CodeMode script can branch on `error` across every plugin's tools.
 */

/** Codes with the same meaning in every plugin. Plugin-specific codes stay in their package. */
export const SHARED_ERROR_CODES = {
  /** The arguments do not satisfy the tool's schema or rules. */
  INVALID_ARGUMENTS: "INVALID_ARGUMENTS",
  /** A configuration file is invalid. */
  INVALID_CONFIG: "INVALID_CONFIG",
  /** The call was cancelled. */
  ABORTED: "ABORTED",
  /** A write to session or file storage failed. */
  STORAGE_ERROR: "STORAGE_ERROR",
} as const;

export type SharedErrorCode = (typeof SHARED_ERROR_CODES)[keyof typeof SHARED_ERROR_CODES];

/** JSON facts about a failure. `field` names the argument path; `index` the failing batch item. */
export interface ErrorFacts {
  readonly field?: string;
  readonly index?: number;
  readonly [key: string]: unknown;
}

export interface ErrorPayload extends ErrorFacts {
  /** UPPER_SNAKE code. */
  readonly error: string;
  readonly message: string;
}

/** Build the structured failure; facts never replace `error` or `message`. */
export function errorPayload(code: string, message: string, facts?: ErrorFacts): ErrorPayload {
  return { ...facts, error: code, message };
}
