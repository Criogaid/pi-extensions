import { LOGFMT_ERROR_KEY_SOURCE } from "./ansi.ts";

export const COMPILER_DIAG_LINE_RE =
  /(?::\d+(?::\d+)?:\s*(?:(?:fatal\s+)?(?:error|warning|note|help)\s*:|undefined:|cannot\s|imported and not used|declared and not used|syntax error|redeclared\s|no new variables|too many\s|not enough\s|invalid\s|expected\s|unknown\s|missing\s|type mismatch|cannot find\s|unrecognized\s|unresolved\s)|\b(?:error|warning)\s+(?:TS|CS)\d{4}:|^\s*-->\s+\S+:\d+:\d+|^make(?:\[\d+\])?:\s*\*\*\*|^(?:error|warning)\[E\d+\]:)/i;

export const TEST_FAIL_SIGNAL_RE =
  /(?:--- FAIL:|^\s*FAIL\b|AssertionError|Expected:|Received:|panic:|Traceback|Error:|FAILED\b)/;
export const TIMESTAMP_LOG_RE =
  /^(?:\d{4}[/-]\d{2}[/-]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s+)/;

export const INLINE_PROGRESS_DIAG_RE = new RegExp(
  `\\b(?:error|err|warning|warn|wrn|fatal|ftl|panic|crit|critical|emerg|emergency|alert|severe|failed|exception)\\b(?=$|[:!\\s\\]\\[])|${LOGFMT_ERROR_KEY_SOURCE}|(?:Error|Exception)\\s*:`,
  "i",
);
