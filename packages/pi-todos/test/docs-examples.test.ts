import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { applyOperations, isRecord, type TaskState } from "../src/model.js";
import { parseWrite } from "../src/schema.js";

it("keeps documented JSON TaskWrite examples valid", () => {
  const root = new URL("../", import.meta.url);
  const files = [
    "README.md",
    "README.zh-CN.md",
    ...readdirSync(new URL("docs/", root))
      .filter((name) => name.endsWith(".md"))
      .map((name) => `docs/${name}`),
  ];
  const state: TaskState = {
    tasks: Array.from({ length: 5 }, (_, index) => ({
      id: String(index + 1),
      subject: `Task ${index + 1}`,
      description: "Existing task for documentation examples",
      status: "pending",
      dependsOn: [],
    })),
    highWaterMark: 5,
  };
  let examples = 0;
  for (const file of files) {
    const markdown = readFileSync(new URL(file, root), "utf8");
    for (const [index, match] of [
      ...markdown.matchAll(/^```json[\t ]*\r?\n([\s\S]*?)^```[\t ]*\r?$/gm),
    ].entries()) {
      const label = `${file}: JSON block ${index + 1}`;
      let value: unknown;
      expect(() => {
        value = JSON.parse(match[1]);
      }, label).not.toThrow();
      if (!isRecord(value) || !Array.isArray(value.operations)) continue;
      examples++;
      expect(() => parseWrite(value), label).not.toThrow();
      const { operations } = parseWrite(value);
      expect(applyOperations(state, operations).result.outcomes, label).toHaveLength(
        operations.length,
      );
    }
  }
  expect(examples).toBeGreaterThanOrEqual(3);
});
