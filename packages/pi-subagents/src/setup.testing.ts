import { beforeEach, mock } from "node:test";
import fs from "node:fs";
import * as real from "@earendil-works/pi-coding-agent";
import { sdk, sessions, loaders, trustGet } from "./sdk-mock.testing.ts";

export const sdkMock = mock.module("@earendil-works/pi-coding-agent", {
  namedExports: { ...real, ...sdk },
});
mock.module("node:fs", {
  defaultExport: { ...fs },
  namedExports: {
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
  },
});

beforeEach(() => {
  for (const fn of [
    trustGet,
    sdk.createAgentSession,
    sdk.createCodemodeExtension,
    sdk.createToolSearchExtension,
    sdk.getAgentDir,
    sdk.hasTrustRequiringProjectResources,
    ...Object.values(sdk.SessionManager),
    sdk.SettingsManager.create,
  ]) {
    fn.mock.restore();
    fn.mock.resetCalls();
  }
  sessions.length = 0;
  loaders.length = 0;
});

export async function waitFor<T>(check: () => T): Promise<T> {
  const deadline = performance.now() + 2000;
  for (;;) {
    try {
      return check();
    } catch (error) {
      if (performance.now() >= deadline) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
