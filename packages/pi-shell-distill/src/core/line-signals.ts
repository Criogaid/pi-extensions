import { isRecord, parseJsonRecordLine } from "./text.ts";

/** Canonical structured error keys shared across JSON inspection (`hasStructuredErrorSignal`) and plain/logfmt regexes. */
const ERROR_VALUE_KEYS = [
  "error",
  "err",
  "exception",
  "exc",
  "exc_info",
  "failure",
  "fail_reason",
  "failure_reason",
  "stderr",
  "err_msg",
  "error_msg",
  "error_message",
  "error_code",
  "fatal",
  "stack",
  "stacktrace",
  "stack_trace",
  "traceback",
  "cause",
  "error.message",
  "error.type",
  "error.stack",
  "exception.message",
  "exception.type",
  "exception.stacktrace",
  "@x",
] as const;

const ERROR_VALUE_KEY_SET: ReadonlySet<string> = new Set(ERROR_VALUE_KEYS);

/** Regex fragment matching any populated `key=value` logfmt field for `ERROR_VALUE_KEYS` (including dotted keys and `@x`). */
const LOGFMT_ERROR_KEY_SOURCE = `(?:^|[\\s,;(\\[])(?:${ERROR_VALUE_KEYS.map((k) =>
  k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
).join("|")})\\s*=\\s*(?!(?:""|''|null|nil|<nil>|none|false|0)(?=$|[\\s,;\\])]))[^\\s,;\\])]`;

/** Patterns indicating an overwritten CR segment or diagnostic line carries an error/warning signal that must not be hidden. */
export const CR_ERROR_SIGNAL_RE = new RegExp(
  `(?:^|\\b)(?:error|err|warning|warn|fatal|panic|crit|critical|emerg|emergency|alert|severe|failed|exception|traceback)\\b(?=$|[:!\\s\\]\\[]|[+-]\\d+\\b)|${LOGFMT_ERROR_KEY_SOURCE}|(?:Error|Exception)\\s*:|^--- FAIL:`,
  "i",
);
const MESSAGE_KEYS = new Set(["msg", "message", "body", "text", "@m", "@mt"]);
const STRUCTURED_MSG_SIGNAL_RE =
  /\b(?:error|err|fail|failed|panic|fatal|crit|critical|emerg|emergency|alert|severe|exception|assert|warn|warning)\b|(?:Error|Exception)\s*:/i;

function isPopulatedErrorValue(val: unknown): boolean {
  if (val === undefined || val === null || val === false) return false;
  if (typeof val === "string") return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === "object") return Object.keys(val).length > 0;
  return Boolean(val);
}

const LOW_LOG_LEVELS = new Set([
  "debug",
  "dbg",
  "trace",
  "trc",
  "verbose",
  "vrb",
  "info",
  "inf",
  "information",
  "notice",
  "fine",
  "finer",
  "finest",
]);

const SEVERE_LEVEL_PATTERN_RE =
  /^(?:warn|warning|error|err|fatal|ftl|crit|critical|emerg|emergency|alert|panic|severe)\d*$/;

/** Recognize severe string log levels, including Go `log/slog` signed offsets (`WARN+1`, `ERROR+4`, `ERROR-1`, `INFO+4`). */
function isSevereLevelString(low: string): boolean {
  if (SEVERE_LEVEL_PATTERN_RE.test(low)) return true;
  const slogM =
    /^(debug|info|warn|warning|error|err|fatal|ftl|crit|critical|emerg|emergency|alert|panic|severe)([+-]\d+)$/.exec(
      low,
    );
  if (!slogM) return false;
  const base = slogM[1];
  const offset = Number.parseInt(slogM[2], 10);
  if (base === "debug") return -4 + offset >= 4;
  if (base === "info") return offset >= 4;
  if (base === "warn" || base === "warning") return offset >= 0;
  // error/fatal/crit/etc. base >= 8: still >= WARN unless offset lowers below 4.
  return 8 + offset >= 4;
}

const SEVERITY_KEYS = new Set([
  "level",
  "lvl",
  "@l",
  "@level",
  "severity",
  "severitytext",
  "severity_text",
  "severitynumber",
  "severity_number",
  "levelname",
  "level_name",
  "levelno",
  "log_level",
  "loglevel",
  "log.level",
  "priority",
  "prio",
]);

/** The fields of a log record by lower-cased name, with nested `log.level`. */
function logFields(rec: Record<string, unknown>): Array<[key: string, value: unknown]> {
  const fields = Object.entries(rec);
  if (isRecord(rec.log) && "level" in rec.log) fields.push(["log.level", rec.log.level]);
  return fields
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => [key.toLowerCase(), value]);
}

