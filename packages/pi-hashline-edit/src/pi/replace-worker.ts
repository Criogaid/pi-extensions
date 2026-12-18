import { parentPort } from "node:worker_threads";
import { applyReplacements } from "../core/replace.ts";
import type { ReplacementRequest } from "./replace-regex.ts";
import { workerFailure } from "./report-cause.ts";

// The sole sender supplies rules already validated at the tool entry point.
// biome-ignore lint/style/noNonNullAssertion: this module only runs as a worker thread.
parentPort!.on("message", ({ source, rules }: ReplacementRequest) => {
  try {
    // biome-ignore lint/style/noNonNullAssertion: this module only runs as a worker thread.
    parentPort!.postMessage({ result: applyReplacements(source, rules) });
  } catch (error) {
    // biome-ignore lint/style/noNonNullAssertion: this module only runs as a worker thread.
    parentPort!.postMessage(workerFailure(error));
  }
});
