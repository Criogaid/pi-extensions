import { extname } from "node:path";
import type { CompilerHost, Node } from "typescript";
import type { OutlineEntry } from "./outline/types.ts";

export const LOCAL_BUNDLE = "local";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export function supportsLocalBundle(path: string): boolean {
  return SOURCE_EXTENSIONS.has(extname(path).toLowerCase());
}

export async function findLocalDependencies(
  path: string,
  source: string,
  entries: readonly OutlineEntry[],
  selections: readonly OutlineEntry[],
): Promise<readonly OutlineEntry[]> {
  if (selections.length === 0) return [];

  const ts = await import("typescript");
  const fileName = `/source${extname(path).toLowerCase()}`;
  const target = ts.ScriptTarget.Latest;
  const file = ts.createSourceFile(fileName, source, target, true);
  const host: CompilerHost = {
    getSourceFile: (name) => (name === fileName ? file : undefined),
    fileExists: (name) => name === fileName,
    readFile: (name) => (name === fileName ? source : undefined),
    getCurrentDirectory: () => "/",
    getCanonicalFileName: (name) => name,
    getDefaultLibFileName: () => "",
    getNewLine: () => "\n",
    useCaseSensitiveFileNames: () => true,
    writeFile: () => undefined,
  };
  // Bind only the current snapshot so we never read another file or resolve declarations from a different version on disk.
  const program = ts.createProgram(
    [fileName],
    { target, allowJs: true, noLib: true, noResolve: true, types: [] },
    host,
  );
  const checker = program.getTypeChecker();
  const lineStarts = [0];
  for (let index = source.indexOf("\n"); index !== -1; index = source.indexOf("\n", index + 1)) {
    lineStarts.push(index + 1);
  }
  const spans = selections.map((entry) => ({
    start: lineStarts[entry.startLine - 1] + (entry.startCol ?? 0),
    end:
      entry.endCol === undefined
        ? (lineStarts[entry.endLine] ?? source.length)
        : lineStarts[entry.endLine - 1] + entry.endCol,
  }));
  const byNamePosition = new Map<number, OutlineEntry[]>();
  for (const entry of entries) {
    if (entry.nameCol === undefined) continue;
    const position = lineStarts[entry.nameLine - 1] + entry.nameCol;
    const matching = byNamePosition.get(position) ?? [];
    matching.push(entry);
    byNamePosition.set(position, matching);
  }

  const dependencies = new Set<OutlineEntry>();
  const selected = new Set(selections);
  function visit(node: Node): void {
    if (!spans.some((span) => node.end > span.start && node.pos < span.end)) return;
    if (
      (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) &&
      spans.some((span) => node.getStart(file) >= span.start && node.end <= span.end)
    ) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent)
        : checker.getSymbolAtLocation(node);
      // Read all declarations of a symbol together, including overloads, merged declarations, and values and types that share a name.
      for (const declaration of symbol?.declarations ?? []) {
        if (declaration.getSourceFile() !== file) continue;
        const name = ts.getNameOfDeclaration(declaration);
        if (!name || name === node) continue;
        for (const entry of byNamePosition.get(name.getStart(file)) ?? []) {
          if (!selected.has(entry)) dependencies.add(entry);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return [...dependencies].sort(
    (a, b) => a.startLine - b.startLine || (a.startCol ?? 0) - (b.startCol ?? 0),
  );
}
