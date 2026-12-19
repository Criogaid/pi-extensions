import { isDiagnosticLine } from "./line-signals.ts";

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_DCS_RE = /\x1b[PX^_][^\x1b]*\x1b\\/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// Strip ECMA-48 nF sequences with intermediate bytes (e.g. `tput sgr0` `\x1b(B`) and 2-byte Fp/Fe/Fs
// sequences (e.g. `tput sc`/`rc` `\x1b7`/`\x1b8`, keypad `\x1b=`/`\x1b>`, reset `\x1bc`).
const ANSI_ESC_RE = /\x1b(?:[ -/]+[0-~]|[0-Z\\^-~])/g;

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
export function cleanTerminalText(input: string): CleanTerminalResult {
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
        if (isDiagnosticLine(nonEmpty[i]) && nonEmpty[i] !== last) {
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
