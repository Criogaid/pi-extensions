import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cleanTerminalText } from "./ansi.ts";
import { distillShellOutput } from "./shell-distill.ts";
import { stripShellFooter } from "./shell-footer.ts";

describe("cleanTerminalText", () => {
  it("strips ANSI color/CSI/OSC sequences and collapses CR progress overwrites", () => {
    const raw = "\x1b[32mDownloading\x1b[0m\r\n10%\r50%\r100% done\r\n\x1b]0;title\x07ok";
    assert.deepEqual(cleanTerminalText(raw), {
      text: "Downloading\n100% done\nok",
      changed: true,
      hadCrOverwrite: true,
    });
  });
});

describe("stripShellFooter", () => {
  it("removes Pi status footers with LF or CRLF and optional truncation", () => {
    const statuses = [
      "Command exited with code 1",
      "Command timed out after 30 seconds",
      "Command timed out after 30 seconds. The shell exited with code 0 after 1.5 seconds, but background processes it started kept writing output until the timeout.",
      "Command aborted",
      "Command terminated without an exit code",
    ];
    const truncation =
      "[Showing lines 501-1000 of 1000 (50KB limit). Full output: /tmp/pi-bash-123.log]";
    const progressLines = Array.from(
      { length: 30 },
      (_, i) => `[${i + 1}/100] Building CXX object a${i}.o`,
    );
    for (const newline of ["\n", "\r\n"]) {
      const body = progressLines.join(newline);
      const separator = newline.repeat(2);
      for (const status of statuses) {
        for (const footer of [separator + status, separator + truncation + separator + status]) {
          const raw = body + footer;
          const result = distillShellOutput(raw, { command: "ninja", isError: true });
          assert.equal(result.changed, true);
          assert.equal(result.text.slice(-footer.length), footer);
          assert.equal(stripShellFooter(raw), body, `footer: ${JSON.stringify(footer)}`);
        }
      }
    }
  });
});

