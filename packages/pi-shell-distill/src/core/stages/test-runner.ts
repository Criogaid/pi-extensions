import { TEST_FAIL_SIGNAL_RE } from "../line-signals.ts";

const GO_TEST_EVENT_RE = /^=== (?:RUN|PAUSE|CONT)\s+(\S+)/;
const GO_TEST_RESULT_RE = /^ *--- (PASS|FAIL|SKIP):\s+(\S+)/;
const GO_TIMEOUT_RE = /^panic: test timed out(?: after |$)/;
const GO_PACKAGE_SUMMARY_RE = /^(?:ok *|FAIL)\t\S+\s+(?:\d|\(cached\))/;
/** Passing tests kept when a run stops without a summary. */
const INTERRUPTED_RUN_TAIL_TESTS = 5;
// Check for an internal `::` without trying every split of a long test ID.
const PYTEST_PASS_LINE_RE = /^(?=\S+::\S)\S+\s+PASSED(?:\s+\[\s*\d+%\])?\s*$/;
const SPECIFIC_TEST_SUMMARY_RE =
  /^\s*Test Files\s+\d+|^={3,}\s+(?:FAILURES|short test summary)|^test result:\s+(?:ok|FAILED)\.|^\s*(?:Tests|Snapshots):\s+\d+/;
const SPECIFIC_TEST_EVENT_RE =
  /^(?:=== RUN\s+|--- (?:PASS|FAIL):\s+|\s*ok \d+\s+-|\s*not ok \d+\s+-|\s*[^\s:]+::\S+\s+(?:PASSED|FAILED))/;
const GENERIC_TEST_EVENT_RE = /^\s*(?:✓|✔|✗|×)\s+/;

export function hasStrongTestRunnerOutput(lines: readonly string[]): boolean {
  let hasSpecificSummary = false;
  let nodeInfoSummaryCount = 0;
  let hasTestEvent = false;

  for (const l of lines) {
    if (/^ℹ (?:tests|pass|fail) \d+/.test(l)) {
      nodeInfoSummaryCount++;
      if (nodeInfoSummaryCount >= 2) hasSpecificSummary = true;
    } else if (GO_PACKAGE_SUMMARY_RE.test(l) || SPECIFIC_TEST_SUMMARY_RE.test(l)) {
      hasSpecificSummary = true;
    }
    if (SPECIFIC_TEST_EVENT_RE.test(l) || GENERIC_TEST_EVENT_RE.test(l)) hasTestEvent = true;
  }

  // Unambiguous runner protocol (e.g. `go test`, `node --test`, `vitest`, `cargo test`, `pytest`).
  return hasSpecificSummary && hasTestEvent;
}

const TAP_SKIP_OR_TODO_RE = /\s#\s*(?:SKIP|TODO)\b/i;

function isCollapsiblePassTestLine(line: string, foldGoSubtests: boolean): boolean {
  if ((foldGoSubtests || !line.startsWith(" ")) && GO_TEST_RESULT_RE.exec(line)?.[1] === "PASS")
    return true;
  if (PYTEST_PASS_LINE_RE.test(line)) return true;
  if (/^\s*(?:✓|✔|PASS\s+\S)/.test(line)) return !TAP_SKIP_OR_TODO_RE.test(line);
  if (/^\s*ok \d+\s+-/.test(line)) return !TAP_SKIP_OR_TODO_RE.test(line);
  return false;
}

/**
 * Indexes of the lines that show where an interrupted run stopped: the last event of every Go test without a result,
 * and the last passing tests before a Go timeout or at the end of the output.
 */
function findInterruptionEvidence(lines: readonly string[]): ReadonlySet<number> {
  const unfinished = new Map<string, number>();
  const evidence = new Set<number>();
  const recentPasses: number[] = [];
  let timedOut = false;
  for (const [i, line] of lines.entries()) {
    const event = GO_TEST_EVENT_RE.exec(line);
    if (event) unfinished.set(event[1], i);
    const result = GO_TEST_RESULT_RE.exec(line);
    if (result) unfinished.delete(result[2]);
    if (result?.[1] === "PASS" && !line.startsWith(" ")) {
      recentPasses.push(i);
      if (recentPasses.length > INTERRUPTED_RUN_TAIL_TESTS) recentPasses.shift();
    } else if (GO_TIMEOUT_RE.test(line)) {
      for (const pass of recentPasses) evidence.add(pass);
      timedOut = true;
      recentPasses.length = 0;
    } else if (GO_PACKAGE_SUMMARY_RE.test(line)) {
      recentPasses.length = 0;
    }
  }
  for (const i of unfinished.values()) evidence.add(i);
  if (!timedOut) {
    let remaining = INTERRUPTED_RUN_TAIL_TESTS;
    for (let i = lines.length - 1; i >= 0 && remaining > 0; i--) {
      if (lines[i].trim() === "") continue;
      if (!isCollapsiblePassTestLine(lines[i], false)) break;
      evidence.add(i);
      remaining--;
    }
  }
  return evidence;
}

export function distillTestLines(
  lines: readonly string[],
  isError: boolean,
): { lines: string[]; collapsed: number } {
  const foldGoSubtests =
    !isError && lines.includes("PASS") && !lines.some((line) => TEST_FAIL_SIGNAL_RE.test(line));
  let passLines = 0;
  for (const l of lines) {
    if (GO_TEST_EVENT_RE.test(l) || isCollapsiblePassTestLine(l, foldGoSubtests)) {
      passLines++;
    }
  }
  if (passLines < 6) {
    return { lines: [...lines], collapsed: 0 };
  }

  const out: string[] = [];
  let omitted = 0;
  let passedTests = 0;

  const evidence = findInterruptionEvidence(lines);
  for (const [i, line] of lines.entries()) {
    if (evidence.has(i) || TEST_FAIL_SIGNAL_RE.test(line)) {
      out.push(line);
      continue;
    }
    if (isCollapsiblePassTestLine(line, foldGoSubtests) && !/^\s*PASS\s+\S/.test(line)) {
      passedTests++;
      omitted++;
      continue;
    }
    if (GO_TEST_EVENT_RE.test(line)) {
      omitted++;
      continue;
    }
    if (!isError && /^\s*PASS\s+\S/.test(line)) {
      passedTests++;
      omitted++;
      continue;
    }
    out.push(line);
  }

  if (omitted >= 5) {
    const label =
      passedTests > 0
        ? `[... ${passedTests} passing test lines (${omitted} verbose lines) collapsed]`
        : `[... ${omitted} verbose test lines collapsed]`;
    out.unshift(label);
    return { lines: out, collapsed: omitted };
  }
  return { lines: [...lines], collapsed: 0 };
}
