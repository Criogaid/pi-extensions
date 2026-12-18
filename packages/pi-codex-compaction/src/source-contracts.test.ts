import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  isCallExpression,
  isExportDeclaration,
  isImportDeclaration,
  isStringLiteralLikeNode,
  SyntaxKind,
  type Node,
} from "typescript/unstable/ast";
import { API } from "typescript/unstable/sync";

const root = fileURLToPath(new URL("../", import.meta.url));

test("local imports resolve in the published sources and TypeScript tests without explicit any", () => {
  const api = new API();
  try {
    const config = resolve(root, "tsconfig.json");
    using snapshot = api.updateSnapshot({ openProjects: [config] });
    const project = snapshot.getProject(config);
    assert.ok(project);
    const srcDir = resolve(root, "src");
    const sources = new Set(
      readdirSync(srcDir, { recursive: true, encoding: "utf8" })
        .filter((name) => name.endsWith(".ts"))
        .map((name) => resolve(srcDir, name)),
    );
    const shipped = new Set([...sources].filter((file) => !/\.(test|testing)\.ts$/.test(file)));
    for (const file of sources) {
      const allowed = shipped.has(file) ? shipped : sources;
      const source = project.program.getSourceFile(file);
      assert.ok(source, `${file} must participate in type checking`);
      function visit(node: Node): void {
        assert.notEqual(
          node.kind,
          SyntaxKind.AnyKeyword,
          `${file} at offset ${node.pos}: narrow unknown at the boundary`,
        );
        const specifier =
          isImportDeclaration(node) || isExportDeclaration(node)
            ? node.moduleSpecifier
            : isCallExpression(node) && node.expression.kind === SyntaxKind.ImportKeyword
              ? node.arguments[0]
              : undefined;
        if (specifier && isStringLiteralLikeNode(specifier) && specifier.text.startsWith(".")) {
          const target = specifier.text;
          assert.ok(
            target.endsWith(".ts") && allowed.has(resolve(dirname(file), target)),
            `${file}: ${target} must name a ${shipped.has(file) ? "shipped " : ""}.ts file`,
          );
        }
        node.forEachChild(visit);
      }
      visit(source);
    }
  } finally {
    api.close();
  }
});
