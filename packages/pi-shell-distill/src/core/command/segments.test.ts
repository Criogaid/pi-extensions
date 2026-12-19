import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCommandSegments, type CommandSegment } from "./segments.ts";

describe("parseCommandSegments", () => {
  const gitDiff: CommandSegment = { exe: "git", args: ["diff"], inputRedirectTargets: [] };
  const cat: CommandSegment = { exe: "cat", args: [], inputRedirectTargets: [] };
  const cases: readonly [string, readonly CommandSegment[]][] = [
    ["env -S 'git diff -U3'", [{ ...gitDiff, args: ["diff", "-U3"] }]],
    ["sudo -u bob git diff", [gitDiff]],
    ["FOO=1 npx -p x git diff", [gitDiff]],
    ["bash -lc 'git diff | cat'", [gitDiff, cat]],
    ["ssh host 'cat sample.log'", [{ ...cat, args: ["sample.log"] }]],
    ["ssh host cat sample.log", [{ ...cat, args: ["sample.log"] }]],
    ["ssh -p 22 -i k u@h cat a.log", [{ ...cat, args: ["a.log"] }]],
    [
      "ssh -tt -oX=y h -p 2 'cd /x && cat a | head'",
      [
        { exe: "cd", args: ["/x"], inputRedirectTargets: [] },
        { ...cat, args: ["a"] },
        { exe: "head", args: [], inputRedirectTargets: [] },
      ],
    ],
    ["ssh -- h npm test", [{ exe: "npm", args: ["test"], inputRedirectTargets: [] }]],
    ["ssh -p 22 host", [{ exe: "ssh", args: ["-p", "22", "host"], inputRedirectTargets: [] }]],
    ["bash -c", [{ exe: "bash", args: ["-c"], inputRedirectTargets: [] }]],
    [
      "bash -c 'cat < inner.log; git diff' < outer.log",
      [
        { ...cat, inputRedirectTargets: ["outer.log", "inner.log"] },
        { ...gitDiff, inputRedirectTargets: ["outer.log"] },
      ],
    ],
    [`cat 'a;b' "c|d"`, [{ ...cat, args: ["a;b", "c|d"] }]],
    ["(git diff | cat)", [gitDiff, cat]],
  ];

  for (const [command, expected] of cases) {
    it(command, () => {
      assert.deepEqual(parseCommandSegments(command), expected);
    });
  }
});
