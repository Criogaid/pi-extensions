/**
 * Terminal-safe text for renderers. Pi's `Text` component expands tabs and nothing else, so text
 * from a model, a file or a process reaches the terminal as is unless it passes through one of
 * these first.
 */

// C0 and C1 controls except tab and LF, Unicode line separators, and bidi controls.
const CONTROL =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
// CSI, OSC/DCS/SOS/PM/APC with their payload, and two-byte ESC sequences, in one pass so a bare
// ESC before a sequence cannot consume the next character.
const ESCAPE_SEQUENCE =
  /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|(?:\u001b[\]PX^_]|[\u0090\u0098\u009d-\u009f])[^\u0007\u009c\u001b]*(?:\u0007|\u009c|\u001b\\)?|\u001b[\u0020-\u007e]/g;
const LINE_SEPARATOR = /[\u2028\u2029]/g;
const ANY_CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
// Bidi embedding, override and isolate controls, and the LRM/RLM marks.
const BIDI = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * For multi-line content shown verbatim, such as source, command or subagent output: show each
 * control, Unicode line separator and bidi control character as `\uXXXX`, keeping tab and LF for
 * layout, so the text can neither drive the terminal nor reorder how it reads.
 */
export function escapeControls(text: string): string {
  return text.replace(CONTROL, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * For a single-line field, such as a task subject, a session name or an argument summary: drop
 * escape sequences whole, turn line breaks and tabs into spaces, and remove other control and
 * bidi characters, so the field cannot change the layout or how its neighbours read.
 */
export function sanitizeInline(text: string): string {
  return text
    .replace(ESCAPE_SEQUENCE, "")
    .replace(LINE_SEPARATOR, " ")
    .replace(ANY_CONTROL, (char) => (char === "\n" || char === "\r" || char === "\t" ? " " : ""))
    .replace(BIDI, "");
}
