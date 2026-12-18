import "../setup.testing.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { inspect } from "node:util";
import { describe, it } from "node:test";
import { configPath, isValidCollapseKeySpec, loadSettings } from "./config.ts";
import { applyOperations, EMPTY_STATE } from "./model.ts";
import { parseRead, parseWrite, TaskError } from "./schema.ts";

const SEEDS = [0x12345678, 0xdeadbeef, 0x5eed2026];
const CASES = 360;

function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, values: readonly T[]): T {
  return values[Math.floor(random() * values.length)];
}

function randomString(random: () => number): string {
  return Array.from({ length: Math.floor(random() * 60) }, () =>
    String.fromCharCode(Math.floor(random() * 65536)),
  ).join("");
}

function jsonish(random: () => number, depth = 0): unknown {
  switch (Math.floor(random() * (depth < 4 ? 8 : 5))) {
    case 0:
      return null;
    case 1:
      return random() < 0.5;
    case 2:
      return (random() - 0.5) * 1e20;
    case 3:
      return randomString(random);
    case 4:
      return pick(random, [0, -1, 1.5, 1e300]);
    case 5:
      return Array.from({ length: Math.floor(random() * 6) }, () => jsonish(random, depth + 1));
    default:
      return Object.fromEntries(
        Array.from({ length: Math.floor(random() * 6) }, () => [
          pick(random, [
            "subject",
            "operations",
            "view",
            "__proto__",
            "constructor",
            "toString",
            randomString(random),
          ]),
          jsonish(random, depth + 1),
        ]),
      );
  }
}

function context(seed: number, input: unknown): string {
  return `seed=${seed} input=${inspect(input, { depth: null, maxArrayLength: null, maxStringLength: null, customInspect: false, getters: false })}`;
}

function attempt<T>(run: () => T): { value: T } | { error: unknown } {
  try {
    return { value: run() };
  } catch (error) {
    return { error };
  }
}

function assertWrite(input: unknown, message: string): boolean {
  const result = attempt(() => parseWrite(input));
  if ("error" in result) {
    assert.ok(result.error instanceof TaskError, message);
    return false;
  }
  const value = result.value;
  assert.doesNotThrow(() => JSON.stringify(value), message);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, message);
  assert.equal(
    Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null,
    true,
    message,
  );
  assert.ok(value.operations.length >= 1, message);
  assert.ok(value.operations.length <= 50, message);
  for (const operation of value.operations)
    assert.ok(["create", "update", "delete"].includes(operation.action), message);
  const applied = attempt(() => applyOperations(EMPTY_STATE, value.operations));
  if ("error" in applied) assert.ok(applied.error instanceof TaskError, message);
  return true;
}

function assertRead(input: unknown, message: string): void {
  const result = attempt(() => parseRead(input));
  if ("error" in result) assert.ok(result.error instanceof TaskError, message);
}

function mutatedWrite(random: () => number, index: number): unknown {
  const task: Record<string, unknown> = {
    subject: `Task ${random()}`,
    description: "Requirements",
  };
  const operation: Record<string, unknown> = { action: "create", task };
  const input: Record<string, unknown> = { operations: [operation] };
  switch (index % 12) {
    case 0:
      task.subject = pick(random, ["x", "😀"]).repeat(pick(random, [239, 240, 241]));
      break;
    case 1:
      input.operations = Array.from({ length: pick(random, [49, 50, 51]) }, () => ({
        ...operation,
      }));
      break;
    case 2:
      task.dependsOn = Array.from({ length: pick(random, [99, 100, 101]) }, (_, i) =>
        String(i + 1),
      );
      break;
    case 3:
      operation.ref = "r".repeat(pick(random, [39, 40, 41]));
      break;
    case 4:
      input.operations = [
        {
          action: pick(random, ["update", "delete"]),
          id: pick(random, ["0", "01", "-1", "9007199254740991", "9007199254740993"]),
          ...(random() < 0.5 ? { set: {} } : {}),
        },
      ];
      break;
    case 5:
      task.subject = jsonish(random);
      break;
    case 6:
      delete task.description;
      break;
    case 7:
      input.extra = jsonish(random);
      break;
    case 8:
      task.metadata = { value: jsonish(random) };
      break;
    case 9:
      input.operations = [
        { action: "update", id: "1", set: { progress: randomString(random) || "ok" } },
      ];
      break;
    case 10:
      input.operations = [{ action: "delete", id: "1" }];
      break;
    case 11:
      task.owner = pick(random, [null, "owner", false]);
      break;
  }
  return input;
}

