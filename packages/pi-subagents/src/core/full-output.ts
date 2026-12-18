/** Untruncated run output saved for the model to read when a report cuts it. */

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIRECTORY = join(tmpdir(), "pi-subagents");

/**
 * Write `text` to a temporary file named after the session and the content, so the same output is
 * written once however often reports repeat it. Returns the path, or `undefined` when writing fails.
 */
export function saveFullOutput(session: string, text: string): string | undefined {
  const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
  const path = join(DIRECTORY, `${session.replace(/[^\w-]/g, "_").slice(0, 64)}-${digest}.md`);
  try {
    mkdirSync(DIRECTORY, { recursive: true });
    writeFileSync(path, text, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) return undefined;
  }
  return path;
}
