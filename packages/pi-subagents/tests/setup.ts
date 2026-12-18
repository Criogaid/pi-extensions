import { beforeEach, vi } from "vitest";
import { sdk, sessions } from "./sdk-mock.js";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()),
  ...sdk,
}));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: (path: unknown, ...options: unknown[]) => {
      if (typeof path === "string" && path.startsWith("/sessions/") && path.endsWith(".jsonl")) {
        return JSON.stringify({
          type: "session",
          id: path.slice("/sessions/".length, -".jsonl".length),
        });
      }
      return Reflect.apply(fs.readFileSync, undefined, [path, ...options]);
    },
  };
});

beforeEach(() => {
  vi.resetAllMocks();
  sessions.length = 0;
});