describe("distillShellOutput", () => {
  it("collapses Ninja/CMake build progress spam while keeping warnings and errors", () => {
    const lines: string[] = [];
    for (let i = 1; i <= 40; i++) {
      lines.push(`[${i}/1870] Building CXX object lib/IR/File${i}.cpp.o`);
      if (i === 20) {
        lines.push("lib/IR/File20.cpp:42:9: warning: unused variable 'x'");
      }
      if (i === 35) {
        lines.push("lib/IR/File35.cpp:99:1: error: expected ';'");
      }
    }
    const raw = lines.join("\n");
    const res = distillShellOutput(raw, {
      command: "ssh root@host 'ninja -C build'",
      isError: true,
    });
    assert.equal(res.changed, true);
    assert.ok(res.text.includes("warning: unused variable 'x'"));
    assert.ok(res.text.includes("error: expected ';'"));
    assert.ok(res.text.includes("[40/1870] Building CXX object"));
    assert.ok(res.text.length < raw.length * 0.4);
  });

  it("folds four build progress lines at the exact input and savings thresholds", () => {
    const progress = Array.from(
      { length: 4 },
      (_, i) => `[${i + 1}/5] Building CXX object module_${i}.cpp.o`,
    );
    const prefix = "[... 3 build progress lines collapsed; last: ";
    progress[3] = progress[3].padEnd(400 - 120 - prefix.length - 1, "x");
    progress[0] += "x".repeat(400 - progress.join("\n").length);
    const raw = progress.join("\n");
    const expected = `${prefix}${progress.at(-1)}]`;
    assert.equal(raw.length, 400);
    assert.equal(raw.length - expected.length, 120);
    const result = distillShellOutput(raw, { command: "ninja" });
    assert.equal(result.text, expected);
    assert.equal(result.lossy, true);
  });

  it("preserves Jest suite paths in a failing run", () => {
    const passing = Array.from(
      { length: 8 },
      (_, i) => `PASS tests/integration/request_${i}.test.js`,
    );
    const raw = [
      ...passing,
      "FAIL tests/integration/upload.test.js",
      "Tests: 1 failed, 8 passed, 9 total",
    ].join("\n");
    assert.equal(distillShellOutput(raw, { command: "npm test", isError: true }).text, raw);
  });

  it("keeps a line at the width limit when truncating a wider record beside it", () => {
    const maxLineChars = 80;
    const atLimit = "a".repeat(maxLineChars);
    const raw = `${atLimit}\n${"b".repeat(600)}`;
    const result = distillShellOutput(raw, { maxLineChars });
    assert.equal(result.changed, true);
    assert.equal(result.text.split("\n")[0], atLimit);
  });

  it("caps wide application JSON that resembles an rg match but lacks submatches", () => {
    const record = {
      type: "match",
      data: { path: { text: "notes.txt" }, lines: { text: "x".repeat(600) } },
    };
    const result = distillShellOutput(JSON.stringify(record), {
      command: "node report.js",
      maxLineChars: 80,
    });
    assert.equal(result.lossy, true);
    assert.ok(result.text.length <= 80);
  });

  it("keeps Cargo JSON notes with the same schema and distinct locations", () => {
    const raw = Array.from({ length: 4 }, (_, i) =>
      JSON.stringify({
        reason: "compiler-message",
        package_id: "example@0.1.0",
        message: {
          level: "note",
          message: "this diagnostic originates in a generated macro expansion",
          spans: [{ file_name: `src/module_${i}.rs`, line_start: i + 1 }],
          rendered: `note: generated macro expansion\n  --> src/module_${i}.rs:${i + 1}:1\n`,
        },
      }),
    ).join("\n");
    assert.equal(
      distillShellOutput(raw, { command: "cargo test --message-format=json" }).text,
      raw,
    );
  });

  it("dedupes structured JSON DEBUG log floods during failing go test while keeping failures", () => {
    const lines: string[] = ["=== RUN   TestProxyWebSocket"];
    for (let i = 0; i < 60; i++) {
      lines.push(
        `{"level":"DEBUG","time":"2026-11-26T07:31:39.564Z","msg":"[debug] event_received idx=${i} type=response.delta"}`,
      );
    }
    lines.push("    proxy_test.go:118: expected status 200, got 502");
    lines.push("--- FAIL: TestProxyWebSocket (0.42s)");
    lines.push("FAIL\tgithub.com/example/service\t0.45s");
    const raw = lines.join("\n");
    const res = distillShellOutput(raw, {
      command: "go test -tags=unit ./internal/service",
      isError: true,
    });
    assert.equal(res.changed, true);
    assert.ok(res.text.includes("expected status 200, got 502"));
    assert.ok(res.text.includes("--- FAIL: TestProxyWebSocket"));
    assert.ok(res.text.includes("DEBUG"));
    assert.ok(res.text.length < raw.length * 0.25);
  });

  describe("go test -v", () => {
    const command = "go test -v ./...";
    const passing = Array.from({ length: 30 }, (_, i) => [
      `=== RUN   TestCase${i}`,
      `--- PASS: TestCase${i} (0.01s)`,
    ]).flat();
    const timeoutFooter = "\n\nCommand timed out after 30 seconds";

    it("collapses passing tests and keeps the package summary when the run completes", () => {
      const summary = "ok  \tgithub.com/example/pkg\t0.312s";
      const raw = [...passing, "PASS", summary].join("\n");
      const result = distillShellOutput(raw, { command, isError: false });
      const lines = result.text.split("\n");
      assert.ok(lines.includes(summary));
      assert.deepEqual(
        lines.filter((line) => passing.includes(line)),
        [],
      );
    });

    it("folds indented Go subtest passes only in a successful run", () => {
      const subtestPasses = Array.from(
        { length: 8 },
        (_, i) => `    --- PASS: TestGroup/case${i} (0.01s)`,
      );
      const group = [
        "=== RUN   TestGroup",
        ...subtestPasses.map((_, i) => `=== RUN   TestGroup/case${i}`),
        "--- PASS: TestGroup (0.08s)",
        ...subtestPasses,
      ];
      const summary = "ok  \texample/group\t0.09s";
      const retainedSubtests = (tail: string[], isError: boolean) => {
        const result = distillShellOutput(
          [...passing, ...group, "PASS", summary, ...tail].join("\n"),
          {
            command,
            isError,
          },
        );
        return result.text.split("\n").filter((line) => subtestPasses.includes(line));
      };

      assert.deepEqual(
        retainedSubtests(
          [
            "=== RUN   TestBroken",
            "--- FAIL: TestBroken (0.01s)",
            "FAIL",
            "FAIL\texample/broken\t0.01s",
          ],
          false,
        ),
        subtestPasses,
      );
      assert.deepEqual(
        retainedSubtests(
          ["=== RUN   TestHangs", "panic: test timed out after 2s", "FAIL\texample/slow\t2.005s"],
          true,
        ),
        subtestPasses,
      );
      assert.deepEqual(retainedSubtests([], false), []);
    });

    it("keeps the running Go test and timeout footer while collapsing passing tests", () => {
      const running = "=== RUN   TestHangs";
      const raw = [...passing, running].join("\n") + timeoutFooter;
      const result = distillShellOutput(raw, { command, isError: true });
      const lines = result.text.split("\n");
      assert.ok(lines.includes(running));
      assert.ok(result.text.endsWith(timeoutFooter));
      assert.deepEqual(
        lines.filter((line) => passing.includes(line)),
        [],
      );
    });

    it("keeps the running Go test when a log line contains a pass marker", () => {
      const running = "=== RUN   TestHangs";
      const log = "    a_test.go:9: waiting for --- PASS: TestHangs";
      const raw = [...passing, running, log].join("\n") + timeoutFooter;
      const result = distillShellOutput(raw, { command, isError: true });
      assert.ok(result.text.split("\n").includes(running));
    });

    it("keeps the running Go test when the test process exits mid-run", () => {
      const running = "=== RUN   TestExits";
      const failedPackage = "FAIL\tgithub.com/example/pkg\t0.2s";
      const footer = "\n\nCommand exited with code 1";
      const raw = [...passing, running, "exit status 3", failedPackage].join("\n") + footer;
      const result = distillShellOutput(raw, { command, isError: true });
      const lines = result.text.split("\n");
      assert.ok(lines.includes(running));
      assert.ok(lines.includes("exit status 3"));
      assert.ok(lines.includes(failedPackage));
      assert.ok(result.text.endsWith(footer));
      assert.deepEqual(
        lines.filter((line) => passing.includes(line)),
        [],
      );
    });

    it("keeps only the last event of each unfinished parallel Go test", () => {
      const parallel = [
        "=== RUN   TestPaused",
        "=== PAUSE TestPaused",
        "=== RUN   TestContinued",
        "=== PAUSE TestContinued",
        "=== RUN   TestFinished",
        "=== PAUSE TestFinished",
        "=== CONT  TestFinished",
        "--- PASS: TestFinished (0.01s)",
        "=== CONT  TestContinued",
      ];
      const raw = [...passing, ...parallel].join("\n") + timeoutFooter;
      const result = distillShellOutput(raw, { command, isError: true });
      assert.deepEqual(
        result.text.split("\n").filter((line) => parallel.includes(line)),
        ["=== PAUSE TestPaused", "=== CONT  TestContinued"],
      );
    });
  });

  describe("node --test", () => {
    const command = "node --test";
    const passing = Array.from({ length: 30 }, (_, i) => `✔ handles request ${i + 1} (0.125ms)`);

    it("keeps exactly the last five passing Node tests before a timeout", () => {
      const footer = "\n\nCommand timed out after 30 seconds";
      const raw = [...passing, "", " "].join("\n") + footer;
      const result = distillShellOutput(raw, { command, isError: true });
      assert.deepEqual(
        result.text.split("\n").filter((line) => line.startsWith("✔ ")),
        passing.slice(-5),
      );
      assert.ok(result.text.endsWith(footer));
    });

    it("collapses all passing Node tests when the summary follows", () => {
      const summary = [`ℹ tests ${passing.length}`, `ℹ pass ${passing.length}`, "ℹ fail 0"];
      const raw = [...passing, ...summary].join("\n");
      const result = distillShellOutput(raw, { command, isError: false });
      const lines = result.text.split("\n");
      assert.deepEqual(
        lines.filter((line) => line.startsWith("✔ ")),
        [],
      );
      assert.deepEqual(lines.slice(-summary.length), summary);
    });
  });

  it("folds oversized git diff into file stats + budgeted hunks and skips lockfiles first", () => {
    const lockHunk = [
      "diff --git a/package-lock.json b/package-lock.json",
      "index 111..222 100644",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      "@@ -1,50 +1,50 @@",
      ...Array.from({ length: 120 }, (_, i) => `+  "pkg-${i}": "1.0.${i}",`),
    ].join("\n");
    const codeHunk = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 333..444 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,3 +10,4 @@",
      " export function main() {",
      "-  return 1;",
      "+  return 2;",
      " }",
    ].join("\n");
    const raw = `${lockHunk}\n${codeHunk}`;
    const res = distillShellOutput(raw, {
      command: "git diff HEAD~1",
      isError: false,
      maxDiffChars: 1200,
    });
    assert.equal(res.changed, true);
    assert.ok(res.text.includes("package-lock.json"));
    assert.ok(res.text.includes("src/app.ts"));
    assert.ok(res.text.includes("+  return 2;"));
    assert.ok(!res.text.includes('"pkg-100"'));
  });

  it("folds oversized git grep output into file counts and balanced preview", () => {
    const lines: string[] = [];
    for (let f = 0; f < 12; f++) {
      for (let m = 1; m <= 20; m++) {
        lines.push(`src/mod${f}.ts:${m * 10}:  const hit_${f}_${m} = open_project("arg_${m}");`);
      }
    }
    const raw = lines.join("\n");
    const res = distillShellOutput(raw, {
      command: "git grep -n open_project",
      isError: false,
      maxGrepChars: 2400,
    });
    assert.equal(res.changed, true);
    assert.ok(res.stages.includes("grep_fold"));
    assert.ok(res.text.includes("240 matches across 12 files"));
    assert.ok(res.text.length < raw.length * 0.35);
  });

  it("preserves standalone DEBUG and TRACE logs alongside an ERROR record", () => {
    const raw = [
      ...Array.from({ length: 16 }, (_, i) =>
        JSON.stringify({ level: "DEBUG", seq: i, msg: "trace" }),
      ),
      ...Array.from({ length: 8 }, (_, i) => `[TRACE] poll ${i}`),
      JSON.stringify({
        level: "ERROR",
        msg: "missing product mapping",
        context: { level: "DEBUG", detail: "lookup failed" },
      }),
    ].join("\n");
    const res = distillShellOutput(raw, { isError: true });
    assert.equal(res.changed, false);
    assert.equal(res.text, raw);
  });

  const searchRecords = Array.from(
    { length: 40 },
    (_, i) => `src/app.ts:${i + 1}:match ${i} ${"x".repeat(80)}`,
  );

  it("keeps search output intact when one line is an error, context, or other command output", () => {
    const cases = [
      {
        command: "rg -n match src missing",
        line: "rg: missing: No such file or directory (os error 2)",
      },
      { command: "rg -n match src", line: "src/app.ts:41: warning: this export is unused" },
      { command: "rg -n -C1 match src", line: "src/app.ts-41-nearby context" },
      { command: "rg -n -C1 match src", line: "--" },
      { command: "rg -n match src; echo done", line: "done" },
    ];
    for (const { command, line } of cases) {
      const raw = [...searchRecords, line].join("\n");
      const result = distillShellOutput(raw, { command, maxGrepChars: 512 });
      assert.ok(!result.stages.includes("grep_fold"), line);
      assert.equal(result.text, raw, line);
    }
  });

  it("counts exactly the previewed search records within the character budget", () => {
    const raw = searchRecords.join("\n");
    for (const maxGrepChars of [512, 1_200]) {
      const result = distillShellOutput(raw, { command: "rg -n match src", maxGrepChars });
      assert.ok(result.stages.includes("grep_fold"));
      assert.ok(result.text.length <= maxGrepChars);
      const lines = result.text.split("\n");
      const preview = lines.filter((line) => /^\d+:match /.test(line));
      assert.ok(preview.length > 0);
      assert.equal(
        lines.at(-1),
        `[... showing ${preview.length}/40 matches within ${maxGrepChars}c budget]`,
      );
    }
  });

  it("folds numbered search output when the command omits the line-number flag", () => {
    const result = distillShellOutput(searchRecords.join("\n"), {
      command: "rg match src",
      maxGrepChars: 512,
    });
    assert.ok(result.stages.includes("grep_fold"));
    assert.ok(result.text.includes("[grep summary: 40 matches across 1 file]"));
  });

  it("requires 30 lines and 25 records for an over-budget search to fold", () => {
    const records = searchRecords.slice(0, 25);
    const cases = [
      { records: records.length, lines: 29, folds: false },
      { records: records.length - 1, lines: 30, folds: false },
      { records: records.length, lines: 30, folds: true },
    ];
    for (const { records: count, lines, folds } of cases) {
      const raw = [...records.slice(0, count), ...Array<string>(lines - count).fill(" ")].join(
        "\n",
      );
      assert.equal(
        distillShellOutput(raw, { maxGrepChars: 512 }).stages.includes("grep_fold"),
        folds,
        `${count}/${lines}`,
      );
      assert.ok(
        !distillShellOutput(raw, { maxGrepChars: raw.length + 1 }).stages.includes("grep_fold"),
      );
    }
  });

  it("keeps column-numbered lint output from an npm script out of the grep fold", () => {
    const raw = searchRecords
      .map((line) => line.replace(":match ", ":7: prefer a named export "))
      .join("\n");
    const result = distillShellOutput(raw, { command: "npm run lint", maxGrepChars: 512 });
    assert.ok(!result.stages.includes("grep_fold"));
    assert.equal(result.text, raw);
  });

  it("keeps single-minute and ISO timestamp logs out of the grep fold", () => {
    const singleMinute = Array.from(
      { length: 40 },
      (_, i) => `12:34:${String(i).padStart(2, "0")}`,
    );
    const iso = Array.from({ length: 40 }, (_, i) => `2026-11-29T12:${i + 10}:30Z`);
    const cases = [singleMinute, iso];
    for (const times of cases) {
      const raw = times.map((time, i) => `${time} INFO event ${i} ${"x".repeat(80)}`).join("\n");
      const result = distillShellOutput(raw, { command: "npm run logs", maxGrepChars: 512 });
      assert.ok(!result.stages.includes("grep_fold"), times[0]);
      assert.equal(result.text, raw, times[0]);
    }
  });

  it("groups numbered search records by their full Windows drive paths", () => {
    const paths = ["C:\\src\\app.ts", "D:/src/other.ts"];
    const raw = paths
      .flatMap((file) =>
        Array.from({ length: 20 }, (_, i) => `${file}:${i + 1}:match ${i} ${"x".repeat(80)}`),
      )
      .join("\n");
    const result = distillShellOutput(raw, { command: "rg -n match", maxGrepChars: 2_400 });
    assert.ok(result.stages.includes("grep_fold"));
    for (const file of paths) assert.ok(result.text.includes(`  ${file} (20)`), file);
  });

  it("folds CRLF search records the same way as LF records after cleanup", () => {
    const options = { command: "rg -n match src", maxGrepChars: 512 };
    const lf = distillShellOutput(searchRecords.join("\n"), options);
    const crlf = distillShellOutput(searchRecords.join("\r\n"), options);
    assert.deepEqual(lf.stages, ["grep_fold"]);
    assert.deepEqual(crlf.stages, ["ansi_cr", "grep_fold"]);
    assert.equal(crlf.text, lf.text);
  });

  it("keeps search-shaped output from compiler and test-runner segments out of the grep fold", () => {
    const raw = searchRecords.join("\n");
    for (const command of ["rg -n match src; tsc --noEmit", "npm test | rg match"]) {
      const result = distillShellOutput(raw, { command, maxGrepChars: 512 });
      assert.ok(!result.stages.includes("grep_fold"), command);
      assert.equal(result.text, raw, command);
    }
  });

  const savedLogSearches = [
    "rg -e PASS -e FAIL saved.log",
    "grep -E 'PASS|FAIL' saved.log",
    "egrep 'PASS|FAIL' saved.log",
    'findstr "PASS FAIL" saved.log',
    "git grep -E 'PASS|FAIL' -- saved.log",
    "Select-String -Pattern 'PASS|FAIL' -Path saved.log",
    "sls -Pattern 'PASS|FAIL' -Path saved.log",
  ];

  for (const command of [
    ...savedLogSearches,
    "cat saved.log",
    "Get-Content saved.log",
    "cat saved.log | grep -E 'PASS|FAIL'",
    "Get-Content saved.log | sls 'PASS|FAIL'",
    "gc x.log | select -First 100",
  ]) {
    it(`keeps saved test log lines verbatim for ${command}`, () => {
      const raw = [
        ...Array.from({ length: 30 }, (_, i) => `--- PASS: TestSegment${i} (0.01s)`),
        "--- FAIL: TestReassemble (0.01s)",
        "FAIL\texample/archive\t0.75s",
      ].join("\n");
      assert.ok(distillShellOutput(raw, { command }).text === raw, "saved test log was altered");
    });
  }

  it("folds numbered results from each search command", () => {
    const raw = searchRecords.join("\n");
    const commands = [
      "rg -n -H match src/app.ts",
      "grep -nH -E match src/app.ts",
      "egrep -nH match src/app.ts",
      "findstr /n match src/app.ts src/other.ts",
      "git grep -n match -- src/app.ts",
      "Select-String -Pattern match -Path src/app.ts",
      "sls -Pattern match -Path src/app.ts",
    ];
    for (const command of commands) {
      const folded = distillShellOutput(raw, { command, maxGrepChars: 512 });
      assert.ok(folded.text.length < raw.length, command);
      assert.match(folded.text, /matches across/, command);
    }
  });

  it("preserves large numbered records from pure file readers", () => {
    const raw = searchRecords.join("\n");
    const readers = [
      "cat saved.log",
      "Get-Content saved.log",
      "cat saved.log | head -100",
      "gc x.log | select -First 100",
    ];
    const altered = readers.filter(
      (command) => distillShellOutput(raw, { command, maxGrepChars: 512 }).text !== raw,
    );
    assert.deepEqual(altered, []);
  });

  it("folds passing lines in a Go test pipeline without dropping any failing line", () => {
    const passes = Array.from({ length: 15 }, (_, i) => `--- PASS: TestFAILoverShard${i} (0.01s)`);
    const failures = [
      "--- FAIL: TestLookup (0.01s)",
      "    store_test.go:21: FAIL: expected a cache hit",
      "--- FAIL: TestRetry (0.01s)",
      "    store_test.go:44: FAIL: retry limit exceeded",
      "FAIL",
      "FAIL\texample/store\t0.016s",
    ];
    const raw = [...passes, ...failures].join("\n");
    const result = distillShellOutput(raw, { command: "go test ./... | grep FAIL", isError: true });
    const kept = result.text.split("\n");
    assert.deepEqual(
      kept.filter((line) => failures.includes(line)),
      failures,
    );
    assert.ok(!kept.some((line) => passes.includes(line)));
  });
  it("folds numbered results with short option values, literal operands, or NUL options alone", () => {
    const raw = searchRecords.join("\n");
    const commands = [
      "rg -tpy match src",
      "rg -g '*.php' match src",
      "rg -g*.php match src",
      "rg -n -- match --pretty --heading --json -p",
      "rg -n0 match src",
      "rg -n --null match src",
      "grep -nz match src/app.ts",
    ];
    for (const command of commands) {
      const result = distillShellOutput(raw, { command, maxGrepChars: 512 });
      assert.ok(result.stages.includes("grep_fold"), command);
    }
  });

  it("preserves NUL output and unresolved env split strings before terminal cleanup", () => {
    const colored = `\x1b[31m${searchRecords.join("\n")}\x1b[0m`;
    const cases = [
      { raw: `${colored}\0`, command: "unknown-command" },
      { raw: colored, command: "env -S '${SEARCH_CMD}'" },
    ];
    for (const { raw, command } of cases) {
      const result = distillShellOutput(raw, { command, maxGrepChars: 512 });
      assert.deepEqual(result.stages, [], command);
      assert.equal(result.text, raw, command);
    }
  });

  it("never corrupts under-budget git diff (including git diff --cc) with repeated-line collapsing and counts +---/-+++ accurately", () => {
    const raw = [
      "diff --git a/a.txt b/a.txt",
      "index 111..222 100644",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,2 +1,10 @@",
      "-old",
      "--- header-like",
      "++++ plus-like",
      ...Array.from({ length: 8 }, () => "+same_repeated_line_payload_for_patch();"),
      " ",
    ].join("\n");
    const res = distillShellOutput(raw, { command: "git diff", maxDiffChars: 8192 });
    assert.equal(res.changed, false);
    assert.equal(res.text, raw);

    const combinedDiff = [
      "diff --cc conflict.txt",
      "index 111,222..333",
      "--- a/conflict.txt",
      "+++ b/conflict.txt",
      "@@@ -1,22 -1,22 +1,22 @@@",
      ...Array.from({ length: 20 }, () => "  repeated context line inside merge conflict"),
      "++resolved line",
    ].join("\n");
    const ccRes = distillShellOutput(combinedDiff, {
      command: "git diff --cc -U20",
      maxDiffChars: 8192,
    });
    assert.equal(ccRes.changed, false);
    assert.equal(ccRes.text, combinedDiff);
  });

  it("marks bare CR progress overwrites as lossy so callers spill raw backup", () => {
    const raw = `${Array.from({ length: 100 }, (_, i) => `step ${i} ${"x".repeat(10)}`).join("\r")}\rDONE`;
    const res = distillShellOutput(raw, { isError: false });
    assert.equal(res.changed, true);
    assert.equal(res.lossy, true);
    assert.ok(res.stages.includes("cr_overwrite"));
  });

  it("folds git diff BEFORE repeated-line collapsing so patch counts and hunks stay valid", () => {
    const repeatedAdds = Array.from({ length: 8 }, () => "+same_line();").join("\n");
    const hunks = Array.from(
      { length: 6 },
      (_, i) => `@@ -${i * 20 + 1},1 +${i * 20 + 1},9 @@\n ctx();\n${repeatedAdds}`,
    ).join("\n");
    const raw = [
      "diff --git a/src/dup.ts b/src/dup.ts",
      "index 111..222 100644",
      "--- a/src/dup.ts",
      "+++ b/src/dup.ts",
      hunks,
    ].join("\n");
    const res = distillShellOutput(raw, {
      command: "git diff",
      maxDiffChars: 700,
    });
    assert.equal(res.changed, true);
    assert.ok(res.stages.includes("git_diff"));
    assert.ok(res.text.includes("src/dup.ts (+48/-0, 6 hunks)"));
    assert.ok(!res.text.includes("[... repeated"));
    assert.ok(res.text.includes("@@ -1,1 +1,9 @@"));
  });

  it("honors small maxLineChars budgets strictly", () => {
    const line = `HEAD_${"a".repeat(1650)}_TAIL`;
    const res = distillShellOutput(line, { maxLineChars: 512 });
    assert.equal(res.changed, true);
    assert.ok(res.text.length <= 512, `Expected <=512 chars, got ${res.text.length}`);
    assert.ok(res.text.includes("HEAD_"));
    assert.ok(res.text.includes("_TAIL"));
  });

  it("caps ultra-wide single lines while preserving head and tail context", () => {
    const giantLine = `{"props":"${"x".repeat(4000)}","tail_marker":"KEEP_ME"}`;
    const res = distillShellOutput(giantLine, { maxLineChars: 2000 });
    assert.equal(res.changed, true);
    assert.ok(res.stages.includes("wide_lines"));
    assert.ok(res.text.includes('{"props":"xxx'));
    assert.ok(res.text.includes("KEEP_ME"));
    assert.ok(res.text.length <= 2000);
  });

  it("leaves small clean outputs untouched", () => {
    const raw = "On branch main\nnothing to commit, working tree clean";
    const res = distillShellOutput(raw, {
      command: "git status",
      isError: false,
    });
    assert.equal(res.changed, false);
    assert.equal(res.text, raw);
  });

  it("folds timestamped test logs and preserves HTTP 500 records and Go failure details", () => {
    const reqLogs = Array.from({ length: 25 }, (_, i) =>
      JSON.stringify({
        account: "backup",
        channel: "relay",
        duration_ms: i,
        event: "responses_request",
        outcome: "error",
        status: 500,
        request_id: `relay-request-${i}`,
      }),
    );
    const printfLogs = Array.from(
      { length: 18 },
      (_, i) =>
        `2026/11/29 17:54:08 [OpenAI passthrough] matched auto-passthrough branch: account=${4500 + i} model=gpt-5.6 stream=false`,
    );
    const failures = [
      '{"level":"ERROR","msg":"critical failure context","code":500}',
      "--- FAIL: TestRoutePrecedence (0.01s)",
      "    relay_test.go:2562: response = 503, want 500",
      "FAIL",
      "FAIL\tgithub.com/example/relay\t0.56s",
    ];
    const raw = [...reqLogs, ...printfLogs, ...failures].join("\n");

    const res = distillShellOutput(raw, { isError: true });
    assert.equal(res.changed, true);
    assert.ok(res.stages.includes("test_logs"));
    const kept = res.text.split("\n");
    assert.deepEqual(
      kept.filter((line) => reqLogs.includes(line)),
      reqLogs,
    );
    assert.deepEqual(
      kept.filter((line) => failures.includes(line)),
      failures,
    );
    assert.ok(kept.includes(printfLogs[0]));
    assert.ok(!kept.includes(printfLogs[1]));
  });

  const httpRequestBatches = [200, 399, 400, 503].map((status) =>
    Array.from({ length: 20 }, (_, i) =>
      JSON.stringify({
        event: "http_request",
        path: "/api/inventory",
        method: "GET",
        status,
        request_id: `request-${status}-${i}`,
      }),
    ),
  );

  it("preserves HTTP 400 and 503 request records while folding repeated 200 and 399 records", () => {
    const result = distillShellOutput(httpRequestBatches.flat().join("\n"), {
      command: "go test ./...",
    });
    const kept = result.text.split("\n");
    for (const records of httpRequestBatches.slice(2)) {
      assert.deepEqual(
        kept.filter((line) => records.includes(line)),
        records,
      );
    }
    assert.ok(kept.includes(httpRequestBatches[0][0]));
    for (const records of httpRequestBatches.slice(0, 2)) {
      assert.ok(kept.filter((line) => records.includes(line)).length < records.length);
    }
  });

  for (const [bag, statusKey] of [
    ["attributes", "http.response.status_code"],
    ["attrs", "statusCode"],
    ["fields", "status"],
  ] as const) {
    it(`keeps numeric HTTP errors logged in ${bag}`, () => {
      const makeRecords = (status: number) =>
        Array.from({ length: 12 }, (_, i) =>
          JSON.stringify({
            level: "debug",
            event: "http_request",
            msg: "request completed",
            [bag]: { [statusKey]: status, request_id: `${status}-${i}` },
          }),
        );
      const failures = [...makeRecords(400), ...makeRecords(503)];
      const successes = makeRecords(399);
      const result = distillShellOutput([...successes, ...failures].join("\n"), {
        command: "go test ./...",
      });
      assert.ok(result.stages.includes("test_logs"));
      const kept = result.text.split("\n");
      assert.deepEqual(
        kept.filter((line) => failures.includes(line)),
        failures,
      );
      assert.ok(kept.filter((line) => successes.includes(line)).length < successes.length);
    });
  }

  it("compresses a flood of successful HTTP requests to less than 35 percent of its original size", () => {
    const raw = httpRequestBatches[0].join("\n");
    const result = distillShellOutput(raw, { command: "go test ./..." });
    assert.ok(result.text.length < raw.length * 0.35);
  });

  it("keeps the five passes preceding a Go timeout, its unfinished test, and the failure report", () => {
    const passes = Array.from({ length: 20 }, (_, i) => `--- PASS: TestPartition${i} (0.01s)`);
    const unfinished = "=== CONT  TestRefresh";
    const panic = "panic: test timed out after 2s";
    const stack = [
      "goroutine 12 [running]:",
      "example/store.TestRefresh()",
      "\t/work/store_test.go:32 +0x41",
    ];
    const summary = "FAIL\texample/store\t2.005s";
    const raw = [
      ...passes.flatMap((pass, i) => [`=== RUN   TestPartition${i}`, pass]),
      "=== RUN   TestRefresh",
      "=== PAUSE TestRefresh",
      unfinished,
      "waiting for the refresh response",
      "",
      panic,
      "",
      ...stack,
      summary,
    ].join("\n");
    const kept = distillShellOutput(raw, { command: "go test -v ./...", isError: true }).text.split(
      "\n",
    );
    assert.deepEqual(
      kept.filter((line) => passes.includes(line)),
      passes.slice(-5),
    );
    const evidence = [unfinished, panic, ...stack, summary];
    assert.deepEqual(
      kept.filter((line) => evidence.includes(line)),
      evidence,
    );
  });

  it("keeps the last five passes before each of two Go package timeouts", () => {
    const packages = ["store", "queue"].map((name) => ({
      passes: Array.from({ length: 8 }, (_, i) => `--- PASS: Test_${name}_${i} (0.01s)`),
      panic: "panic: test timed out after 2s",
      summary: `FAIL\texample/${name}\t2.005s`,
    }));
    const raw = packages
      .flatMap(({ passes, panic, summary }) => [...passes, panic, summary])
      .join("\n");
    const kept = distillShellOutput(raw, { command: "go test -v ./...", isError: true }).text.split(
      "\n",
    );
    const evidence = packages.flatMap(({ passes, panic, summary }) => [...passes, panic, summary]);
    assert.deepEqual(
      kept.filter((line) => evidence.includes(line)),
      packages.flatMap(({ passes, panic, summary }) => [...passes.slice(-5), panic, summary]),
    );
  });

  it("never misclassifies >10KB timestamped go test output as grep_fold", () => {
    const printfLogs = Array.from(
      { length: 120 },
      (_, i) =>
        `2026/11/29 17:54:08 [OpenAI passthrough] matched auto-passthrough branch: account=${4500 + i} name=acc${i} type=oauth model=gpt-5.6-sol stream=false`,
    );
    const raw = [
      ...printfLogs,
      "--- FAIL: TestOpenAIGatewayService_OAuthPassthrough (0.01s)",
      "    openai_oauth_passthrough_test.go:1086: expected msg_1, got msg_2",
      "FAIL",
      "FAIL\tgithub.com/Wei-Shaw/sub2api/internal/service\t5.634s",
    ].join("\n");
    assert.ok(raw.length > 12_000);

    const res = distillShellOutput(raw, { command: "go test ./internal/service", isError: true });
    assert.equal(res.changed, true);
    assert.ok(res.stages.includes("test_logs"));
    assert.ok(!res.stages.includes("grep_fold"));
    assert.ok(res.text.includes("expected msg_1, got msg_2"));
    assert.ok(res.text.length < 2_000, `expected <2000 chars, got ${res.text.length}`);
  });

  it("preserves go test -json failure events, lowercase error timestamp logs, and vitest run grep.test.ts failures", () => {
    // 1. `go test -json`: 13 pass events + 1 fail event must NEVER hide the failing test event.
    const events = [
      ...Array.from({ length: 13 }, (_, i) =>
        JSON.stringify({
          Time: "2026-11-29T00:00:00Z",
          Action: "pass",
          Package: "example/pkg",
          Test: `TestOk${i}`,
          Elapsed: 0.01,
        }),
      ),
      JSON.stringify({
        Time: "2026-11-29T00:00:01Z",
        Action: "fail",
        Package: "example/pkg",
        Test: "TestBroken",
        Elapsed: 0.02,
      }),
    ].join("\n");
    const rJson = distillShellOutput(events, { command: "go test -json ./...", isError: true });
    assert.ok(rJson.text.includes("TestBroken"));
    assert.ok(rJson.text.includes('"Action":"fail"'));

    // 2. Lowercase `error` in timestamped logs must NOT be collapsed.
    const tsLogs = Array.from(
      { length: 8 },
      (_, i) =>
        `2026/11/29 17:54:08 worker=${i} error: connection refused on shard=${i} details=${"x".repeat(80)}`,
    );
    const rawTs = [...tsLogs, "--- FAIL: TestShard", "FAIL\texample/pkg\t0.1s"].join("\n");
    const rTs = distillShellOutput(rawTs, { command: "go test ./...", isError: true });
    assert.ok(rTs.text.includes("worker=7 error: connection refused"));

    // 3. `vitest run grep.test.ts` must NOT trigger grep_fold just because the filename contains `grep`.
    const specLines = Array.from(
      { length: 45 },
      (_, i) => `src/grep.test.ts:${i + 1}: diagnostic detail ${"y".repeat(240)}`,
    );
    specLines.push("Expected: 99", "Received: 42");
    const rVitest = distillShellOutput(specLines.join("\n"), {
      command: "vitest run grep.test.ts",
      isError: true,
    });
    assert.ok(!rVitest.stages.includes("grep_fold"));
    assert.ok(rVitest.text.includes("Expected: 99"));
  });

  it("never folds >10KB compiler diagnostics (make/gcc/cargo/tsc) as grep_fold", () => {
    const diagLines: string[] = [];
    for (let i = 1; i <= 48; i++) {
      diagLines.push(
        `src/mod${i % 3}.cpp:${i * 5}:12: error: undefined symbol 'sym_${i}' in expression context ${"x".repeat(180)}`,
      );
    }
    diagLines.push("make: *** [Makefile:12: all] Error 1");
    const raw = diagLines.join("\n");
    assert.ok(raw.length > 10_240);

    // Without explicit grep command (both with `make` and with omitted command), all 48 errors must stay intact.
    const rMake = distillShellOutput(raw, { command: "make -j4", isError: true });
    assert.ok(!rMake.stages.includes("grep_fold"));
    assert.ok(rMake.text.includes("undefined symbol 'sym_48'"));
    assert.ok(rMake.text.includes("make: *** [Makefile:12: all] Error 1"));

    const rNoCmd = distillShellOutput(raw, { isError: true });
    assert.ok(!rNoCmd.stages.includes("grep_fold"));
    assert.ok(rNoCmd.text.includes("undefined symbol 'sym_48'"));

    // Go compiler diagnostics (`./file.go:1:3: undefined: symbolN`, no `error:` label) without command must stay intact.
    const goDiag = Array.from(
      { length: 48 },
      (_, i) => `./file.go:${i + 1}:3: undefined: symbol${i} ${"d".repeat(200)}`,
    ).join("\n");
    const rGoNoCmd = distillShellOutput(goDiag, { isError: true });
    assert.ok(!rGoNoCmd.stages.includes("grep_fold"));
    assert.ok(rGoNoCmd.text.includes("undefined: symbol47"));

    // Compound command `rg -n xyz input; make` must NOT let `rg` disable the compiler guard for `make`.
    const rCompound = distillShellOutput(raw, { command: "rg -n xyz input; make", isError: true });
    assert.ok(!rCompound.stages.includes("grep_fold"));
    assert.ok(rCompound.text.includes("undefined symbol 'sym_48'"));
  });

  it("does not treat file inspection, checklists, or spill-file reads as test runs, and supports pytest -v", () => {
    const checkLines = Array.from(
      { length: 30 },
      (_, i) => `  ✔ check item ${i} passed with detail ${"z".repeat(30)}`,
    );
    const raw = [...checkLines, "ℹ tests 30", "ℹ pass 30"].join("\n");

    // `ls && head -80 <log>`, leading-space `" head -80 log"`, and `cat pytest.log` must not fold as test_runner.
    for (const cmd of [
      "ls -la && head -80 build.log",
      "  head -80 build.log",
      "cat pytest.log",
      "ssh host cat sample.log",
      "ssh host 'cat sample.log'",
    ]) {
      const r = distillShellOutput(raw, { command: cmd, isError: false });
      assert.ok(
        !r.stages.includes("test_runner"),
        `command ${JSON.stringify(cmd)} must not fire test_runner`,
      );
      assert.equal(r.changed, false);
      assert.equal(r.text, raw, cmd);
    }

    const checklist = [...checkLines, "PASS"].join("\n");
    const rChecklist = distillShellOutput(checklist, { isError: false });
    assert.equal(rChecklist.changed, false);
    assert.equal(rChecklist.text, checklist);

    // Reading back plugin or host spill files via `cat` bypasses distillation, while `git diff packages/pi-shell-distill/src` does NOT bypass.
    for (const spillCmd of [
      "cat C:/Users/dev/AppData/Local/Temp/pi-shell-distill/pi-sd-bash-abc-0123456789ab.log",
      "cat /tmp/pi-bash-abc123.log",
    ]) {
      const rSpill = distillShellOutput(raw, { command: spillCmd, isError: false });
      assert.equal(rSpill.changed, false);
      assert.equal(rSpill.text, raw);
    }
    const wideNonSpill = `HEAD_${"q".repeat(3900)}_TAIL`;
    const rPkgPath = distillShellOutput(wideNonSpill, {
      command: "git diff packages/pi-shell-distill/src",
    });
    assert.equal(rPkgPath.changed, true);

    // Explicit `pytest -v` passing lines collapse while keeping failures/summaries.
    const pytestLines = [
      ...Array.from(
        { length: 40 },
        (_, i) =>
          `tests/test_mod.py::TestWarehouse::test_case_${i}[east::west] PASSED [ ${Math.min(100, i * 2)}%]`,
      ),
      "40 passed in 0.42s",
    ].join("\n");
    const rPytest = distillShellOutput(pytestLines, { command: "pytest -v", isError: false });
    assert.equal(rPytest.changed, true);
    assert.ok(rPytest.stages.includes("test_runner"));
    assert.ok(!rPytest.text.includes("TestWarehouse::test_case_"));
    assert.ok(rPytest.text.includes("40 passed in 0.42s"));
  });

  it("preserves byte-exact CRLF git diff (valid for git apply with autocrlf=false) and skips oversized hunks to include smaller ones", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const dir = mkdtempSync(join(tmpdir(), "pi-crlf-diff-"));
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: join(dir, "empty-gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "core.hooksPath",
      GIT_CONFIG_VALUE_0: join(dir, "disabled-hooks"),
      GIT_CONFIG_KEY_1: "commit.gpgsign",
      GIT_CONFIG_VALUE_1: "false",
      GIT_CONFIG_KEY_2: "tag.gpgSign",
      GIT_CONFIG_VALUE_2: "false",
    };
    try {
      execFileSync("git", ["init", "-q"], { cwd: dir, env: gitEnv });
      execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir, env: gitEnv });
      writeFileSync(join(dir, "crlf.txt"), "line1\r\nline2\r\nline3\r\n");
      execFileSync("git", ["add", "crlf.txt"], { cwd: dir, env: gitEnv });
      execFileSync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"],
        { cwd: dir, env: gitEnv },
      );
      writeFileSync(join(dir, "crlf.txt"), "line1\r\nline2_changed\r\nline3\r\n");
      const rawDiff = execFileSync("git", ["diff"], { cwd: dir, env: gitEnv }).toString("utf8");
      assert.ok(rawDiff.includes("\r\n"), "expected CRLF in raw git diff");

      const distilled = distillShellOutput(rawDiff, { command: "git diff" });
      assert.equal(distilled.changed, false);
      assert.equal(distilled.text, rawDiff);

      // Verify the returned diff applies cleanly under core.autocrlf=false after resetting working tree.
      execFileSync("git", ["checkout", "--", "crlf.txt"], { cwd: dir, env: gitEnv });
      const patchPath = join(dir, "out.patch");
      writeFileSync(patchPath, distilled.text);
      execFileSync("git", ["apply", "--check", patchPath], { cwd: dir, env: gitEnv });

      // Literal ANSI ESC bytes inside uncolored `git diff --no-color` must remain byte-exact and applicable.
      writeFileSync(join(dir, "esc.txt"), "\x1b[32mold\r\n");
      execFileSync("git", ["add", "esc.txt"], { cwd: dir, env: gitEnv });
      execFileSync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "esc"],
        { cwd: dir, env: gitEnv },
      );
      writeFileSync(join(dir, "esc.txt"), "new\r\n");
      const escDiff = execFileSync("git", ["diff", "--no-color"], {
        cwd: dir,
        env: gitEnv,
      }).toString("utf8");
      const rEsc = distillShellOutput(escDiff, { command: "git diff --no-color" });
      assert.equal(rEsc.changed, false);
      assert.equal(rEsc.text, escDiff);
      execFileSync("git", ["checkout", "--", "esc.txt"], { cwd: dir, env: gitEnv });
      writeFileSync(patchPath, rEsc.text);
      execFileSync("git", ["apply", "--check", patchPath], { cwd: dir, env: gitEnv });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Oversized first hunk must be skipped rather than aborting hunk preview before a small second hunk,
    // and trailing CR on the kept CRLF hunk must survive.
    const bigHunk = [
      "@@ -1,60 +1,60 @@",
      ...Array.from({ length: 60 }, (_, i) => `+const giant_line_${i} = "${"A".repeat(80)}";\r`),
    ].join("\n");
    const smallHunk = [
      "@@ -200,2 +200,3 @@",
      " function smallFix() {\r",
      "+  return 42;\r",
      " }\r",
    ].join("\n");
    const multiHunkDiff = [
      "diff --git a/src/big.ts b/src/big.ts",
      "index 111..222 100644",
      "--- a/src/big.ts",
      "+++ b/src/big.ts",
      bigHunk,
      smallHunk,
    ].join("\n");
    const folded = distillShellOutput(multiHunkDiff, { command: "git diff", maxDiffChars: 1200 });
    assert.equal(folded.changed, true);
    assert.ok(folded.stages.includes("git_diff"));
    assert.ok(folded.text.includes("return 42;\r\n }\r\n[... 1 more hunk(s)"));

    // 30-file diff under tight maxDiffChars:512 must still obey maxDiffChars strictly.
    const thirtyFiles = Array.from({ length: 30 }, (_, i) =>
      [
        `diff --git a/src/file_${i}.ts b/src/file_${i}.ts`,
        `--- a/src/file_${i}.ts`,
        `+++ b/src/file_${i}.ts`,
        "@@ -1 +1 @@",
        "-old",
        `+${"x".repeat(300)}`,
      ].join("\n"),
    ).join("\n");
    const tightDiff = distillShellOutput(thirtyFiles, { command: "git diff", maxDiffChars: 512 });
    assert.equal(tightDiff.changed, true);
    assert.ok(tightDiff.text.length <= 512, `expected <= 512 chars, got ${tightDiff.text.length}`);
  });

  it("protects wide ERROR JSON records, error/exception/JSON CR overwrites, and LF/CRLF Pi 1.7.0 truncation footers", () => {
    // 1. >2000-char ERROR JSON line must NOT lose its middle diagnostic message.
    const wideErr = JSON.stringify({
      level: "ERROR",
      padA: "A".repeat(1200),
      unique_root_cause: "ECONNREFUSED_SHARD_7",
      padB: "B".repeat(1200),
    });
    const rErr = distillShellOutput(wideErr, { isError: true, maxLineChars: 2000 });
    assert.ok(
      rErr.text.includes("ECONNREFUSED_SHARD_7"),
      "wide ERROR record middle diagnostic must survive",
    );

    // 2. Bare-CR overwrites after Error:, TypeError:, or severe JSON ERROR must keep the cause visible.
    assert.equal(
      cleanTerminalText("Error: database connection refused\rOK").text,
      "Error: database connection refused\nOK",
    );
    assert.equal(cleanTerminalText("TypeError: broken\rOK").text, "TypeError: broken\nOK");
    assert.equal(
      cleanTerminalText('{"level":"ERROR","msg":"UNIQUE_CAUSE"}\rOK').text,
      '{"level":"ERROR","msg":"UNIQUE_CAUSE"}\nOK',
    );

    // 3. Both LF and CRLF Pi 1.7.0 truncation footers + exit code must stay byte-for-byte verbatim at the end.
    const noisy = Array.from(
      { length: 30 },
      (_, i) => `[${i + 1}/100] Building CXX object a${i}.o`,
    ).join("\n");
    const footers = [
      "\n\n[Showing lines 501-1000 of 1000 (50KB limit). Full output: /tmp/pi-bash-123.log]\n\nCommand exited with code 1",
      "\r\n\r\n[Showing lines 501-1000 of 1000. Full output: /tmp/pi-bash-123.log]\r\n\r\nCommand exited with code 1",
      "\r\n\r\n[Showing last 2KB of line 1 (line is 10KB). Could not save the full output: disk full]\r\n\r\nCommand exited with code 1",
    ];
    for (const f of footers) {
      const rFooter = distillShellOutput(`${noisy}${f}`, { command: "ninja", isError: true });
      assert.equal(rFooter.changed, true);
      assert.ok(
        rFooter.text.endsWith(f),
        `expected Pi 1.7.0 footer verbatim (${JSON.stringify(f)}), got tail: ${JSON.stringify(rFooter.text.slice(-120))}`,
      );
    }
  });

  it("handles compound grep+wrapper commands, Windows drive diagnostics, JSON error messages, quoted Windows spill paths, CR warnings, and tight grep/diff/line caps", () => {
    // 1. `rg -n x; ./build.sh` and `rg x & make` must NOT disable compiler guard; pure `rg -n x | head -n 50` still folds.
    const gccErrors = Array.from(
      { length: 48 },
      (_, i) => `src/mod.cpp:${i + 1}:12: error: undefined symbol 's_${i}' ${"x".repeat(200)}`,
    ).join("\n");
    for (const cmd of ["rg -n x; ./build.sh", "rg x & make"]) {
      const r = distillShellOutput(gccErrors, { command: cmd, isError: true });
      assert.ok(
        !r.stages.includes("grep_fold"),
        `${cmd} must not trigger grep_fold on compiler output`,
      );
      assert.ok(r.text.includes("undefined symbol 's_47'"));
    }

    // 2. Drive-prefixed Windows diagnostics (`C:\src\main.go:1:3: ...`) without command must NOT trigger grep_fold.
    const winDiag = Array.from(
      { length: 48 },
      (_, i) => `C:\\src\\main.go:${i + 1}:3: assignment mismatch: cause${i} ${"y".repeat(200)}`,
    ).join("\n");
    const rWinDiag = distillShellOutput(winDiag, { isError: true });
    assert.ok(!rWinDiag.stages.includes("grep_fold"));
    assert.ok(rWinDiag.text.includes("cause47"));

    // 3. Same-schema JSON test logs without severity field must NOT omit records whose message mentions error.
    const jsonRecords = Array.from({ length: 10 }, (_, i) =>
      JSON.stringify({
        time: `2026-11-29T00:00:0${i}Z`,
        msg: i === 7 ? "error: UNIQUE_CAUSE" : "heartbeat",
        payload: `p_${i}_${"z".repeat(40)}`,
      }),
    );
    const goJsonRaw = [...jsonRecords, "--- FAIL: TestHeartbeat", "FAIL\texample/pkg\t0.1s"].join(
      "\n",
    );
    const rGoJson = distillShellOutput(goJsonRaw, { command: "go test ./...", isError: true });
    assert.ok(
      rGoJson.text.includes("UNIQUE_CAUSE"),
      "error-bearing JSON message must survive test log folding",
    );

    // 4. Quoted Windows spill path `Get-Content "C:\Temp\pi-bash-abc.log"` bypasses build_progress folding.
    const buildLines = Array.from(
      { length: 35 },
      (_, i) => `[${i + 1}/100] Building CXX object f${i}.o`,
    ).join("\n");
    const rWinSpill = distillShellOutput(buildLines, {
      command: 'Get-Content "C:\\Temp\\pi-bash-abc.log"',
    });
    assert.equal(rWinSpill.changed, false);
    assert.equal(rWinSpill.text, buildLines);

    // 5. Bare-CR warning overwrite preserves warning alongside final segment.
    assert.equal(cleanTerminalText("warning: UNIQUE_CAUSE\rOK").text, "warning: UNIQUE_CAUSE\nOK");

    // 6. Grep output with 120 distinct long filenames under tight `maxGrepChars: 512` stays strictly <= 512 chars.
    const manyFilesGrep = Array.from(
      { length: 120 },
      (_, i) =>
        `packages/very/deep/nested/module_${i}/subfile_${i}.ts:${i + 1}: const match_${i} = 1;`,
    ).join("\n");
    const rGrepTight = distillShellOutput(manyFilesGrep, {
      command: "rg -n match_",
      maxGrepChars: 512,
    });
    assert.equal(rGrepTight.changed, true);
    assert.ok(rGrepTight.stages.includes("grep_fold"));
    assert.ok(
      rGrepTight.text.length <= 512,
      `expected <= 512 chars, got ${rGrepTight.text.length}`,
    );

    // 7. `git show` with oversized commit message preamble + small file patch obeys `maxDiffChars: 512`.
    const gitShow = [
      "commit 0123456789abcdef0123456789abcdef01234567",
      "Author: Dev <dev@example.com>",
      "Date:   Mon Nov 29 00:00:00 2026 +0000",
      "",
      ...Array.from(
        { length: 20 },
        (_, i) => `    Commit message detail line ${i}: ${"m".repeat(50)}`,
      ),
      "",
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n");
    const rShow = distillShellOutput(gitShow, {
      command: "git show --no-color HEAD",
      maxDiffChars: 512,
    });
    assert.equal(rShow.changed, true);
    assert.ok(rShow.stages.includes("git_diff"));
    assert.ok(rShow.text.length <= 512, `expected <= 512 chars, got ${rShow.text.length}`);
    assert.ok(rShow.text.includes("preamble/commit header omitted"));
    assert.ok(rShow.text.includes("@@ -1 +1 @@"));

    // 8. Public API `maxLineChars: 32` strictly caps the returned line to <= 32 chars.
    const rTiny = distillShellOutput("X".repeat(1600), { maxLineChars: 32 });
    assert.equal(rTiny.changed, true);
    assert.ok(rTiny.text.length <= 32, `expected <= 32 chars, got ${rTiny.text.length}`);
  });

  it("handles Round-3 edge cases: non-piped grep companion, drive-relative diagnostics, nested JSON errors, WARN timestamps, cd&&cat, partial grep budget, 3-parent git --cc, CR tabs/standalone warnings, and surrogate pairs", () => {
    // 1. `rg x nowhere; head -48 file` with 48 compiler diagnostics must NOT fire grep_fold.
    const winDiag = Array.from(
      { length: 48 },
      (_, i) => `C:\\src\\main.go:${i + 1}:3: assignment mismatch: cause${i} ${"y".repeat(200)}`,
    ).join("\n");
    const rSeqHead = distillShellOutput(winDiag, {
      command: "rg x nowhere; head -48 file",
      isError: true,
    });
    assert.ok(!rSeqHead.stages.includes("grep_fold"));
    assert.ok(rSeqHead.text.includes("cause47"));

    // 2. Drive-relative Windows diagnostics `C:src\main.go:1:3:` without command must NOT fire grep_fold.
    const driveRelDiag = Array.from(
      { length: 48 },
      (_, i) => `C:src\\main.go:${i + 1}:3: assignment mismatch: cause${i} ${"y".repeat(200)}`,
    ).join("\n");
    const rDriveRel = distillShellOutput(driveRelDiag, { isError: true });
    assert.ok(!rDriveRel.stages.includes("grep_fold"));
    assert.ok(rDriveRel.text.includes("cause47"));

    // 3. Structured `error:{message:...}` and separate `message` alongside `msg:"heartbeat"` survive test_logs.
    const nestedErrLogs = Array.from({ length: 10 }, (_, i) =>
      JSON.stringify({
        time: `2026-11-29T00:00:0${i}Z`,
        msg: "heartbeat",
        message: i === 6 ? "error: UNIQUE_MSG_CAUSE" : "ok",
        error: i === 7 ? { message: "UNIQUE_OBJ_CAUSE" } : null,
        payload: `p_${i}_${"z".repeat(180)}`,
      }),
    );
    const rNested = distillShellOutput(
      [...nestedErrLogs, "--- FAIL: TestNested", "FAIL\texample/pkg\t0.1s"].join("\n"),
      {
        command: "go test ./...",
        isError: true,
      },
    );
    assert.ok(rNested.text.includes("UNIQUE_MSG_CAUSE"));
    assert.ok(rNested.text.includes("UNIQUE_OBJ_CAUSE"));

    // 4. Timestamped WARN records survive test_logs.
    const warnTsLogs = Array.from(
      { length: 10 },
      (_, i) =>
        `2026/11/29 17:54:08 WARN request id=${i === 7 ? "UNIQUE_WARN_CAUSE" : `req_${i}`} padding=${"p".repeat(120)}`,
    );
    const rWarnTs = distillShellOutput(
      [...warnTsLogs, "--- FAIL: TestWarn", "FAIL\texample/pkg\t0.1s"].join("\n"),
      {
        command: "go test ./...",
        isError: true,
      },
    );
    assert.ok(rWarnTs.text.includes("UNIQUE_WARN_CAUSE"));

    // 5. `cd project && cat pytest.log` is recognized as file inspection and does NOT fire test_runner.
    const savedGoEvents = [
      ...Array.from(
        { length: 30 },
        (_, i) => `=== RUN   TestSaved${i}\n--- PASS: TestSaved${i} (0.00s)`,
      ),
      "PASS",
      "ok  \texample/pkg\t0.10s",
    ].join("\n");
    const rCdCat = distillShellOutput(savedGoEvents, { command: "cd project && cat pytest.log" });
    assert.ok(!rCdCat.stages.includes("test_runner"));
    assert.ok(rCdCat.text.includes("TestSaved29"));

    // 6. Tight `maxGrepChars: 512` over 35 single-file matches still fits complete matches (>0/35).
    const singleFileGrep = Array.from(
      { length: 35 },
      (_, i) => `f:${i + 1}:match ${"x".repeat(50)}`,
    ).join("\n");
    const rFitGrep = distillShellOutput(singleFileGrep, {
      command: "rg -n match f",
      maxGrepChars: 512,
    });
    assert.equal(rFitGrep.changed, true);
    assert.ok(rFitGrep.text.length <= 512);
    assert.ok(
      !rFitGrep.text.includes("showing 0/35"),
      `expected >0 shown matches:\n${rFitGrep.text}`,
    );

    // 7. 3-parent `git show --cc` (`@@@@` hunk) counts hunks and +/- accurately.
    const threeParentDiff = [
      "commit abcdef",
      "Merge: 111 222 333",
      "",
      "diff --cc f",
      "index 1,2,3..4",
      "--- a/f",
      "+++ b/f",
      "@@@@ -1,3 -1,3 -1,3 +1,1 @@@@",
      "---old1",
      "-  old2",
      " - old3",
      "+++new1",
      ...Array.from({ length: 20 }, (_, i) => `   context_${i}_${"c".repeat(40)}`),
    ].join("\n");
    const r3p = distillShellOutput(threeParentDiff, {
      command: "git show --cc",
      maxDiffChars: 512,
    });
    assert.equal(r3p.changed, true);
    assert.ok(r3p.text.includes("f (+1/-3, 1 hunk)"), `expected 3-parent counts:\n${r3p.text}`);

    // 8. CR overwrites with tab (`warning\tCAUSE\rOK`) or standalone `WARNING\rOK` preserve warnings.
    assert.equal(cleanTerminalText("warning\tCAUSE\rOK").text, "warning\tCAUSE\nOK");
    assert.equal(cleanTerminalText("WARNING\rOK").text, "WARNING\nOK");

    // 9. Wide-line capping on multi-unit emoji never produces lone UTF-16 surrogates.
    for (const cap of [512, 513, 32, 33]) {
      const rEmoji = distillShellOutput("😀".repeat(1800), { maxLineChars: cap });
      assert.equal(rEmoji.changed, true);
      assert.ok(rEmoji.text.length <= cap);
      assert.equal(rEmoji.text.isWellFormed(), true, `lone surrogate at cap=${cap}`);
    }
  });

  it("preserves errors in DEBUG JSON records", () => {
    const dbgRecords = Array.from({ length: 10 }, (_, i) =>
      JSON.stringify({
        level: "debug",
        msg: "heartbeat",
        pad: "p".repeat(180),
        ...(i === 7 ? { error: { message: "UNIQUE_DEBUG_ERR" } } : {}),
      }),
    );
    const rDbgErr = distillShellOutput(
      [...dbgRecords, "--- FAIL: TestDbg", "FAIL\texample/pkg\t0.1s"].join("\n"),
      {
        command: "go test ./...",
        isError: true,
      },
    );
    assert.ok(
      rDbgErr.text.includes("UNIQUE_DEBUG_ERR"),
      "DEBUG record with populated error must survive",
    );
  });

  it("preserves errors in wide JSON records", () => {
    const wideJsonErr = JSON.stringify({
      msg: "heartbeat",
      padA: "a".repeat(1750),
      error: { message: "UNIQUE_WIDE_OBJ_ERR" },
      padB: "b".repeat(1750),
    });
    const rWideObj = distillShellOutput(
      `${wideJsonErr}\n--- FAIL: TestWide\nFAIL\texample/pkg\t0.1s`,
      {
        command: "go test ./...",
        isError: true,
        maxLineChars: 2000,
      },
    );
    assert.ok(
      rWideObj.text.includes("UNIQUE_WIDE_OBJ_ERR"),
      "wide JSON record with error object must survive",
    );
  });

  it("preserves compiler diagnostics through sort", () => {
    const winDiag = Array.from(
      { length: 48 },
      (_, i) => `C:\\src\\main.go:${i + 1}:3: assignment mismatch: cause${i} ${"y".repeat(200)}`,
    ).join("\n");
    const rSortN = distillShellOutput(winDiag, {
      command: "rg x nowhere | sort -n file",
      isError: true,
    });
    assert.ok(!rSortN.stages.includes("grep_fold"));
    assert.ok(rSortN.text.includes("cause47"));
  });

  it("O(L) grep folding over 4,000 distinct files completes quickly (< 250ms)", () => {
    // 5. O(L) grep folding over 4,000 distinct files completes quickly (< 250ms).
    const manyFiles = Array.from(
      { length: 4000 },
      (_, i) => `path${String(i).padStart(5, "0")}:1:hit_${i}`,
    ).join("\n");
    const t0 = performance.now();
    const rMany = distillShellOutput(manyFiles, { command: "rg -nH hit_" });
    const elapsed = performance.now() - t0;
    assert.equal(rMany.changed, true);
    assert.ok(elapsed < 250, `expected O(L) grep fold (<250ms), took ${elapsed.toFixed(1)}ms`);
  });

  it("CR overwrites preserve `[WARN]`, `[WARNING]`, and `ERR:`", () => {
    // 6. CR overwrites preserve `[WARN]`, `[WARNING]`, and `ERR:`.
    assert.equal(cleanTerminalText("[WARN] UNIQUE_CAUSE\rOK").text, "[WARN] UNIQUE_CAUSE\nOK");
    assert.equal(
      cleanTerminalText("[WARNING] UNIQUE_CAUSE\rOK").text,
      "[WARNING] UNIQUE_CAUSE\nOK",
    );
    assert.equal(cleanTerminalText("ERR: UNIQUE_CAUSE\rOK").text, "ERR: UNIQUE_CAUSE\nOK");
  });

  it("Build progress line carrying an inline diagnostic (`- warning: UNIQUE_CAUSE`) is preserved", () => {
    // 7. Build progress line carrying an inline diagnostic (`- warning: UNIQUE_CAUSE`) is preserved.
    const buildWithWarn = Array.from({ length: 35 }, (_, i) =>
      i === 7
        ? `[${i + 1}/100] Building CXX object mod_${i}.o - warning: UNIQUE_BUILD_WARN`
        : `[${i + 1}/100] Building CXX object mod_${i}.o`,
    ).join("\n");
    const rBuildWarn = distillShellOutput(buildWithWarn, { command: "ninja" });
    assert.equal(rBuildWarn.changed, true);
    assert.ok(rBuildWarn.text.includes("UNIQUE_BUILD_WARN"));
  });

  it("grep previews and wide-line cuts preserve emoji surrogate pairs", () => {
    const emojiGrep = Array.from(
      { length: 50 },
      (_, i) => `f.ts:${i + 1}:${"x".repeat(219)}😀${"z".repeat(60)}`,
    ).join("\n");
    const rEmojiGrep = distillShellOutput(emojiGrep, { command: "rg -n x f.ts" });
    assert.equal(rEmojiGrep.changed, true);
    assert.equal(rEmojiGrep.text.isWellFormed(), true, "grep preview split surrogate pair");

    const wide = `aaaaaa😀${"x".repeat(400)}😀zz`;
    const rWide = distillShellOutput(wide, { maxLineChars: 11 });
    assert.ok(rWide.stages.includes("wide_lines"));
    assert.equal(rWide.text, "aaaaaa…zz");
  });

  it("CR-overwritten DEBUG JSON record with populated `error` object survives CR cleanup", () => {
    // - CR-overwritten DEBUG JSON record with populated `error` object survives CR cleanup.
    const crDebugErr = `${JSON.stringify({ level: "debug", error: { message: "CR_OBJ_CAUSE" }, pad: "x".repeat(500) })}\rOK`;
    const rCrDbg = distillShellOutput(crDebugErr);
    assert.ok(rCrDbg.text.includes("CR_OBJ_CAUSE"));
  });

  it("Wide `[WARN] ... CAUSE ...` retained after CR cleanup is protected by `isProtectedDiagnosticLine`", () => {
    // - Wide `[WARN] ... CAUSE ...` retained after CR cleanup is protected by `isProtectedDiagnosticLine`.
    const wideCrWarn = `[WARN] ${"x".repeat(1750)}WIDE_WARN_CAUSE${"y".repeat(1750)}\rOK`;
    const rWideWarn = distillShellOutput(wideCrWarn);
    assert.ok(rWideWarn.text.includes("WIDE_WARN_CAUSE"));
  });

  it("`go test -json` protocol lines with long `Output` are preserved intact by `capWideLines`", () => {
    // - `go test -json` protocol lines with long `Output` are preserved intact by `capWideLines`.
    const goJsonLong = JSON.stringify({
      Time: "2026-11-29T00:00:00Z",
      Action: "output",
      Package: "example/pkg",
      Test: "TestLong",
      Output: `${"x".repeat(1550)}GO_JSON_CAUSE${"y".repeat(1550)}\n`,
    });
    const rGoJsonLong = distillShellOutput(goJsonLong, {
      command: "go test -json ./...",
      maxLineChars: 512,
    });
    assert.ok(rGoJsonLong.text.includes("GO_JSON_CAUSE"));
  });

  it('Non-Go-test JSON `{Action:"invoice", Package:"order", payload:...}` obeys maxLineChars: 512', () => {
    // - Non-Go-test JSON `{Action:"invoice", Package:"order", payload:...}` obeys maxLineChars: 512.
    const invoiceJson = JSON.stringify({
      Action: "invoice",
      Package: "order",
      payload: "z".repeat(6000),
    });
    const rInv = distillShellOutput(invoiceJson, { command: "cat order.json", maxLineChars: 512 });
    assert.equal(rInv.changed, true);
    assert.ok(rInv.text.length <= 512);
  });

  it("folds numbered matches across paths selected by a glob or brace expansion", () => {
    const raw = [...searchRecords, "src/app.ts-1-extra:1:match"].join("\n");
    for (const command of ["rg -n match src/app.ts*", "rg -n match src/app.ts{,-1-extra}"]) {
      const result = distillShellOutput(raw, { command, maxGrepChars: 512 });
      assert.ok(result.stages.includes("grep_fold"), command);
      assert.ok(result.text.includes("[grep summary: 41 matches across 2 files]"), command);
    }
  });

  it("Go 1.25 `attr` and `build-output` events survive maxLineChars: 512 untouched", () => {
    // - Go 1.25 `attr` and `build-output` events survive maxLineChars: 512 untouched.
    const goAttr = JSON.stringify({
      Time: "2026-11-29T00:00:00Z",
      Action: "attr",
      Package: "example/pkg",
      Test: "TestAttr",
      Key: "k",
      Value: "v".repeat(1300),
    });
    const goBuildOut = JSON.stringify({
      ImportPath: "example/pkg",
      Action: "build-output",
      Output: `${"a".repeat(20_000)}MIDDLE_BUILD_ERR${"b".repeat(20_000)}`,
    });
    const rGo125 = distillShellOutput(`${goAttr}\n${goBuildOut}`, {
      command: "go test -json ./...",
      maxLineChars: 512,
    });
    assert.equal(rGo125.changed, false);
    assert.ok(rGo125.text.includes("MIDDLE_BUILD_ERR"));
  });

  it("counts search records whose paths contain consecutive spaces", () => {
    const pathWithSpaces = "src/two  spaces.ts";
    const raw = [`${pathWithSpaces}:1:match`, ...searchRecords].join("\n");
    const result = distillShellOutput(raw, { command: "rg -n match src", maxGrepChars: 512 });
    assert.ok(result.stages.includes("grep_fold"));
    assert.ok(result.text.includes(`  ${pathWithSpaces} (1)`));
  });

  it("`git diff --no-index --word-diff=plain` preserves word-diff output instead of reporting `(+0/-0)`", () => {
    // - `git diff --no-index --word-diff=plain` preserves word-diff output instead of reporting `(+0/-0)`.
    const wordDiff = [
      "diff --git a/old b/new",
      "index 111..222 100644",
      "--- a/old",
      "+++ b/new",
      "@@ -1,100 +1,100 @@",
      ...Array.from(
        { length: 100 },
        (_, i) => `line ${i} [-oldword-]{+newword+} ${"p".repeat(80)}`,
      ),
    ].join("\n");
    const rWordDiff = distillShellOutput(wordDiff, {
      command: "git diff --no-index --word-diff=plain old new",
    });
    assert.equal(rWordDiff.changed, false);
  });

  it("Repeated identical `go tool test2json` events are never collapsed with non-JSON `[... repeated N more times]`", () => {
    // - Repeated identical `go tool test2json` events are never collapsed with non-JSON `[... repeated N more times]`.
    const dupGoEv = JSON.stringify({
      Time: "2026-11-29T00:00:00Z",
      Action: "output",
      Package: "example/pkg",
      Output: `heartbeat ${"x".repeat(40)}\n`,
    });
    const dupGoStream = Array.from({ length: 12 }, () => dupGoEv).join("\n");
    const rDupGo = distillShellOutput(dupGoStream, { command: "go tool test2json -p example" });
    assert.equal(rDupGo.changed, false);
    assert.ok(!rDupGo.text.includes("repeated"));
  });

  it("Package-less `go tool test2json` events (no `-p`) are preserved verbatim as JSONL", () => {
    // 14. Round-10 edges:
    // - Package-less `go tool test2json` events (no `-p`) are preserved verbatim as JSONL.
    const pkglessGoEv = JSON.stringify({
      Time: "2026-11-29T00:00:00Z",
      Action: "output",
      Output: `heartbeat ${"x".repeat(40)}\n`,
    });
    const rPkglessGo = distillShellOutput(
      Array.from({ length: 12 }, () => pkglessGoEv).join("\n"),
      {
        command: "go tool test2json",
      },
    );
    assert.equal(rPkglessGo.changed, false);
  });

  it("`git diff --no-index --output-indicator-new=X --output-indicator-old=Y` preserves custom-indicator patch", () => {
    // - `git diff --no-index --output-indicator-new=X --output-indicator-old=Y` preserves custom-indicator patch.
    const customIndDiff = [
      "diff --git a/old b/new",
      "index 111..222 100644",
      "--- a/old",
      "+++ b/new",
      "@@ -1,100 +1,100 @@",
      ...Array.from(
        { length: 100 },
        (_, i) => `Yold_line_${i}_${"a".repeat(120)}\nXnew_line_${i}_${"b".repeat(120)}`,
      ),
    ].join("\n");
    const rCustomInd = distillShellOutput(customIndDiff, {
      command: "git diff --no-index --output-indicator-new=X --output-indicator-old=Y old new",
    });
    assert.equal(rCustomInd.changed, false);
  });

  it("`go -C . tool test2json` preserves package-less repeated JSONL records verbatim", () => {
    const pkglessGoEv = JSON.stringify({
      Time: "2026-11-29T00:00:00Z",
      Action: "output",
      Output: `heartbeat ${"x".repeat(40)}\n`,
    });

    // 15. Round-11 edges:
    // - `go -C . tool test2json` preserves package-less repeated JSONL records verbatim.
    const rGoC = distillShellOutput(Array.from({ length: 12 }, () => pkglessGoEv).join("\n"), {
      command: "go -C . tool test2json",
    });
    assert.equal(rGoC.changed, false);
  });

  it("Single-sided custom output indicator (`--output-indicator-n=X`) never miscounts as `(+0/-100)`", () => {
    // - Single-sided custom output indicator (`--output-indicator-n=X`) never miscounts as `(+0/-100)`.
    const oneSidedInd = [
      "diff --git a/old b/new",
      "index 111..222 100644",
      "--- a/old",
      "+++ b/new",
      "@@ -1,100 +1,100 @@",
      ...Array.from(
        { length: 100 },
        (_, i) => `-old_line_${i}_${"a".repeat(120)}\nXnew_line_${i}_${"b".repeat(120)}`,
      ),
    ].join("\n");
    const rOneSided = distillShellOutput(oneSidedInd, {
      command: "git diff --no-index --output-indicator-n=X old new",
    });
    assert.equal(rOneSided.changed, false);
  });

  it("Under-budget `git diff --no-index --line-prefix='> '` bypasses generic repeat-line collapsing", () => {
    // - Under-budget `git diff --no-index --line-prefix='> '` bypasses generic repeat-line collapsing.
    const prefixedPatch = [
      "> diff --git a/repeatOld b/repeatNew",
      "> index 111..222 100644",
      "> --- a/repeatOld",
      "> +++ b/repeatNew",
      "> @@ -1,25 +1,25 @@",
      ...Array.from({ length: 25 }, () => "> -same_old_line_content_12345678901234567890"),
      ...Array.from({ length: 25 }, () => "> +same_new_line_content_12345678901234567890"),
    ].join("\n");
    const rPrefixed = distillShellOutput(prefixedPatch, {
      command: "git diff --no-index --line-prefix='> ' repeatOld repeatNew",
    });
    assert.equal(rPrefixed.changed, false);
  });

  it("Pino numeric error records (`level: 50`) during `npm test` are NEVER grouped/omitted by `collapseTestLogFloods`", () => {
    // - Pino numeric error records (`level: 50`) during `npm test` are NEVER grouped/omitted by `collapseTestLogFloods`.
    const pinoErrors = [
      ...Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({
          level: 50,
          time: 1700000000000 + i,
          replica: `db-replica-${i}`,
          msg: `connection closed on replica ${i} ${"x".repeat(80)}`,
        }),
      ),
      "Tests: 1 failed, 1 total",
    ].join("\n");
    const rPino = distillShellOutput(pinoErrors, { command: "npm test", isError: true });
    assert.ok(rPino.text.includes("db-replica-11"), `Pino level:50 error lost:\n${rPino.text}`);
  });

  it("keeps numbered matches without a filename prefix verbatim", () => {
    const raw = Array.from(
      { length: 40 },
      (_, i) => `${i + 1}:109:match ${i} ${"x".repeat(80)}`,
    ).join("\n");
    const result = distillShellOutput(raw, {
      command: "rg -n match transcript",
      maxGrepChars: 512,
    });
    assert.ok(!result.stages.includes("grep_fold"));
    assert.equal(result.text, raw);
  });

  it("counts a path starting with a brace when its match ends with a brace", () => {
    const raw = ["{fragment:1:match }", ...searchRecords].join("\n");
    const result = distillShellOutput(raw, { command: "rg -n match", maxGrepChars: 512 });
    assert.ok(result.stages.includes("grep_fold"));
    assert.ok(result.text.includes("  {fragment (1)"));
  });

  it("Abbreviated `git diff --no-index --line-pref='> '` preserves under-budget patch verbatim", () => {
    const prefixedPatch = [
      "> diff --git a/repeatOld b/repeatNew",
      "> index 111..222 100644",
      "> --- a/repeatOld",
      "> +++ b/repeatNew",
      "> @@ -1,25 +1,25 @@",
      ...Array.from({ length: 25 }, () => "> -same_old_line_content_12345678901234567890"),
      ...Array.from({ length: 25 }, () => "> +same_new_line_content_12345678901234567890"),
    ].join("\n");

    // - Abbreviated `git diff --no-index --line-pref='> '` preserves under-budget patch verbatim.
    const rPrefAbbr = distillShellOutput(prefixedPatch, {
      command: "git diff --no-index --line-pref='> ' repeatOld repeatNew",
    });
    assert.equal(rPrefAbbr.changed, false);
  });

  it('Python `logging.ERROR` records (`levelname: "ERROR"`) during `pytest` are NEVER omitted', () => {
    // - Python `logging.ERROR` records (`levelname: "ERROR"`) during `pytest` are NEVER omitted.
    const pyErrors = [
      ...Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({
          levelname: "ERROR",
          name: "db.pool",
          replica: `py-replica-${i}`,
          msg: `connection closed on replica ${i} ${"x".repeat(80)}`,
        }),
      ),
      "1 failed in 0.20s",
    ].join("\n");
    const rPyErr = distillShellOutput(pyErrors, { command: "pytest", isError: true });
    assert.ok(
      rPyErr.text.includes("py-replica-11"),
      `Python levelname:ERROR lost:\n${rPyErr.text}`,
    );
  });

  it("preserves filename-less matches with repeated path-like text", () => {
    const raw = Array.from(
      { length: 40 },
      (_, i) => `src${i % 2}.ts:12:hit ${i} ${"x".repeat(80)}`,
    ).join("\n");
    const result = distillShellOutput(raw, { command: "rg hit transcript", maxGrepChars: 512 });
    assert.ok(!result.stages.includes("grep_fold"));
    assert.equal(result.text, raw);
  });

  it("Git shortest unique abbreviation `--lin='> '` preserves under-budget patch verbatim", () => {
    const prefixedPatch = [
      "> diff --git a/repeatOld b/repeatNew",
      "> index 111..222 100644",
      "> --- a/repeatOld",
      "> +++ b/repeatNew",
      "> @@ -1,25 +1,25 @@",
      ...Array.from({ length: 25 }, () => "> -same_old_line_content_12345678901234567890"),
      ...Array.from({ length: 25 }, () => "> +same_new_line_content_12345678901234567890"),
    ].join("\n");

    // - Git shortest unique abbreviation `--lin='> '` preserves under-budget patch verbatim.
    const rLinAbbr = distillShellOutput(prefixedPatch, {
      command: "git diff --no-index --lin='> ' repeatOld repeatNew",
    });
    assert.equal(rLinAbbr.changed, false);
  });

  it('OpenTelemetry `severityNumber: 17` / `severityText: "ERROR"` records during `npm test` are NEVER omitted', () => {
    // - OpenTelemetry `severityNumber: 17` / `severityText: "ERROR"` records during `npm test` are NEVER omitted.
    const otelErrors = [
      ...Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({
          severityNumber: 17,
          severityText: "ERROR",
          replica: `otel-replica-${i}`,
          body: `db replica ${i} closed ${"x".repeat(80)}`,
        }),
      ),
      "Tests: 1 failed, 1 total",
    ].join("\n");
    const rOtel = distillShellOutput(otelErrors, { command: "npm test", isError: true });
    assert.ok(
      rOtel.text.includes("otel-replica-11"),
      `OTel severityNumber:17 error lost:\n${rOtel.text}`,
    );
  });

  it("TAP `# SKIP` / `# TODO` lines in `node --test --test-reporter=tap` are NEVER misreported as passing tests", () => {
    // - TAP `# SKIP` / `# TODO` lines in `node --test --test-reporter=tap` are NEVER misreported as passing tests.
    const tapSkips = [
      "TAP version 13",
      ...Array.from(
        { length: 20 },
        (_, i) => `ok ${i + 1} - case ${i + 1} # SKIP pending ${"z".repeat(30)}`,
      ),
      "1..20",
      "# tests 20",
      "# pass 0",
      "# skipped 20",
    ].join("\n");
    const rTapSkip = distillShellOutput(tapSkips, {
      command: "node --test --test-reporter=tap skips.mjs",
    });
    assert.ok(
      !rTapSkip.text.includes("passing test lines"),
      `TAP SKIP miscounted as passing:\n${rTapSkip.text}`,
    );
  });

  it("preserves unnumbered matches when only some lines look numbered", () => {
    const raw = [...searchRecords, "src/other.ts:match without a number"].join("\n");
    const result = distillShellOutput(raw, {
      command: "rg match src/app.ts src/other.ts",
      maxGrepChars: 512,
    });
    assert.ok(!result.stages.includes("grep_fold"));
    assert.equal(result.text, raw);
  });

  it("Colored oversized `git diff --no-index --color=always` strips ANSI and folds into git_diff summary", () => {
    // - Colored oversized `git diff --no-index --color=always` strips ANSI and folds into git_diff summary.
    const coloredBigDiff = [
      "\x1b[1mdiff --git a/oldrep b/newrep\x1b[m",
      "\x1b[1mindex 111..222 100644\x1b[m",
      "\x1b[1m--- a/oldrep\x1b[m",
      "\x1b[1m+++ b/newrep\x1b[m",
      "\x1b[36m@@ -1,150 +1,150 @@\x1b[m",
      ...Array.from(
        { length: 150 },
        (_, i) =>
          `\x1b[31m-old_line_${i}_${"a".repeat(60)}\x1b[m\n\x1b[32m+new_line_${i}_${"b".repeat(60)}\x1b[m`,
      ),
    ].join("\n");
    const rColoredDiff = distillShellOutput(coloredBigDiff, {
      command: "git diff --no-index --color=always oldrep newrep",
    });
    assert.equal(rColoredDiff.changed, true);
    assert.ok(rColoredDiff.stages.includes("git_diff"));
    assert.ok(rColoredDiff.text.includes("(+150/-150, 1 hunk)"));
  });

  it('Elastic Common Schema `"log.level":"error"` records during `npm test` are NEVER omitted', () => {
    // - Elastic Common Schema `"log.level":"error"` records during `npm test` are NEVER omitted.
    const ecsErrors = [
      ...Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({
          "log.level": "error",
          replica: `ecs-replica-${i}`,
          body: `db replica ${i} closed ${"x".repeat(80)}`,
        }),
      ),
      "Tests: 1 failed, 1 total",
    ].join("\n");
    const rEcs = distillShellOutput(ecsErrors, { command: "npm test", isError: true });
    assert.ok(rEcs.text.includes("ecs-replica-11"), `ECS log.level:error lost:\n${rEcs.text}`);
  });

  it('Serilog compact JSON (`"@l":"Error"`) and journald (`"PRIORITY":"3"`) records during `npm test` are NEVER omitted', () => {
    // - Serilog compact JSON (`"@l":"Error"`) and journald (`"PRIORITY":"3"`) records during `npm test` are NEVER omitted.
    const serilogErrors = [
      ...Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({
          "@t": `2026-11-30T00:00:0${i % 10}Z`,
          "@l": "Error",
          "@mt": `db replica ${i} disconnected ${"x".repeat(80)}`,
          replica: `serilog-replica-${i}`,
        }),
      ),
      "Tests: 1 failed, 1 total",
    ].join("\n");
    const rSerilog = distillShellOutput(serilogErrors, { command: "npm test", isError: true });
    assert.ok(
      rSerilog.text.includes("serilog-replica-11"),
      `Serilog @l:Error lost:\n${rSerilog.text}`,
    );

    const journaldErrors = [
      ...Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({
          PRIORITY: "3",
          SYSLOG_IDENTIFIER: "db",
          MESSAGE: `db replica ${i} disconnected ${"x".repeat(80)}`,
          replica: `journald-replica-${i}`,
        }),
      ),
      "Tests: 1 failed, 1 total",
    ].join("\n");
    const rJournald = distillShellOutput(journaldErrors, { command: "npm test", isError: true });
    assert.ok(
      rJournald.text.includes("journald-replica-11"),
      `journald PRIORITY:3 lost:\n${rJournald.text}`,
    );
  });

  it("`cargo test --lib --offline --message-format=json` preserves all 12 `compiler-message` diagnostic records", () => {
    // - `cargo test --lib --offline --message-format=json` preserves all 12 `compiler-message` diagnostic records.
    const cargoJsonErrors = [
      ...Array.from({ length: 12 }, (_, i) =>
        JSON.stringify({
          reason: "compiler-message",
          package_id: "demo 0.1.0",
          target: { name: "demo" },
          message: {
            level: "error",
            rendered: `error[E0425]: cannot find function \`missing_replica_${i}\` in this scope ${"x".repeat(80)}`,
          },
        }),
      ),
      JSON.stringify({ reason: "build-finished", success: false }),
    ].join("\n");
    const rCargoJson = distillShellOutput(cargoJsonErrors, {
      command: "cargo test --lib --offline --message-format=json",
      isError: true,
    });
    assert.ok(
      rCargoJson.text.includes("missing_replica_11"),
      `Cargo compiler-message lost:\n${rCargoJson.text}`,
    );
  });

  it("folds numbered records still present after a field-cutting pipe", () => {
    const result = distillShellOutput(searchRecords.join("\n"), {
      command: "rg -nH match one.log second.txt | cut -d: -f3-",
      maxGrepChars: 512,
    });
    assert.ok(result.stages.includes("grep_fold"));
    assert.ok(result.text.includes("[grep summary: 40 matches across 1 file]"));
  });

  it("Timestamped CRITICAL lines inside `npm test` are never collapsed by `collapseTestLogFloods`", () => {
    // - Timestamped CRITICAL lines inside `npm test` are never collapsed by `collapseTestLogFloods`.
    const tsCritical = Array.from(
      { length: 8 },
      (_, i) => `2026-01-12 10:12:30 CRITICAL replica=${i} disconnected shard=${"x".repeat(90)}`,
    ).join("\n");
    const rTsCrit = distillShellOutput(tsCritical, { command: "npm test", isError: true });
    assert.ok(rTsCrit.text.includes("replica=7"), `CRITICAL timestamp line lost:\n${rTsCrit.text}`);
  });

  it("preserves heading-formatted search output before wide-line capping", () => {
    const raw = `src/app.ts\n1:match ${"x".repeat(4_096)}`;
    const result = distillShellOutput(raw, { command: "rg --heading -n match src" });
    assert.deepEqual(result.stages, []);
    assert.equal(result.text, raw);
  });

  it("Reading a raw spill via stdin `cat < pi-sd-bash-abc-123456789abc.log` bypasses `wide_lines`", () => {
    // - Reading a raw spill via stdin `cat < pi-sd-bash-abc-123456789abc.log` bypasses `wide_lines`.
    const wideSpillBody = "abc".repeat(1200);
    const rStdinSpill = distillShellOutput(wideSpillBody, {
      command: "cat < pi-sd-bash-abc-123456789abc.log",
    });
    assert.equal(rStdinSpill.changed, false);
    assert.equal(rStdinSpill.text, wideSpillBody);
  });

  it("Earlier folding stages (`collapseDebugLogs` and `collapseBuildProgress`) preserve CRITICAL lines", () => {
    // - Earlier folding stages (`collapseDebugLogs` and `collapseBuildProgress`) preserve CRITICAL lines.
    const dbgCrit = Array.from(
      { length: 8 },
      (_, i) => `2026-01-12 10:12:30 [DEBUG] CRITICAL replica=${i} disconnected ${"x".repeat(90)}`,
    ).join("\n");
    assert.ok(
      distillShellOutput(dbgCrit, { command: "npm test", isError: true }).text.includes(
        "replica=7",
      ),
    );
    const buildCrit = Array.from(
      { length: 8 },
      (_, i) => `[${i + 1}/8] Building CRITICAL replica=${i} disconnected ${"x".repeat(90)}`,
    ).join("\n");
    assert.ok(
      distillShellOutput(buildCrit, { command: "ninja", isError: true }).text.includes("replica=0"),
    );
  });

  it("Carriage-return cleanup preserves Rust coded errors (`error[E0308]: ...`)", () => {
    // - Carriage-return cleanup preserves Rust coded errors (`error[E0308]: ...`).
    const crRust = `error[E0308]: mismatched types\r${"x".repeat(900)}\rdone`;
    const rCrRust = distillShellOutput(crRust, { command: "cargo check", isError: true });
    assert.ok(
      rCrRust.text.includes("error[E0308]: mismatched types"),
      `Rust CR error lost:\n${rCrRust.text}`,
    );
  });

  it("preserves formatted search output before terminal cleanup and wide-line capping", () => {
    const prettyAnsi = `\x1b[35mone.log\x1b[0m\n1:hit ${"x".repeat(4_096)}`;
    for (const command of ["rg --pretty hit one.log", "rg -p hit one.log", "rg -np hit one.log"]) {
      const result = distillShellOutput(prettyAnsi, { command });
      assert.deepEqual(result.stages, [], command);
      assert.equal(result.text, prettyAnsi, command);
    }
    const rgJsonWide = JSON.stringify({
      type: "match",
      data: {
        path: { text: "tailhit.txt" },
        lines: { text: `${"x".repeat(4096)}hit\n` },
        submatches: [{ match: { text: "hit" }, start: 4096, end: 4099 }],
      },
    });
    const rRgJson = distillShellOutput(rgJsonWide, { command: "rg --json hit tailhit.txt" });
    assert.equal(rRgJson.changed, false);
    assert.deepEqual(rRgJson.stages, []);
    assert.equal(rRgJson.text, rgJsonWide);
  });

  it("preserves unnumbered matches with an embedded path and number in the content", () => {
    const raw = Array.from(
      { length: 40 },
      (_, i) => `one.log:src${i % 2}.ts:12:hit ${i} ${"x".repeat(80)}`,
    ).join("\n");
    const result = distillShellOutput(raw, { command: "rg -H hit one.log", maxGrepChars: 512 });
    assert.ok(!result.stages.includes("grep_fold"));
    assert.equal(result.text, raw);
  });

  it("NUL-delimited `rg -n --null hit one.log second.txt` stays verbatim instead of reporting 96 fake files", () => {
    // - NUL-delimited `rg -n --null hit one.log second.txt` stays verbatim instead of reporting 96 fake files.
    const nulOut = Array.from(
      { length: 48 },
      (_, i) =>
        `${i < 24 ? "one.log" : "second.txt"}\0${i + 1}:src${i % 2}.ts:12:hit ${"x".repeat(240)}`,
    ).join("\n");
    assert.equal(
      distillShellOutput(nulOut, { command: "rg -n --null hit one.log second.txt" }).changed,
      false,
    );
  });

  it("Debug and build progress folding preserve named exceptions (`TypeError:`)", () => {
    // - Debug and build progress folding preserve named exceptions (`TypeError:`).
    const dbgTypeErr = Array.from(
      { length: 8 },
      (_, i) => `[DEBUG] TypeError: task=${i} ${"x".repeat(90)}`,
    ).join("\n");
    assert.ok(
      distillShellOutput(dbgTypeErr, { command: "npm test", isError: true }).text.includes(
        "task=7",
      ),
    );
    const buildTypeErr = Array.from(
      { length: 8 },
      (_, i) => `[${i + 1}/8] Building TypeError: task=${i} ${"x".repeat(90)}`,
    ).join("\n");
    assert.ok(
      distillShellOutput(buildTypeErr, { command: "ninja", isError: true }).text.includes("task=0"),
    );
  });

  it("Grouped `(rg --json hit wide)` and escaped `rg -e hit\\|y --json wide` preserve wide JSON verbatim", () => {
    const rgJsonWide = JSON.stringify({
      type: "match",
      data: {
        path: { text: "tailhit.txt" },
        lines: { text: `${"x".repeat(4096)}hit\n` },
        submatches: [{ match: { text: "hit" }, start: 4096, end: 4099 }],
      },
    });

    // 24. Round-20 edges:
    // - Grouped `(rg --json hit wide)` and escaped `rg -e hit\|y --json wide` preserve wide JSON verbatim.
    assert.equal(
      distillShellOutput(rgJsonWide, { command: "(rg --json hit wide)" }).changed,
      false,
    );
    assert.equal(
      distillShellOutput(rgJsonWide, { command: "rg -e hit\\|y --json wide" }).changed,
      false,
    );
  });

  it("`git -C . grep -nz hit -- wide` preserves NUL-delimited output verbatim", () => {
    // - `git -C . grep -nz hit -- wide` preserves NUL-delimited output verbatim.
    const gitNulWide = `wide\x001:${"x".repeat(4096)}hit\n`;
    assert.equal(
      distillShellOutput(gitNulWide, { command: "git -C . grep -nz hit -- wide" }).changed,
      false,
    );
  });

  it("GNU `grep -z hit z` preserves all 5 NUL-terminated records verbatim", () => {
    // - GNU `grep -z hit z` preserves all 5 NUL-terminated records verbatim.
    const gnuZ = `${Array.from({ length: 5 }, (_, i) => `hit${i}${"x".repeat(900)}`).join("\0")}\0`;
    const rGnuZ = distillShellOutput(gnuZ, { command: "grep -z hit z" });
    assert.equal(rGnuZ.changed, false);
    assert.equal(rGnuZ.text, gnuZ);
  });

  it("preserves numbered hits whose colon-bearing filenames produce repeated visible path and line pairs", () => {
    const raw = [
      ...Array.from({ length: 20 }, (_, i) => `dir/file:12:a:${i + 1}:hit ${"x".repeat(80)}`),
      ...Array.from({ length: 20 }, (_, i) => `dir/file:12:b:${i + 1}:hit ${"x".repeat(80)}`),
    ].join("\n");
    const result = distillShellOutput(raw, { command: "rg -nH hit dir", maxGrepChars: 512 });
    assert.ok(!result.stages.includes("grep_fold"));
    assert.equal(result.text, raw);
  });

  it("Structured debug JSON & timestamped test logs preserve named exceptions (`TypeError:`, `InvalidOperationException:`)", () => {
    // - Structured debug JSON & timestamped test logs preserve named exceptions (`TypeError:`, `InvalidOperationException:`).
    const jsonDbgTypeErr = Array.from({ length: 8 }, (_, i) =>
      JSON.stringify({ level: "debug", msg: `TypeError: task=${i} ${"x".repeat(130)}` }),
    ).join("\n");
    assert.ok(
      distillShellOutput(jsonDbgTypeErr, { command: "npm test", isError: true }).text.includes(
        "task=7",
      ),
    );
    const tsNamedExc = Array.from(
      { length: 8 },
      (_, i) => `2026-01-12 10:12:30 InvalidOperationException: task=${i} ${"x".repeat(130)}`,
    ).join("\n");
    assert.ok(
      distillShellOutput(tsNamedExc, { command: "npm test", isError: true }).text.includes(
        "task=7",
      ),
    );
  });

  it("`git diff` path with directory ending in ` b` (`A b/test`) attributes stats to `A b/test` (not `test b/A b/test`)", () => {
    // - `git diff` path with directory ending in ` b` (`A b/test`) attributes stats to `A b/test` (not `test b/A b/test`).
    const spaceBDiff = [
      "diff --git a/A b/test b/A b/test",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/A b/test",
      "@@ -0,0 +1,48 @@",
      ...Array.from({ length: 48 }, (_, i) => `+line ${i} ${"x".repeat(240)}`),
    ].join("\n");
    const rSpaceBDiff = distillShellOutput(spaceBDiff, {
      command: "git diff --cached -- 'A b/test'",
    });
    assert.equal(rSpaceBDiff.changed, true);
    assert.ok(
      rSpaceBDiff.text.includes("  A b/test (+48/-0, 1 hunk)"),
      `wrong diff path:\n${rSpaceBDiff.text}`,
    );
    assert.ok(!rSpaceBDiff.text.includes("test b/A b/test"));
  });

  it("GNU abbreviation `grep --null-d hit z` and `env -C . grep -z hit z` preserve all 5 NUL-terminated records", () => {
    const gnuZ = `${Array.from({ length: 5 }, (_, i) => `hit${i}${"x".repeat(900)}`).join("\0")}\0`;

    // - GNU abbreviation `grep --null-d hit z` and `env -C . grep -z hit z` preserve all 5 NUL-terminated records.
    assert.equal(distillShellOutput(gnuZ, { command: "grep --null-d hit z" }).changed, false);
    assert.equal(distillShellOutput(gnuZ, { command: "env -C . grep -z hit z" }).changed, false);
  });

  it('Structured debug JSON with `body: "TypeError: ..."` preserves all 8 lines', () => {
    // - Structured debug JSON with `body: "TypeError: ..."` preserves all 8 lines.
    const jsonBodyTypeErr = Array.from({ length: 8 }, (_, i) =>
      JSON.stringify({ level: "debug", body: `TypeError: task=${i} ${"x".repeat(130)}` }),
    ).join("\n");
    assert.ok(
      distillShellOutput(jsonBodyTypeErr, { command: "npm test", isError: true }).text.includes(
        "task=7",
      ),
    );
  });

  it("`git diff --no-prefix --cached -- 'A b/test'` attributes stats to `A b/test` (not `diff --git ...`)", () => {
    // - `git diff --no-prefix --cached -- 'A b/test'` attributes stats to `A b/test` (not `diff --git ...`).
    const noPrefixDiff = [
      "diff --git A b/test A b/test",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ A b/test",
      "@@ -0,0 +1,48 @@",
      ...Array.from({ length: 48 }, (_, i) => `+line ${i} ${"x".repeat(240)}`),
    ].join("\n");
    const rNoPrefix = distillShellOutput(noPrefixDiff, {
      command: "git diff --no-prefix --cached -- 'A b/test'",
    });
    assert.equal(rNoPrefix.changed, true);
    assert.ok(
      rNoPrefix.text.includes("  A b/test (+48/-0, 1 hunk)"),
      `wrong --no-prefix path:\n${rNoPrefix.text}`,
    );
    assert.ok(!rNoPrefix.text.includes("  diff --git "));
  });

  it("`git diff --no-prefix --cached -- b/test` retains the real `b/` directory prefix", () => {
    // - `git diff --no-prefix --cached -- b/test` retains the real `b/` directory prefix.
    const noPrefixBDirDiff = [
      "diff --git b/test b/test",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/test",
      "@@ -0,0 +1,48 @@",
      ...Array.from({ length: 48 }, (_, i) => `+hit${i}${"x".repeat(240)}`),
    ].join("\n");
    const rNoPrefixB = distillShellOutput(noPrefixBDirDiff, {
      command: "git diff --no-prefix --cached -- b/test",
    });
    assert.equal(rNoPrefixB.changed, true);
    assert.ok(
      rNoPrefixB.text.includes("  b/test (+48/-0, 1 hunk)"),
      `dropped leading b/:\n${rNoPrefixB.text}`,
    );
  });

  it("`env -S 'rg --pretty' hit wide` preserves formatted ripgrep output verbatim", () => {
    // - `env -S 'rg --pretty' hit wide` preserves formatted ripgrep output verbatim.
    const prettyWide = `\x1b[35mwide\x1b[0m\n\x1b[32m1\x1b[0m:${"x".repeat(4096)}\x1b[1;31mhit\x1b[0m\n`;
    assert.equal(
      distillShellOutput(prettyWide, { command: "env -S 'rg --pretty' hit wide" }).changed,
      false,
    );
    assert.equal(
      distillShellOutput(prettyWide, { command: "env -iS'rg --pretty' hit wide" }).changed,
      false,
    );
  });

  it("Structured debug JSON with populated `exception` field preserves all 8 lines", () => {
    // - Structured debug JSON with populated `exception` field preserves all 8 lines.
    const jsonExceptionField = Array.from({ length: 8 }, (_, i) =>
      JSON.stringify({ level: "debug", exception: `TypeError: task=${i} ${"x".repeat(130)}` }),
    ).join("\n");
    assert.ok(
      distillShellOutput(jsonExceptionField, { command: "npm test" }).text.includes("task=7"),
    );
  });

  it("Git C-quoted filenames strip synthetic `a/`/`b/` and `i/`/`w/` prefixes cleanly", () => {
    // - Git C-quoted filenames strip synthetic `a/`/`b/` and `i/`/`w/` prefixes cleanly.
    const quotedCafeDiff = [
      'diff --git "a/caf\\303\\251" "b/caf\\303\\251"',
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      '+++ "b/caf\\303\\251"',
      "@@ -0,0 +1,48 @@",
      ...Array.from({ length: 48 }, (_, i) => `+hit${i}${"x".repeat(240)}`),
    ].join("\n");
    const rQuotedCafe = distillShellOutput(quotedCafeDiff, {
      command: "git diff --cached -- café",
    });
    assert.ok(
      rQuotedCafe.text.includes('  "caf\\303\\251" (+48/-0, 1 hunk)'),
      `retained b/ prefix:\n${rQuotedCafe.text}`,
    );
    const quotedMnemDiff = quotedCafeDiff
      .replace('"a/caf\\303\\251" "b/caf\\303\\251"', '"i/caf\\303\\251" "w/caf\\303\\251"')
      .replace('+++ "b/caf\\303\\251"', '+++ "w/caf\\303\\251"');
    const rQuotedMnem = distillShellOutput(quotedMnemDiff, {
      command: "git -c diff.mnemonicPrefix=true diff --cached -- café",
    });
    assert.ok(
      rQuotedMnem.text.includes('  "caf\\303\\251" (+48/-0, 1 hunk)'),
      `retained i/w/ prefix:\n${rQuotedMnem.text}`,
    );
  });

  it("Embedded literal `\\r` followed by `diff --git a/fake b/fake` inside an added line never splits sections", () => {
    // - Embedded literal `\r` followed by `diff --git a/fake b/fake` inside an added line never splits sections.
    const crDiff = [
      "diff --git a/crfile b/crfile",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/crfile",
      "@@ -0,0 +1,49 @@",
      "+content\rdiff --git a/fake b/fake",
      ...Array.from({ length: 48 }, (_, i) => `+hit${i}${"x".repeat(240)}`),
    ].join("\n");
    const rCrDiff = distillShellOutput(crDiff, { command: "git diff --cached -- crfile" });
    assert.ok(
      rCrDiff.text.includes("[git diff summary: 1 file]"),
      `split on embedded CR:\n${rCrDiff.text}`,
    );
    assert.ok(
      rCrDiff.text.includes("  crfile (+49/-0, 1 hunk)"),
      `lost 48 additions:\n${rCrDiff.text}`,
    );
  });

  it("GNU `env -S 'rg\\_--pretty'` separator preserves formatted ripgrep output verbatim", () => {
    const prettyWide = `\x1b[35mwide\x1b[0m\n\x1b[32m1\x1b[0m:${"x".repeat(4096)}\x1b[1;31mhit\x1b[0m\n`;

    // - GNU `env -S 'rg\_--pretty'` separator preserves formatted ripgrep output verbatim.
    assert.equal(
      distillShellOutput(prettyWide, { command: "env -S 'rg\\_--pretty' hit wide" }).changed,
      false,
    );
  });

  it('OpenTelemetry nested `attributes["exception.message"]` preserves structured debug logs', () => {
    // - OpenTelemetry nested `attributes["exception.message"]` preserves structured debug logs.
    const otelDebug = Array.from({ length: 8 }, (_, i) =>
      JSON.stringify({
        level: "debug",
        attributes: { "exception.message": `TypeError: task=${i} ${"x".repeat(130)}` },
      }),
    ).join("\n");
    assert.ok(distillShellOutput(otelDebug, { command: "npm test" }).text.includes("task=7"));
  });

  it("keeps search output intact when a record has an invalid path or line number", () => {
    for (const line of [
      "error: notes:1:match",
      " src/indented.ts:1:match",
      "src/app.ts:041:match",
    ]) {
      const raw = [...searchRecords, line].join("\n");
      const result = distillShellOutput(raw, {
        command: "grep -nH match src/app.ts 'error: notes'",
        maxGrepChars: 512,
      });
      assert.ok(!result.stages.includes("grep_fold"), line);
      assert.equal(result.text, raw, line);
    }
  });

  it("`git diff --cached --src-prefix=old/ --dst-prefix=new/` strips custom destination prefix `new/`", () => {
    // - `git diff --cached --src-prefix=old/ --dst-prefix=new/` strips custom destination prefix `new/`.
    const customPrefixDiff = [
      "diff --git old/f new/f",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ new/f",
      "@@ -0,0 +1,48 @@",
      ...Array.from({ length: 48 }, (_, i) => `+hit${i}${"x".repeat(240)}`),
    ].join("\n");
    const rCustomPfx = distillShellOutput(customPrefixDiff, {
      command: "git diff --cached --src-prefix=old/ --dst-prefix=new/",
    });
    assert.ok(
      rCustomPfx.text.includes("  f (+48/-0, 1 hunk)"),
      `kept new/ prefix:\n${rCustomPfx.text}`,
    );
    assert.ok(!rCustomPfx.text.includes("new/f"));
  });

  it("GNU `env -S 'TEST=A\\tB rg --pretty'` keeps `\\t` inside the env assignment value and preserves formatted ripgrep output", () => {
    const prettyWide = `\x1b[35mwide\x1b[0m\n\x1b[32m1\x1b[0m:${"x".repeat(4096)}\x1b[1;31mhit\x1b[0m\n`;

    // - GNU `env -S 'TEST=A\tB rg --pretty'` keeps `\t` inside the env assignment value and preserves formatted ripgrep output.
    assert.equal(
      distillShellOutput(prettyWide, { command: "env -S 'TEST=A\\tB rg --pretty' hit wide" })
        .changed,
      false,
    );
  });

  it("Reverse `git diff --cached -R --src-prefix=old/ --dst-prefix=new/` strips swapped `new/` prefix cleanly", () => {
    // - Reverse `git diff --cached -R --src-prefix=old/ --dst-prefix=new/` strips swapped `new/` prefix cleanly.
    const revDiff = [
      "diff --git new/f old/f",
      "deleted file mode 100644",
      "index 1111111..0000000",
      "--- new/f",
      "+++ /dev/null",
      "@@ -1,48 +0,0 @@",
      ...Array.from({ length: 48 }, (_, i) => `-hit${i}${"x".repeat(240)}`),
    ].join("\n");
    const rRev = distillShellOutput(revDiff, {
      command: "git diff --cached -R --src-prefix=old/ --dst-prefix=new/",
    });
    assert.ok(rRev.text.includes("  f (+0/-48, 1 hunk)"), `kept new/ on -R:\n${rRev.text}`);
    assert.ok(!rRev.text.includes("new/f"));
  });

  it("Non-ASCII C-quoted custom prefix `--src-prefix=é/ --dst-prefix=é/` strips `\\\\303\\\\251/` cleanly", () => {
    // - Non-ASCII C-quoted custom prefix `--src-prefix=é/ --dst-prefix=é/` strips `\\303\\251/` cleanly.
    const nonAsciiPfxDiff = [
      'diff --git "\\303\\251/f" "\\303\\251/f"',
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      '+++ "\\303\\251/f"',
      "@@ -0,0 +1,48 @@",
      ...Array.from({ length: 48 }, (_, i) => `+hit${i}${"x".repeat(240)}`),
    ].join("\n");
    const rNonAsciiPfx = distillShellOutput(nonAsciiPfxDiff, {
      command: "git -c core.quotePath=true diff --cached --src-prefix=é/ --dst-prefix=é/",
    });
    assert.ok(
      rNonAsciiPfx.text.includes("  f (+48/-0, 1 hunk)"),
      `kept octal prefix:\n${rNonAsciiPfx.text}`,
    );
    assert.ok(!rNonAsciiPfx.text.includes("\\303\\251/"));
  });

  it("U+00A0 NBSP inside `env -S 'TEST=A\\u00A0B rg --pretty'` does not split assignment and preserves output", () => {
    const prettyWide = `\x1b[35mwide\x1b[0m\n\x1b[32m1\x1b[0m:${"x".repeat(4096)}\x1b[1;31mhit\x1b[0m\n`;

    // - U+00A0 NBSP inside `env -S 'TEST=A\u00A0B rg --pretty'` does not split assignment and preserves output.
    assert.equal(
      distillShellOutput(prettyWide, { command: "env -S 'TEST=A\u00A0B rg --pretty' hit wide" })
        .changed,
      false,
    );
  });

  it('.NET JSON `LogLevel: "Error"` survives bare-CR overwrite', () => {
    // - .NET JSON `LogLevel: "Error"` survives bare-CR overwrite.
    const dotnetCr = `{"LogLevel":"Error","Message":"disk offline"}\rdone\n${"x".repeat(5000)}`;
    assert.ok(distillShellOutput(dotnetCr).text.includes("disk offline"));
  });

  it("Git `-SR` is pickaxe search for `R` (not reverse `-R`), so `old/` / `new/` prefixes are NOT swapped", () => {
    // - Git `-SR` is pickaxe search for `R` (not reverse `-R`), so `old/` / `new/` prefixes are NOT swapped.
    const pickaxeDiff = [
      "diff --git old/f new/f",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ new/f",
      "@@ -0,0 +1,48 @@",
      ...Array.from({ length: 48 }, (_, i) => `+R${i}${"x".repeat(240)}`),
    ].join("\n");
    const rPickaxe = distillShellOutput(pickaxeDiff, {
      command: "git diff --cached -SR --src-prefix=old/ --dst-prefix=new/",
    });
    assert.ok(
      rPickaxe.text.includes("  f (+48/-0, 1 hunk)"),
      `wrong -SR prefix:\n${rPickaxe.text}`,
    );
    assert.ok(!rPickaxe.text.includes("new/f"));
  });

  it('`core.quotePath=false` with literal non-ASCII + escaped tab prefix (`"é\\t/f"`) strips cleanly', () => {
    // - `core.quotePath=false` with literal non-ASCII + escaped tab prefix (`"é\t/f"`) strips cleanly.
    const quotePathFalseDiff = [
      'diff --git "é\\t/f" "é\\t/f"',
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      '+++ "é\\t/f"',
      "@@ -0,0 +1,48 @@",
      ...Array.from({ length: 48 }, (_, i) => `+R${i}${"x".repeat(240)}`),
    ].join("\n");
    const rQuoteFalse = distillShellOutput(quotePathFalseDiff, {
      command: "git -c core.quotePath=false diff --cached --src-prefix='é\t/' --dst-prefix='é\t/'",
    });
    assert.ok(
      rQuoteFalse.text.includes("  f (+48/-0, 1 hunk)"),
      `kept literal UTF-8 tab prefix:\n${rQuoteFalse.text}`,
    );
    assert.ok(!rQuoteFalse.text.includes("é\\t/"));
  });

  it("Bare Bash env assignment with U+00A0 NBSP (`TEST=A\\u00A0B rg --pretty hit wide`) preserves formatted rg output", () => {
    const prettyWide = `\x1b[35mwide\x1b[0m\n\x1b[32m1\x1b[0m:${"x".repeat(4096)}\x1b[1;31mhit\x1b[0m\n`;

    // - Bare Bash env assignment with U+00A0 NBSP (`TEST=A\u00A0B rg --pretty hit wide`) preserves formatted rg output.
    assert.equal(
      distillShellOutput(prettyWide, { command: "TEST=A\u00A0B rg --pretty hit wide" }).changed,
      false,
    );
  });

  it("Go `log/slog` signed level offset (`WARN+1`) survives bare-CR overwrite in both JSON and text forms", () => {
    // - Go `log/slog` signed level offset (`WARN+1`) survives bare-CR overwrite in both JSON and text forms.
    const slogJsonCr = `{"level":"WARN+1","msg":"disk offline"}\rdone\n${"x".repeat(5000)}`;
    assert.ok(distillShellOutput(slogJsonCr).text.includes("disk offline"));
    const slogTextCr = `level=WARN+1 msg="disk offline"\rdone\n${"x".repeat(5000)}`;
    assert.ok(distillShellOutput(slogTextCr).text.includes("disk offline"));
  });

  it("Standard terminal reset `tput -T xterm sgr0` (`\\x1b(B\\x1b[m`) strips completely with no stray `\\x1b(B`", () => {
    // - Standard terminal reset `tput -T xterm sgr0` (`\x1b(B\x1b[m`) strips completely with no stray `\x1b(B`.
    assert.equal(cleanTerminalText("\x1b(B\x1b[mOK").text, "OK");
  });

  it("Color-only `git diff --word-diff=color` preserves ANSI edit boundaries verbatim (no `ansi_diff` stripping)", () => {
    // - Color-only `git diff --word-diff=color` preserves ANSI edit boundaries verbatim (no `ansi_diff` stripping).
    const colorWordDiff = [
      "\x1b[1mdiff --git a/f b/f\x1b[m",
      "\x1b[1mindex 1111111..2222222 100644\x1b[m",
      "\x1b[1m--- a/f\x1b[m",
      "\x1b[1m+++ b/f\x1b[m",
      "\x1b[36m@@ -1,48 +1,48 @@\x1b[m",
      ...Array.from(
        { length: 48 },
        (_, i) => `item ${i} \x1b[31mOLD\x1b[m\x1b[32mNEW\x1b[m ${"x".repeat(200)}`,
      ),
    ].join("\n");
    const rColorWord = distillShellOutput(colorWordDiff, { command: "git diff --word-diff=color" });
    assert.equal(rColorWord.changed, false);
    assert.ok(rColorWord.text.includes("\x1b[31mOLD\x1b[m\x1b[32mNEW\x1b[m"));
  });

  it("Git prefixes supplied via `-c diff.srcPrefix=old/ -c diff.dstPrefix=new/` strip cleanly to repository path `f`", () => {
    const pickaxeDiff = [
      "diff --git old/f new/f",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ new/f",
      "@@ -0,0 +1,48 @@",
      ...Array.from({ length: 48 }, (_, i) => `+R${i}${"x".repeat(240)}`),
    ].join("\n");

    // - Git prefixes supplied via `-c diff.srcPrefix=old/ -c diff.dstPrefix=new/` strip cleanly to repository path `f`.
    const rCfgPrefix = distillShellOutput(pickaxeDiff, {
      command: "git -c diff.srcPrefix=old/ -c diff.dstPrefix=new/ diff --cached",
    });
    assert.ok(
      rCfgPrefix.text.includes("  f (+48/-0, 1 hunk)"),
      `kept -c prefix:\n${rCfgPrefix.text}`,
    );
    assert.ok(!rCfgPrefix.text.includes("new/f"));
  });

  it('Escaped quote in bare Bash env assignment (`TEST=A\\"B rg --pretty R f`) preserves formatted ripgrep output', () => {
    const prettyWide = `\x1b[35mwide\x1b[0m\n\x1b[32m1\x1b[0m:${"x".repeat(4096)}\x1b[1;31mhit\x1b[0m\n`;

    // - Escaped quote in bare Bash env assignment (`TEST=A\"B rg --pretty R f`) preserves formatted ripgrep output.
    assert.equal(
      distillShellOutput(prettyWide, { command: 'TEST=A\\"B rg --pretty R f' }).changed,
      false,
    );
  });

  it('Plain-text logfmt DEBUG run with populated `err="connection reset by peer"` preserves the error line', () => {
    // - Plain-text logfmt DEBUG run with populated `err="connection reset by peer"` preserves the error line.
    const logfmtDebug = Array.from({ length: 20 }, (_, i) =>
      i === 7
        ? `level=debug msg="poll ${i}" err="connection reset by peer" ${"x".repeat(100)}`
        : `level=debug msg="poll ${i}" ${"x".repeat(100)}`,
    ).join("\n");
    const rLogfmt = distillShellOutput(logfmtDebug);
    assert.ok(
      rLogfmt.text.includes("connection reset by peer"),
      `hid logfmt err:\n${rLogfmt.text}`,
    );
  });

  it("Standard xterm save/restore cursor escapes (`\\x1b7` / `\\x1b8`, `tput sc`/`rc`) strip cleanly", () => {
    // - Standard xterm save/restore cursor escapes (`\x1b7` / `\x1b8`, `tput sc`/`rc`) strip cleanly.
    assert.equal(cleanTerminalText("\x1b7ok\x1b8").text, "ok");
  });

  it("keeps distinct matches with a repeated path and line number verbatim", () => {
    const raw = [...searchRecords, "src/app.ts:40:match again"].join("\n");
    const result = distillShellOutput(raw, {
      command: "grep -nHo 'match[^;]*' src/app.ts",
      maxGrepChars: 512,
    });
    assert.ok(!result.stages.includes("grep_fold"));
    assert.equal(result.text, raw);
  });

  it("Headerless color-word diff (`git diff --no-index --color-words old new | tail -n 1`) keeps ANSI edit boundaries", () => {
    // - Headerless color-word diff (`git diff --no-index --color-words old new | tail -n 1`) keeps ANSI edit boundaries.
    const headerlessColorWord = "key \x1b[31mOLD\x1b[m\x1b[32mNEW\x1b[m\n";
    const rHeaderlessCw = distillShellOutput(headerlessColorWord, {
      command: "git diff --no-index --color-words old new | tail -n 1",
    });
    assert.equal(rHeaderlessCw.changed, false);
    assert.equal(rHeaderlessCw.text, headerlessColorWord);
  });

  it("`-c diff.noprefix=false` retains separately configured `-c diff.srcPrefix=old/ -c diff.dstPrefix=new/`", () => {
    const pickaxeDiff = [
      "diff --git old/f new/f",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ new/f",
      "@@ -0,0 +1,48 @@",
      ...Array.from({ length: 48 }, (_, i) => `+R${i}${"x".repeat(240)}`),
    ].join("\n");

    // - `-c diff.noprefix=false` retains separately configured `-c diff.srcPrefix=old/ -c diff.dstPrefix=new/`.
    const rNoPfxFalse = distillShellOutput(pickaxeDiff, {
      command:
        "git -c diff.srcPrefix=old/ -c diff.dstPrefix=new/ -c diff.noprefix=false diff --cached",
    });
    assert.ok(
      rNoPfxFalse.text.includes("  f (+48/-0, 1 hunk)"),
      `lost custom prefix on noprefix=false:\n${rNoPfxFalse.text}`,
    );
    assert.ok(!rNoPfxFalse.text.includes("new/f"));
  });

  it('Quoted env assignment ending in escaped backslash (`TEST="A\\\\" rg --pretty R f`) preserves formatted ripgrep output', () => {
    const prettyWide = `\x1b[35mwide\x1b[0m\n\x1b[32m1\x1b[0m:${"x".repeat(4096)}\x1b[1;31mhit\x1b[0m\n`;

    // - Quoted env assignment ending in escaped backslash (`TEST="A\\" rg --pretty R f`) preserves formatted ripgrep output.
    assert.equal(
      distillShellOutput(prettyWide, { command: 'TEST="A\\\\" rg --pretty R f' }).changed,
      false,
    );
  });

  it("JSON DEBUG folding preserves records with populated `failure` or `stderr` fields", () => {
    // - JSON DEBUG folding preserves records with populated `failure` or `stderr` fields.
    const jsonFailDebug = Array.from({ length: 20 }, (_, i) =>
      JSON.stringify(
        i === 7
          ? {
              level: "debug",
              msg: `poll ${i}`,
              failure: "connection reset by peer",
              pad: "x".repeat(100),
            }
          : i === 12
            ? {
                level: "debug",
                msg: `poll ${i}`,
                stderr: "port already in use",
                pad: "x".repeat(100),
              }
            : { level: "debug", msg: `poll ${i}`, pad: "x".repeat(100) },
      ),
    ).join("\n");
    const rJsonFail = distillShellOutput(jsonFailDebug);
    assert.ok(
      rJsonFail.text.includes("connection reset by peer"),
      `hid JSON failure:\n${rJsonFail.text}`,
    );
    assert.ok(
      rJsonFail.text.includes("port already in use"),
      `hid JSON stderr:\n${rJsonFail.text}`,
    );
  });

  it("Linear-time test-runner detection on large unbroken base64 line (no quadratic `\\S+::\\S+` backtracking)", () => {
    // - Linear-time test-runner detection on large unbroken base64 line (no quadratic `\S+::\S+` backtracking).
    const b64 = Buffer.alloc(32_768, 90).toString("base64");
    const tStart = performance.now();
    distillShellOutput(b64, { command: "base64 f" });
    assert.ok(
      performance.now() - tStart < 100,
      "test-runner check regressed to quadratic time on base64",
    );
  });

  it("Headerless `git diff --color=never -- f | tail -n 1` preserves literal file escape bytes verbatim", () => {
    // 33. Round-29 edges:
    // - Headerless `git diff --color=never -- f | tail -n 1` preserves literal file escape bytes verbatim.
    const literalEscPatchLine = "+hello \x1b[31mRED\x1b[m\n";
    const rNoColorPatch = distillShellOutput(literalEscPatchLine, {
      command: "git diff --color=never -- f | tail -n 1",
    });
    assert.equal(rNoColorPatch.changed, false);
    assert.equal(rNoColorPatch.text, literalEscPatchLine);
  });

  it('Quoted redirection target ending in `\\\\` (`rg 2>"A\\\\" --pretty hit f`) does not swallow `--pretty`', () => {
    const prettyWide = `\x1b[35mwide\x1b[0m\n\x1b[32m1\x1b[0m:${"x".repeat(4096)}\x1b[1;31mhit\x1b[0m\n`;

    // - Quoted redirection target ending in `\\` (`rg 2>"A\\" --pretty hit f`) does not swallow `--pretty`.
    assert.equal(
      distillShellOutput(prettyWide, { command: 'rg 2>"A\\\\" --pretty hit f' }).changed,
      false,
    );
  });

  it("POSIX line continuation (`rg --pre\\\\\\ntty hit ff`) preserves formatted ripgrep output", () => {
    const prettyWide = `\x1b[35mwide\x1b[0m\n\x1b[32m1\x1b[0m:${"x".repeat(4096)}\x1b[1;31mhit\x1b[0m\n`;

    // - POSIX line continuation (`rg --pre\\\ntty hit ff`) preserves formatted ripgrep output.
    assert.equal(
      distillShellOutput(prettyWide, { command: "rg --pre\\\ntty hit ff" }).changed,
      false,
    );
  });

  it("Plain logfmt DEBUG folding preserves `error_code`, `error_message`, `failure_reason`, and `fatal`", () => {
    // - Plain logfmt DEBUG folding preserves `error_code`, `error_message`, `failure_reason`, and `fatal`.
    for (const field of [
      "error_code=ECONNRESET",
      "error_message=boom",
      "failure_reason=timeout",
      "fatal=oom",
    ]) {
      const lines20 = Array.from({ length: 20 }, (_, i) =>
        i === 7
          ? `level=debug msg="poll ${i}" ${field} ${"x".repeat(100)}`
          : `level=debug msg="poll ${i}" ${"x".repeat(100)}`,
      ).join("\n");
      const rField = distillShellOutput(lines20);
      assert.ok(rField.text.includes(field), `plain logfmt DEBUG hid ${field}:\n${rField.text}`);
    }
  });

  it('Linear-time processing on dotted wide line `"a.".repeat(50_000)` (no quadratic `CR_ERROR_SIGNAL_RE` backtracking)', () => {
    // - Linear-time processing on dotted wide line `"a.".repeat(50_000)` (no quadratic `CR_ERROR_SIGNAL_RE` backtracking).
    const dottedWide = "a.".repeat(50_000);
    const tDot = performance.now();
    distillShellOutput(dottedWide, { command: "echo test" });
    assert.ok(performance.now() - tDot < 100, "dotted wide line regressed to quadratic time");
  });

  it("Git `color.diff` overrides `color.ui`, `off` disables color, and default piped `git diff` emits no ANSI colors", () => {
    const literalEscPatchLine = "+hello \x1b[31mRED\x1b[m\n";

    // 34. Round-30 edges:
    // - Git `color.diff` overrides `color.ui`, `off` disables color, and default piped `git diff` emits no ANSI colors.
    for (const cmd of [
      "git -c color.diff=never -c color.ui=always diff -- f | tail -n 1",
      "git -c color.diff=off diff -- f | tail -n 1",
      "git diff -- f | tail -n 1",
    ]) {
      const rGitPipe = distillShellOutput(literalEscPatchLine, { command: cmd });
      assert.equal(rGitPipe.changed, false, `unexpectedly stripped literal ESC for ${cmd}`);
      assert.equal(rGitPipe.text, literalEscPatchLine);
    }
  });

  it("Plain logfmt DEBUG folding matches full `ERROR_VALUE_KEYS` parity (`exception.message`, `error.type`, `@x`)", () => {
    // - Plain logfmt DEBUG folding matches full `ERROR_VALUE_KEYS` parity (`exception.message`, `error.type`, `@x`).
    for (const field of [
      "exception.message=ECONNRESET",
      "error.type=ECONNRESET",
      "@x=ECONNRESET",
    ]) {
      const lines20 = Array.from({ length: 20 }, (_, i) =>
        i === 7
          ? `level=debug msg="poll ${i}" ${field} ${"x".repeat(100)}`
          : `level=debug msg="poll ${i}" ${"x".repeat(100)}`,
      ).join("\n");
      const rField = distillShellOutput(lines20);
      assert.ok(
        rField.text.includes("ECONNRESET"),
        `plain logfmt DEBUG hid ${field}:\n${rField.text}`,
      );
    }
  });

  it("POSIX shell option clusters (`bash -ec`, `sh -euo pipefail -c`, `bash -eoc pipefail`, `bash -O extglob -ec`) unwrap inner `rg --pretty` preservation", () => {
    const prettyWide = `\x1b[35mwide\x1b[0m\n\x1b[32m1\x1b[0m:${"x".repeat(4096)}\x1b[1;31mhit\x1b[0m\n`;

    // - POSIX shell option clusters (`bash -ec`, `sh -euo pipefail -c`, `bash -eoc pipefail`, `bash -O extglob -ec`) unwrap inner `rg --pretty` preservation.
    assert.equal(
      distillShellOutput(prettyWide, { command: "bash -ec 'rg --pretty hit wide'" }).changed,
      false,
    );
    assert.equal(
      distillShellOutput(prettyWide, { command: "sh -euo pipefail -ec 'rg --pretty hit wide'" })
        .changed,
      false,
    );
    assert.equal(
      distillShellOutput(prettyWide, { command: "bash -eoc pipefail 'rg --pretty hit wide'" })
        .changed,
      false,
    );
    assert.equal(
      distillShellOutput(prettyWide, { command: "bash -O extglob -ec 'rg --pretty hit wide'" })
        .changed,
      false,
    );
  });

  it("Round-31 (#2) & Round-32 (#2): Git detached-value options (`-S`, `-I`) skip their operand while optional-attached flags (`--abbrev`) do not swallow `--no-color`", () => {
    // - Round-31 (#2) & Round-32 (#2): Git detached-value options (`-S`, `-I`) skip their operand while optional-attached flags (`--abbrev`) do not swallow `--no-color`.
    const pickaxeEscLine = "+hello --color \x1b[31mRED\x1b[m\n";
    for (const cmd of [
      "git -c color.diff=never diff --no-index -S --color a b | tail -1",
      "git -c color.diff=never diff --no-index -I --color a b | tail -1",
      "git -c color.diff=never diff --no-index --ignore-matching-l --color a b | tail -1",
      "git -c color.diff=never diff --no-index --sr --color a b | tail -1",
      "git -c color.diff=never diff --no-index --ds --color a b | tail -1",
      "git -c color.diff=never diff --no-index --l --color a b | tail -1",
      "git -c color.diff=never log -g --grep-reflog --color --pretty=%s | tail -1",
      "git -c color.diff=always diff --no-index --abbrev --no-color a b | tail -1",
    ]) {
      const rGitOpt = distillShellOutput(pickaxeEscLine, { command: cmd });
      assert.equal(rGitOpt.changed, false, `unexpectedly stripped ESC for ${cmd}`);
      assert.equal(rGitOpt.text, pickaxeEscLine);
    }
  });

  it("Round-35 (#1): Short `--line-prefix` spellings (`--l=P`, `--li=P`) preserve literal ESC bytes verbatim", () => {
    // - Round-35 (#1): Short `--line-prefix` spellings (`--l=P`, `--li=P`) preserve literal ESC bytes verbatim.
    const linePrefixEsc = "P\x1b[32m+\x1b[m\x1b[32mtext \x1b[31mRED\x1b[m\n";
    for (const cmd of [
      "git diff --no-index --color=always --l=P a b | tail -1",
      "git diff --no-index --color=always --li=P a b | tail -1",
    ]) {
      const rLp = distillShellOutput(linePrefixEsc, { command: cmd });
      assert.equal(rLp.changed, false, `unexpectedly stripped ESC for ${cmd}`);
      assert.equal(rLp.text, linePrefixEsc);
    }
  });

  it("preserves literal escapes in Git blobs and commit messages", () => {
    // - Round-36 (#1, #2) & Round-37 (#1, #2): Direct `git show HEAD:plain`, `git show --color=always <blob-id>`,
    // and `git log -1 [--no-color] --format=%B` containing a colored-looking `diff --git` line preserve literal ESC bytes verbatim.
    const blobEsc = "hello \x1b[31mred\x1b[m\n";
    for (const cmd of [
      "git show HEAD:plain",
      "git show --color=always 0123456789abcdef0123456789abcdef01234567",
    ]) {
      const rBlob = distillShellOutput(blobEsc, { command: cmd });
      assert.equal(rBlob.changed, false, `unexpectedly stripped ESC for ${cmd}`);
      assert.equal(rBlob.text, blobEsc);
    }

    const fakeColoredLog = `\x1b[1mdiff --git a/f b/f\x1b[m\n${Array.from({ length: 40 }, (_, i) => `\x1b[31mliteral_${i}\x1b[m\n`).join("")}`;
    for (const cmd of [
      "git log -1 --no-color --format=%B",
      "git log -1 --format=%B",
      "git log -1 --color=always --format=%B",
      "git show --color=always 0123456789abcdef0123456789abcdef01234567",
    ]) {
      const rLog = distillShellOutput(fakeColoredLog, { command: cmd });
      assert.equal(rLog.changed, false, `unexpectedly stripped ESC for ${cmd}`);
      assert.equal(rLog.text, fakeColoredLog);
    }
    const shortLogEsc = "\x1b[31ma\x1b[0m\n";
    const rShortLog = distillShellOutput(shortLogEsc, {
      command: "git log -1 --color=always --format=%B",
    });
    assert.equal(rShortLog.changed, false);
    assert.equal(rShortLog.text, shortLogEsc);
  });

  it("preserves escaped percent colors and diff-like lines in Git output", () => {
    // - Round-39 (#1, #2): Escaped `%%C` in `git log --format="%%C %B"` is a literal `%C` (not a color placeholder),
    // and a `--- ...` line BEFORE a colored-looking `diff --git` line inside a plain blob never triggers `ansi_diff`.
    const escapedPctLog = "%C \x1b[31ma\x1b[0m\n\n";
    const rEscPct = distillShellOutput(escapedPctLog, {
      command: 'git log -1 --color=always --format="%%C %B"',
    });
    assert.equal(rEscPct.changed, false);
    assert.equal(rEscPct.text, escapedPctLog);

    const blobWithPriorDash =
      "--- Meeting notes\n\x1b[1mdiff --git a/f b/f\x1b[m\n" +
      Array.from({ length: 80 }, (_, i) => `\x1b[31mliteral_${i}\x1b[m\n`).join("");
    const rPriorDash = distillShellOutput(blobWithPriorDash, {
      command: "git show --color=always 0123456789abcdef0123456789abcdef01234567",
    });
    assert.equal(rPriorDash.changed, false);
    assert.equal(rPriorDash.text, blobWithPriorDash);
  });

  it("preserves literal escapes in Git logs and rejects malformed diff markers", () => {
    // - Round-40 (#1, #2, #3): `git log --color=always` (raw/%Cred/--oneline) never silently strips ESC with `lossy:false`,
    // `%C%%red` never manufactures `%Cred`, and invalid `index a..banana is a sentence` never qualifies a blob as `ansi_diff`.
    const msgEsc = "commit abc\n\n    \x1b[31mliteral \x1b[0m\n";
    for (const cmd of [
      "git log -1 --color=always --format=raw",
      "git log -1 --color=always --format=%Cred%B%Creset",
      "git log -1 --color=always --format=%B --oneline",
    ]) {
      const rLogLossy = distillShellOutput(msgEsc, { command: cmd });
      assert.equal(rLogLossy.changed, false, `unexpectedly stripped ESC silently for ${cmd}`);
      assert.equal(rLogLossy.text, msgEsc);
    }
    const splitPctLog = "%C%red \x1b[31ma\x1b[0m\n\n";
    const rSplitPct = distillShellOutput(splitPctLog, {
      command: 'git log -1 --color=always --format="%C%%red %B"',
    });
    assert.equal(rSplitPct.changed, false);
    assert.equal(rSplitPct.text, splitPctLog);

    const blobWithBadIndex =
      "\x1b[1mdiff --git a/f b/f\x1b[m\nindex a..banana is a sentence\n" +
      Array.from({ length: 80 }, (_, i) => `\x1b[31mliteral_${i}\x1b[m\n`).join("");
    const rBadIdx = distillShellOutput(blobWithBadIndex, {
      command: "git show --color=always 0123456789abcdef0123456789abcdef01234567",
    });
    assert.equal(rBadIdx.changed, false);
    assert.equal(rBadIdx.text, blobWithBadIndex);

    // - Round-41 (#2): Mismatched `@` counts (`@@ -1 +1 @@@ impossible`) never qualify a plain blob as `ansi_diff`.
    const blobBadHunk =
      "\x1b[1mdiff --git a/f b/f\x1b[m\n@@ -1 +1 @@@ impossible\n" +
      Array.from({ length: 150 }, (_, i) => `\x1b[31mliteral_${i}\x1b[m\n`).join("");
    const rBadHunk = distillShellOutput(blobBadHunk, {
      command: "git show --color=always 0123456789abcdef0123456789abcdef01234567",
    });
    assert.equal(rBadHunk.changed, false);
    assert.equal(rBadHunk.text, blobBadHunk);
  });
});
