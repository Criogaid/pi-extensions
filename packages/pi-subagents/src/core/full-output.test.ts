import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { basename } from "node:path";
import { test } from "node:test";
import { saveFullOutput } from "./full-output.ts";

test("saveFullOutput saves complete text once per session and content", (t) => {
  const session = `unsafe/session ${randomUUID()}`;
  const output = "First line\nFull output 😀\n";
  const first = saveFullOutput(session, output);
  assert.ok(first);
  t.after(() => rmSync(first, { force: true }));
  assert.match(basename(first), /^unsafe_session_[\w-]+-[a-f0-9]{16}\.md$/);
  assert.equal(readFileSync(first, "utf8"), output);

  const timestamp = new Date("2020-01-01T00:00:00Z");
  utimesSync(first, timestamp, timestamp);
  const mtime = statSync(first).mtimeMs;
  assert.equal(saveFullOutput(session, output), first);
  assert.equal(statSync(first).mtimeMs, mtime);
  assert.equal(readFileSync(first, "utf8"), output);

  const different = saveFullOutput(session, "Different text");
  assert.ok(different);
  t.after(() => rmSync(different, { force: true }));
  assert.notEqual(different, first);
  assert.equal(readFileSync(different, "utf8"), "Different text");
});
