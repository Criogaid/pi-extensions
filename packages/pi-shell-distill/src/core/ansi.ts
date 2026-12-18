const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_DCS_RE = /\x1b[PX^_][^\x1b]*\x1b\\/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// Strip ECMA-48 nF sequences with intermediate bytes (e.g. `tput sgr0` `\x1b(B`) and 2-byte Fp/Fe/Fs
// sequences (e.g. `tput sc`/`rc` `\x1b7`/`\x1b8`, keypad `\x1b=`/`\x1b>`, reset `\x1bc`).
const ANSI_ESC_RE = /\x1b(?:[ -/]+[0-~]|[0-Z\\^-~])/g;

/** Canonical structured error keys shared across JSON inspection (`hasStructuredErrorSignal`) and plain/logfmt regexes. */
export const ERROR_VALUE_KEYS = [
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
export const LOGFMT_ERROR_KEY_SOURCE = `(?:^|[\\s,;(\\[])(?:${ERROR_VALUE_KEYS.map((k) =>
  k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
).join("|")})\\s*=\\s*(?!(?:""|''|null|nil|<nil>|none|false|0)(?=$|[\\s,;\\])]))[^\\s,;\\])]`;

/** Patterns indicating an overwritten CR segment or diagnostic line carries an error/warning signal that must not be hidden. */
export const CR_ERROR_SIGNAL_RE = new RegExp(
  `(?:^|\\b)(?:error|err|warning|warn|fatal|panic|crit|critical|emerg|emergency|alert|severe|failed|exception|traceback)\\b(?=$|[:!\\s\\]\\[]|[+-]\\d+\\b)|${LOGFMT_ERROR_KEY_SOURCE}|(?:Error|Exception)\\s*:|^--- FAIL:`,
  "i",
);
export const SEVERE_LOG_LEVELS = new Set([
  "error",
  "err",
  "fatal",
  "panic",
  "crit",
  "critical",
  "emerg",
  "emergency",
  "alert",
  "severe",
  "warn",
  "warning",
]);
const STRUCTURED_MSG_SIGNAL_RE =
  /\b(?:error|err|fail|failed|panic|fatal|crit|critical|emerg|emergency|alert|severe|exception|assert|warn|warning)\b|(?:Error|Exception)\s*:/i;

function isPopulatedErrorValue(val: unknown): boolean {
  if (val === undefined || val === null || val === false) return false;
  if (typeof val === "string") return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === "object") return Object.keys(val as Record<string, unknown>).length > 0;
  return Boolean(val);
}