function hostileValues(): unknown[] {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  let deep: unknown = {};
  for (let i = 0; i < 1000; i++) deep = { deep };
  const extra = Object.assign([1], { extra: 1 });
  class Instance {
    subject = "Task";
  }
  return [
    undefined,
    () => 1,
    Symbol("input"),
    1n,
    NaN,
    Infinity,
    -Infinity,
    -0,
    Number("1e999"),
    new Date(),
    new Map(),
    new Instance(),
    cyclic,
    deep,
    Object.create(null),
    new Array(1_000_000),
    extra,
    "x".repeat(100_000),
    "\ud800",
    JSON.parse('{"__proto__":{},"constructor":{},"toString":{}}'),
    {
      action: {
        toString() {
          throw new Error("coercion");
        },
      },
    },
  ];
}

// Reading an untrusted property or triggering a proxy trap must surface failures as TaskError.
const UNREADABLE_VALUES = [
  {
    name: "throwing getter",
    make: () =>
      Object.defineProperty({}, "x", {
        enumerable: true,
        get() {
          throw new Error("getter");
        },
      }),
  },
  ...(["getPrototypeOf", "ownKeys", "get"] as const).map((trap) => ({
    name: `throwing Proxy ${trap}`,
    make: () =>
      new Proxy(
        {},
        {
          [trap]: () => {
            throw new Error(trap);
          },
        },
      ),
  })),
];

