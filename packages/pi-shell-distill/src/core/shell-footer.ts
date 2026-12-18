/** Final line of Pi's shell tools for a command that did not exit with code 0. */
const SHELL_STATUS =
  "Command (?:exited with code \\d+[\\s\\S]*|timed out after [\\d.]+ seconds[^\\r\\n]*|aborted|terminated without an exit code)";
const SHELL_TRUNCATION =
  "\\[(?:Showing (?:lines \\d+-\\d+ of \\d+(?: \\([^)\\r\\n]+ limit\\))?|last [^\\r\\n]+ of line \\d+ \\(line is [^)\\r\\n]+\\))\\. (?:Full output:|Could not save the full output:)|Full output:)[^\\r\\n]*\\]";
/** Pi's truncation and status footers (current and legacy 1.5.2), preserved verbatim at the end of output. */
const SHELL_FOOTER_RE = new RegExp(
  `\\r?\\n\\r?\\n(?:${SHELL_TRUNCATION}(?:\\r?\\n\\r?\\n${SHELL_STATUS})?|${SHELL_STATUS})$`,
);

/** Split raw shell output into its body and Pi's trailing footer, which is empty when there is none. */
export function splitShellFooter(rawText: string): {
  readonly body: string;
  readonly footer: string;
} {
  const index = SHELL_FOOTER_RE.exec(rawText)?.index ?? rawText.length;
  return { body: rawText.slice(0, index), footer: rawText.slice(index) };
}

/** Strip any trailing Pi truncation or status footer from raw shell output before backup verification. */
export function stripShellFooter(rawText: string): string {
  return splitShellFooter(rawText).body;
}