export const LOW_LOG_LEVELS = new Set([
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
  if (SEVERE_LOG_LEVELS.has(low) || SEVERE_LEVEL_PATTERN_RE.test(low)) return true;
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

function isSeverityFieldName(key: string): boolean {
  const k = key.toLowerCase();
  return (
    k === "level" ||
    k === "lvl" ||
    k === "@l" ||
    k === "@level" ||
    k === "severity" ||
    k === "severitytext" ||
    k === "severity_text" ||
    k === "severitynumber" ||
    k === "severity_number" ||
    k === "levelname" ||
    k === "level_name" ||
    k === "levelno" ||
    k === "log_level" ||
    k === "loglevel" ||
    k === "log.level" ||
    k === "priority" ||
    k === "prio"
  );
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
  const entries: Array<[string, unknown]> = Object.entries(rec);
  if (typeof rec.log === "object" && rec.log !== null && !Array.isArray(rec.log)) {
    const logObj = rec.log as Record<string, unknown>;
    if ("level" in logObj) entries.push(["log.level", logObj.level]);
  }
  for (const [key, val] of entries) {
    if (!isSeverityFieldName(key) || val === undefined || val === null) continue;
    const k = key.toLowerCase();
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
    if (typeof val === "string") {
      const low = val.trim().toLowerCase();
      if (LOW_LOG_LEVELS.has(low)) continue;
      return true;
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      // Only Pino/Bunyan low levels (10=trace, 20=debug, 30=info) are treated as safely collapsible.
      if (val === 10 || val === 20 || val === 30) continue;
      return true;
    }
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
  const MSG_KEY_SET = new Set(["msg", "message", "body", "text", "@m", "@mt"]);

  // Check case-insensitive severity fields (covering `.NET` `LogLevel: "Error"`, Serilog, Pino, OTel, syslog, Python `levelno`),
  // plus nested `log.level` and Cargo `compiler-message` `message.level`.
  const severityEntries: Array<[string, unknown]> = Object.entries(rec);
  if (typeof rec.log === "object" && rec.log !== null && !Array.isArray(rec.log)) {
    const logObj = rec.log as Record<string, unknown>;
    if ("level" in logObj) severityEntries.push(["log.level", logObj.level]);
  }
  if (
    rec.reason === "compiler-message" &&
    typeof rec.message === "object" &&
    rec.message !== null &&
    !Array.isArray(rec.message)
  ) {
    const cm = rec.message as Record<string, unknown>;
    if ("level" in cm) severityEntries.push(["level", cm.level]);
  }

  for (const [key, val] of severityEntries) {
    if (val === undefined || val === null) continue;
    const k = key.toLowerCase();
    if (isSeverityFieldName(key)) {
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
    if (MSG_KEY_SET.has(k) && typeof val === "string" && STRUCTURED_MSG_SIGNAL_RE.test(val)) {
      return true;
    }
  }

  if (hasErrorFields(rec)) return true;
  // Also inspect nested structured attribute maps (e.g. OpenTelemetry `attributes["exception.message"]`).
  for (const bag of [rec.attributes, rec.attrs, rec.fields]) {
    if (typeof bag === "object" && bag !== null && !Array.isArray(bag)) {
      if (hasErrorFields(bag as Record<string, unknown>)) return true;
    }
  }
  return false;
}

function isDiagnosticCrSegment(seg: string): boolean {
  if (CR_ERROR_SIGNAL_RE.test(seg)) return true;
  const trimmed = seg.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return hasStructuredErrorSignal(parsed as Record<string, unknown>);
      }
    } catch {
      // Not valid JSON
    }
  }
  return false;
}

export interface CleanTerminalResult {
  readonly text: string;
  readonly changed: boolean;
  /** True when bare CR (`\r`) progress overwrites actually discarded earlier characters on a line. */
  readonly hadCrOverwrite: boolean;
}

/**
 * Strip ANSI terminal escape sequences ONLY, leaving CRLF (`\r\n`) and bare `\r` bytes untouched.
 */
export function stripAnsiOnly(input: string): string {
  return input
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_DCS_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_ESC_RE, "");
}

/**
 * Strip ANSI terminal escape codes and collapse carriage-return progress overwrites,
 * distinguishing lossless ANSI/CRLF normalization from lossy bare-CR overwrites.
 * Overwritten CR segments carrying error/exception/severe-JSON diagnostics are preserved rather than hidden.
 */
export function cleanTerminalTextDetailed(input: string): CleanTerminalResult {
  const noAnsi = stripAnsiOnly(input);

  const normalized = noAnsi.replace(/\r\n/g, "\n");
  if (!normalized.includes("\r")) {
    return {
      text: normalized,
      changed: normalized !== input,
      hadCrOverwrite: false,
    };
  }

  let hadCrOverwrite = false;
  const text = normalized
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r");
      const nonEmpty = parts.filter((p) => p.length > 0);
      if (nonEmpty.length <= 1) {
        return nonEmpty[0] ?? "";
      }
      hadCrOverwrite = true;
      const last = nonEmpty[nonEmpty.length - 1];
      const preservedErrors: string[] = [];
      for (let i = 0; i < nonEmpty.length - 1; i++) {
        if (isDiagnosticCrSegment(nonEmpty[i]) && nonEmpty[i] !== last) {
          preservedErrors.push(nonEmpty[i]);
        }
      }
      if (preservedErrors.length > 0) {
        return `${preservedErrors.join("\n")}\n${last}`;
      }
      return last;
    })
    .join("\n");

  return {
    text,
    changed: text !== input,
    hadCrOverwrite,
  };
}

/**
 * Strip ANSI terminal escape codes and collapse carriage-return progress overwrites.
 */
export function cleanTerminalText(input: string): string {
  return cleanTerminalTextDetailed(input).text;
}