describe("seeded input fuzzing", () => {
  for (const seed of SEEDS) {
    it(`checks arbitrary trees and mutated requests (seed ${seed})`, () => {
      const random = mulberry32(seed);
      let accepted = 0;
      for (let index = 0; index < CASES; index++) {
        const input = mutatedWrite(random, index);
        if (assertWrite(input, context(seed, input))) accepted++;
        const arbitrary = jsonish(random);
        assertWrite(arbitrary, context(seed, arbitrary));
        assertRead(arbitrary, context(seed, arbitrary));
        const read: Record<string, unknown> = pick(random, [
          {},
          { view: "summary", scope: "all" },
          { view: "details", ids: ["1"] },
        ]);
        switch (index % 6) {
          case 0:
            read.view = jsonish(random);
            break;
          case 1:
            read.ids = pick(random, [
              [],
              ["0"],
              ["01"],
              ["-1"],
              ["9007199254740991"],
              ["9007199254740993"],
              Array(6).fill("1"),
            ]);
            break;
          case 2:
            read.extra = true;
            break;
          case 3:
            delete read.view;
            break;
          case 4:
            read.afterId = jsonish(random);
            break;
        }
        assertRead(read, context(seed, read));
      }
      assert.ok(
        accepted > CASES * 0.2,
        `seed=${seed} input=mutated-valid accepted=${accepted}/${CASES}`,
      );
      assert.ok(
        CASES - accepted > CASES * 0.3,
        `seed=${seed} input=mutated-valid rejected=${CASES - accepted}/${CASES}`,
      );
    });

    it(`rejects non-JSON action before coercing it (seed ${seed})`, () => {
      const input = {
        operations: [
          {
            action: {
              toString() {
                throw new Error("action coercion");
              },
            },
          },
        ],
      };
      const result = attempt(() => parseWrite(input));
      assert.ok(Object.hasOwn(result, "error"), context(seed, input));
      if ("error" in result) assert.ok(result.error instanceof TaskError, context(seed, input));
    });

    for (const [index, value] of hostileValues().entries()) {
      const inputs = [
        value,
        { operations: [{ action: value }] },
        {
          operations: [
            {
              action: "create",
              task: { subject: "Task", description: "Requirements", metadata: { value } },
            },
          ],
        },
      ];
      for (const [boundary, input] of inputs.entries()) {
        it(`checks hostile value ${index} boundary ${boundary} (seed ${seed})`, () => {
          assertWrite(input, context(seed, input));
          assertRead(input, context(seed, input));
          if (boundary === 1 && (index === 14 || index === 19)) {
            const result = attempt(() => parseWrite(input));
            assert.ok(Object.hasOwn(result, "error"), context(seed, input));
            if ("error" in result) {
              assert.ok(result.error instanceof TaskError, context(seed, input));
              assert.equal(result.error.code, "INVALID_ARGUMENTS", context(seed, input));
              assert.match(result.error.field, /\/action$/, context(seed, input));
            }
          }
        });
      }
    }

    for (const value of UNREADABLE_VALUES) {
      for (const { name, parser } of [
        { name: "parseWrite", parser: parseWrite },
        { name: "parseRead", parser: parseRead },
      ]) {
        it(`${name} rejects ${value.name} with TaskError (seed ${seed})`, () => {
          const input = value.make();
          const result = attempt(() => parser(input));
          assert.ok(Object.hasOwn(result, "error"), context(seed, input));
          if ("error" in result) assert.ok(result.error instanceof TaskError, context(seed, input));
        });
      }
    }
    it(`rejects metadata -0 with TaskError INVALID_ARGUMENTS (seed ${seed})`, () => {
      const input = {
        operations: [
          {
            action: "create",
            task: { subject: "Task", description: "Requirements", metadata: { value: -0 } },
          },
        ],
      };
      const result = attempt(() => parseWrite(input));
      assert.ok(Object.hasOwn(result, "error"), context(seed, input));
      if ("error" in result) {
        assert.ok(result.error instanceof TaskError, context(seed, input));
        assert.equal(result.error.code, "INVALID_ARGUMENTS", context(seed, input));
      }
    });

    it(`checks key strings and isolated configuration files (seed ${seed})`, () => {
      // Like config.test.ts, this test relies on test/setup.ts to point HOME and USERPROFILE at a temporary directory.
      const path = configPath();
      mkdirSync(dirname(path), { recursive: true });
      const random = mulberry32(seed);
      const keys = [
        "",
        "+".repeat(100_000),
        "ctrl+".repeat(20_000),
        "x".repeat(100_000),
        "😀",
        "\ud800",
        "ctrl+shift+t",
        "off",
      ];
      for (let index = 0; index < CASES; index++) {
        const key = index < keys.length ? keys[index] : randomString(random);
        const checked = attempt(() => isValidCollapseKeySpec(key));
        assert.ok(Object.hasOwn(checked, "value"), context(seed, key));
        if ("value" in checked) assert.equal(typeof checked.value, "boolean", context(seed, key));
        const input = pick(random, [
          jsonish(random),
          {},
          { taskContext: random() < 0.5 },
          { collapseKey: key },
          { maxWidgetLines: pick(random, [2, 3, 3.5, -0, 1e300, NaN, Infinity]) },
          { guidance: { TaskWrite: { promptGuidelines: Array(10_000).fill("guideline") } } },
          { guidance: { TaskRead: jsonish(random) } },
          { unknown: jsonish(random) },
        ]);
        const text = JSON.stringify(input);
        writeFileSync(path, text);
        const result = attempt(loadSettings);
        const message = context(seed, input);
        if ("error" in result) assert.ok(result.error instanceof TaskError, message);
        else {
          assert.equal(
            Number.isInteger(result.value.maxWidgetLines) && result.value.maxWidgetLines >= 3,
            true,
            message,
          );
          assert.equal(typeof result.value.taskContext, "boolean", message);
          assert.equal(
            result.value.collapseKey === "off" || isValidCollapseKeySpec(result.value.collapseKey),
            true,
            message,
          );
        }
        assert.equal(readFileSync(path, "utf8"), text, message);
      }
      for (const input of ["", "{broken", "[1,]", "undefined", '{"x":1e999', "\ud800"]) {
        writeFileSync(path, input);
        const result = attempt(loadSettings);
        assert.ok(Object.hasOwn(result, "error"), context(seed, input));
        if ("error" in result) {
          assert.ok(result.error instanceof Error, context(seed, input));
          assert.ok(result.error.message.includes(path), context(seed, input));
          assert.ok(result.error.cause instanceof SyntaxError, context(seed, input));
        }
      }
    });
  }
});
