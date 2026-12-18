export interface OutlineEntry {
  /** Kind shared by every language (`class`, `method`, `const`), or the parser's node type where none is certain. */
  readonly kind: string;
  readonly name: string;
  readonly qualifiedName: string;
  readonly signature: string;
  readonly startLine: number;
  readonly endLine: number;
  /** Optional 0-based UTF-16 column where the declaration begins on `startLine` (resolves same-line enclosing symbols). */
  readonly startCol?: number;
  /** Optional 0-based UTF-16 column where the declaration ends on `endLine` (resolves same-line enclosing symbols). */
  readonly endCol?: number;
  /** 1-based line where the symbol's declaring identifier appears (may differ from `startLine` when decorated or multiline). */
  readonly nameLine: number;
  /** Optional 0-based UTF-16 start column of the declaring identifier on `nameLine`. */
  readonly nameCol?: number;
  /** Optional 0-based UTF-16 end column of the declaring identifier on `nameLine` (`Infinity` if multiline). */
  readonly nameEndCol?: number;
  /** Exact 0-based UTF-16 `[startCol, endCol)` spans of AST parameter bindings matching this symbol's own name, keyed by 1-based line number. */
  readonly paramSelfBindingSpans?: Readonly<
    Record<number, ReadonlyArray<readonly [number, number]>>
  >;
  /** Optional disjoint source spans owned by this entry for reference attribution (e.g. positional Go multi-name `const a, b = exprA, exprB`). */
  readonly attrSpans?: ReadonlyArray<{
    readonly startLine: number;
    readonly endLine: number;
    readonly startCol: number;
    readonly endCol?: number;
  }>;
  /** 1-based start line of contiguous attached doc comments immediately preceding this declaration, if any. */
  readonly docStartLine?: number;
  readonly depth: number;
}

export interface FileOutline {
  readonly path: string;
  readonly language: string;
  readonly totalLines: number;
  readonly totalSymbols: number;
  readonly filter?: string;
  readonly entries: readonly OutlineEntry[];
  /** Transient source text returned only when `includeSource: true` and read from disk on a cache miss. */
  readonly source?: string;
}