function parseNumericToken(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && /^-?\d+(?:\.\d+)?$/.test(val.trim())) {
    const n = Number(val.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Determine whether a JSON log record carries any severity field whose value is NOT explicitly
 * a known low-severity level (debug/trace/info/verbose/notice). Used by `collapseTestLogFloods`
 * so unknown or non-low severity schemes are never silently grouped/omitted.
 */
export function hasUnrecognizedOrSevereLogLevel(rec: Record<string, unknown>): boolean {
  for (const [k, val] of logFields(rec)) {
    if (!SEVERITY_KEYS.has(k)) continue;
    if (k === "priority" || k === "prio") {
      // Syslog / journald PRIORITY: 0-4 are EMERG..WARNING, 5-7 are NOTICE..DEBUG.
      const n = parseNumericToken(val);
      if (n !== null) {
        if (n >= 5 && n <= 7) continue;
        return true;
      }
      if (typeof val === "string" && LOW_LOG_LEVELS.has(val.trim().toLowerCase())) continue;
      return true;
    }
    if (k === "severitynumber" || k === "severity_number") {
      const n = parseNumericToken(val);
      if (n !== null && n >= 1 && n <= 12) continue;
      return true;
    }
    if (k === "levelno") {
      const n = parseNumericToken(val);
      if (n !== null && n > 0 && n < 30) continue;
      return true;
    }
    if (typeof val === "string" && LOW_LOG_LEVELS.has(val.trim().toLowerCase())) continue;
    // Only Pino/Bunyan low levels (10=trace, 20=debug, 30=info) are treated as safely collapsible.
    if (val === 10 || val === 20 || val === 30) continue;
    return true;
  }
  return false;
}

function hasErrorFields(rec: Record<string, unknown>): boolean {
  for (const [key, val] of Object.entries(rec)) {
    const k = key.toLowerCase();
    if (ERROR_VALUE_KEY_SET.has(k) && isPopulatedErrorValue(val)) return true;
    // HTTP request logs may report failures with only a numeric status, independent of log severity.
    if (
      (k === "status" ||
        k === "statuscode" ||
        k === "status_code" ||
        k === "http.status_code" ||
        k === "http.response.status_code") &&
      typeof val === "number" &&
      Number.isFinite(val) &&
      val >= 400
    )
      return true;
  }
  return false;
}

/** Shared structured-JSON diagnostic check used by CR cleanup, DEBUG folding, test-log folding, and wide-line protection. */
export function hasStructuredErrorSignal(rec: Record<string, unknown>): boolean {
  // Check case-insensitive severity fields (covering `.NET` `LogLevel: "Error"`, Serilog, Pino, OTel, syslog, Python `levelno`),
  // plus nested `log.level` and Cargo `compiler-message` `message.level`.
  const fields = logFields(rec);
  if (rec.reason === "compiler-message" && isRecord(rec.message)) {
    fields.push(["level", rec.message.level]);
  }
  for (const [k, val] of fields) {
    if (SEVERITY_KEYS.has(k)) {
      if (k === "priority" || k === "prio") {
        // Syslog / journald PRIORITY 0-4 (EMERG..WARNING), numeric or string ("0".."4").
        const n = parseNumericToken(val);
        if (n !== null && n >= 0 && n <= 4) return true;
        if (typeof val === "string") {
          if (isSevereLevelString(val.trim().toLowerCase())) return true;
        }
        continue;
      }
      if (k === "severitynumber" || k === "severity_number") {
        // OpenTelemetry numeric severities (13-16=WARN, 17-20=ERROR, 21-24=FATAL).
        const n = parseNumericToken(val);
        if (n !== null && n >= 13) return true;
        continue;
      }
      if (k === "levelno") {
        // Python logging `levelno` (30=WARNING, 40=ERROR, 50=CRITICAL).
        const n = parseNumericToken(val);
        if (n !== null && n >= 30) return true;
        continue;
      }
      if (typeof val === "string") {
        if (isSevereLevelString(val.trim().toLowerCase())) return true;
      }
      // Pino/Bunyan numeric severities (40=warn, 50=error, 60=fatal).
      if (typeof val === "number" && Number.isFinite(val) && val >= 40) return true;
      continue;
    }
    if (MESSAGE_KEYS.has(k) && typeof val === "string" && STRUCTURED_MSG_SIGNAL_RE.test(val)) {
      return true;
    }
  }

  if (hasErrorFields(rec)) return true;
  // Also inspect nested structured attribute maps (e.g. OpenTelemetry `attributes["exception.message"]`).
  for (const bag of [rec.attributes, rec.attrs, rec.fields]) {
    if (isRecord(bag) && hasErrorFields(bag)) return true;
  }
  return false;
}

/** Whether a line reports an error or warning, as text or as a structured JSON log record. */
export function isDiagnosticLine(line: string): boolean {
  if (CR_ERROR_SIGNAL_RE.test(line)) return true;
  const record = parseJsonRecordLine(line);
  return record !== null && hasStructuredErrorSignal(record);
}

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
