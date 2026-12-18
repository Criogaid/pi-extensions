/** grep's regex worker: runs core/search on the requests of grep-search's pool. */
import { parentPort } from "node:worker_threads";
import { searchText, type SearchInput } from "../core/search.ts";
import { workerFailure } from "./report-cause.ts";

// Query syntax and options have already passed the tool entry point.
// biome-ignore lint/style/noNonNullAssertion: this module only runs as a worker thread.
parentPort!.on("message", (input: SearchInput) => {
  try {
    // biome-ignore lint/style/noNonNullAssertion: this module only runs as a worker thread.
    parentPort!.postMessage({ result: searchText(input) });
  } catch (error) {
    // biome-ignore lint/style/noNonNullAssertion: this module only runs as a worker thread.
    parentPort!.postMessage(workerFailure(error));
  }
});
