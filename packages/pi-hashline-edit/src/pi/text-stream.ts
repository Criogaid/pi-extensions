/**
 * Stream UTF-8 from files for read and grep.
 *
 * @module pi-hashline-edit/pi
 */
import { createUtf8Decoder, Utf8DecodingError, type Utf8Decoding } from "../core/text.ts";
import { readFileRevision, readFileToEnd } from "./file-read.ts";

interface TextConsumer {
  readonly onChunk?: (text: string) => void | Promise<void>;
  readonly decoding?: Utf8Decoding;
}

/** Scan a file to EOF and return the revision of the actual bytes read. */
export async function scanTextFile(
  path: string,
  { signal, ...options }: TextConsumer & { readonly signal: AbortSignal },
) {
  const consumer = createTextConsumer(options);
  const revision = await readFileRevision(path, signal, { extent: "eof", ...consumer });
  return { revision, ...consumer.status() };
}

function createTextConsumer({ onChunk, decoding = "strict" }: TextConsumer) {
  const decode = createUtf8Decoder();
  // Strict decoding always decides validity. Lossy decoding needs a chunk consumer.
  const lossy =
    decoding === "lossy" && onChunk ? { decode: createUtf8Decoder("lossy"), onChunk } : undefined;
  let hasNul = false;
  let decodingError: Utf8DecodingError | undefined;
  /** Strict text of a chunk, or of the final flush without bytes; undefined once malformed. */
  const decodeStrict = (bytes?: Buffer): string | undefined => {
    if (decodingError) return undefined;
    try {
      return decode(bytes, bytes !== undefined);
    } catch (error) {
      if (!(error instanceof Utf8DecodingError)) throw error;
      decodingError = error;
      return undefined;
    }
  };
  return {
    onChunk(bytes: Buffer) {
      hasNul ||= bytes.includes(0);
      // NUL takes precedence even when an earlier chunk contained malformed UTF-8.
      if (hasNul) return;
      const text = decodeStrict(bytes);
      if (lossy) {
        const { decode, onChunk } = lossy;
        return onChunk(decode(bytes, true));
      }
      if (text !== undefined) return onChunk?.(text);
    },
    onEnd() {
      if (hasNul) return;
      let tail = decodeStrict();
      if (lossy) tail = lossy.decode();
      if (tail) return onChunk?.(tail);
    },
    status() {
      // The caller checks the file observation before reporting an encoding error.
      if (decoding === "strict" && !hasNul && decodingError) throw decodingError;
      return { hasNul, validUtf8: !decodingError };
    },
  };
}

interface ScannedLine {
  readonly number: number;
  readonly byteLength: number;
  readonly carriageReturns: number;
  readonly text: string;
  readonly ending: "" | "\n" | "\r\n";
}

/** A bound on the bytes retained per line, and what receives a selected line beyond it. */
interface LineBound {
  readonly maxBytes: number;
  /** Called for a selected line longer than maxBytes, in place of onLine. */
  readonly onExceeded: () => void;
}

/** Visit selected lines and count all lines in the file. */
export async function scanTextLines(
  path: string,
  select: (number: number) => boolean,
  onLine: (line: ScannedLine) => void,
  { signal, bound }: { readonly signal: AbortSignal; readonly bound?: LineBound },
) {
  const lines = createLineConsumer(select, onLine, bound);
  const consumer = createTextConsumer({ onChunk: lines.onChunk });
  await readFileToEnd(path, signal, consumer);
  if (consumer.status().hasNul) return { hasNul: true } as const;
  lines.finish();
  return { hasNul: false, totalLines: lines.totalLines, finalNewline: lines.finalNewline } as const;
}

/** Visit selected lines with lossy decoding and return the revision for grep to verify. */
export async function scanLossyTextLines(
  path: string,
  select: (number: number) => boolean,
  onLine: (line: ScannedLine) => void,
  signal: AbortSignal,
) {
  const lines = createLineConsumer(select, onLine);
  const { revision, hasNul } = await scanTextFile(path, {
    signal,
    decoding: "lossy",
    onChunk: lines.onChunk,
  });
  if (!hasNul) lines.finish();
  return revision;
}

function createLineConsumer(
  select: (number: number) => boolean,
  onLine: (line: ScannedLine) => void,
  bound?: LineBound,
) {
  const maxBytes = bound?.maxBytes ?? Infinity;
  let number = 1;
  let byteLength = 0;
  let carriageReturns = 0;
  let parts: string[] = [];
  let selected = select(number);
  let lastChar = "";
  let finalNewline = true;
  const emitLine = (ending: ScannedLine["ending"]) => {
    const terminatorCrBytes = ending === "\r\n" ? 1 : 0;
    const logicalBytes = byteLength - terminatorCrBytes;
    if (bound && logicalBytes > bound.maxBytes) bound.onExceeded();
    else {
      const text = parts.join("");
      onLine({
        number,
        byteLength: logicalBytes,
        carriageReturns: carriageReturns - terminatorCrBytes,
        text: terminatorCrBytes === 0 ? text : text.slice(0, -terminatorCrBytes),
        ending,
      });
    }
    carriageReturns = 0;
    byteLength = 0;
    parts = [];
    lastChar = "";
  };
  return {
    onChunk(text: string) {
      if (!text) return;
      finalNewline = text.endsWith("\n");
      let start = 0;
      while (start < text.length) {
        const lf = text.indexOf("\n", start);
        if (selected) {
          const end = lf === -1 ? text.length : lf;
          const fragment = text.slice(start, end);
          byteLength += Buffer.byteLength(fragment);
          let cr = 0;
          while ((cr = fragment.indexOf("\r", cr)) !== -1) {
            carriageReturns++;
            cr++;
          }
          if (fragment) lastChar = fragment[fragment.length - 1];
          // Keep one extra byte until the terminator decides whether a final CR is content.
          if (byteLength <= maxBytes + 1) parts.push(fragment);
          else parts = [];
        }
        if (lf === -1) break;
        if (selected) emitLine(lastChar === "\r" ? "\r\n" : "\n");
        selected = select(++number);
        start = lf + 1;
      }
    },
    finish() {
      if (!finalNewline && selected) emitLine("");
    },
    get totalLines() {
      return finalNewline ? number - 1 : number;
    },
    get finalNewline() {
      return finalNewline;
    },
  };
}
