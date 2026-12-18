import assert from "node:assert/strict";
import test from "node:test";
import { errorPayload, SHARED_ERROR_CODES } from "./errors.ts";

test("shared error codes have stable names", () => {
  assert.deepEqual(SHARED_ERROR_CODES, {
    INVALID_ARGUMENTS: "INVALID_ARGUMENTS",
    INVALID_CONFIG: "INVALID_CONFIG",
    ABORTED: "ABORTED",
    STORAGE_ERROR: "STORAGE_ERROR",
  });
});

test("errorPayload includes additional facts, including field and index", () => {
  assert.deepEqual(
    errorPayload(SHARED_ERROR_CODES.INVALID_ARGUMENTS, "Invalid step.", {
      field: "steps[0].path",
      index: 0,
      path: "missing.txt",
    }),
    {
      error: "INVALID_ARGUMENTS",
      message: "Invalid step.",
      field: "steps[0].path",
      index: 0,
      path: "missing.txt",
    },
  );
});

test("errorPayload prevents facts from replacing the error code or message", () => {
  assert.deepEqual(
    errorPayload(SHARED_ERROR_CODES.STORAGE_ERROR, "Write failed.", {
      error: "OTHER_ERROR",
      message: "Other message.",
      index: 2,
    }),
    { error: "STORAGE_ERROR", message: "Write failed.", index: 2 },
  );
});

test("errorPayload works without facts", () => {
  assert.deepEqual(errorPayload(SHARED_ERROR_CODES.ABORTED, "Cancelled."), {
    error: "ABORTED",
    message: "Cancelled.",
  });
});
