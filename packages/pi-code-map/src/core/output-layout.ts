export interface SourceSpan {
  /** UTF-16 offsets in the file block, excluding the newline after its final row. */
  readonly start: number;
  readonly end: number;
  readonly firstLine: number;
  readonly lastLine: number;
}

export interface FileLayout {
  readonly path: string;
  readonly source?: {
    readonly anchors: boolean;
    readonly spans: readonly SourceSpan[];
  };
}

export interface FilePlacement extends FileLayout {
  /** UTF-16 offset of the file block in the complete output. */
  readonly offset: number;
}

export interface OutputBlock {
  readonly text: string;
  readonly file?: FileLayout;
}

export const FILE_BLOCK_SEPARATOR = "\n\n";

/** Keep file positions alongside the exact text assembled for the model. */
export function joinFileBlocks(
  blocks: readonly OutputBlock[],
  prefix = "",
): {
  readonly text: string;
  readonly files: readonly FilePlacement[];
} {
  const files: FilePlacement[] = [];
  let offset = prefix.length;
  const texts = blocks.map(({ text, file }) => {
    if (file) files.push({ ...file, offset });
    offset += text.length + FILE_BLOCK_SEPARATOR.length;
    return text;
  });
  return { text: blocks.length > 0 ? prefix + texts.join(FILE_BLOCK_SEPARATOR) : "", files };
}
