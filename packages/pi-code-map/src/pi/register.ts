import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveHashLen } from "./hash-len.ts";
import { registerLocateTool } from "./tools/locate.ts";
import { registerOutlineTool } from "./tools/outline.ts";
import { registerReadSliceTool } from "./tools/read-slice.ts";

export { resolveEffectiveHashLen } from "./hash-len.ts";

export function registerCodeMap(pi: ExtensionAPI): void {
  // Match Hashline's session snapshot, including when a headless session skips session_start.
  const hashLenByCwd = new Map<string | undefined, number>();
  const getSessionHashLen = (ctx: ExtensionContext): number => {
    const key = ctx.isProjectTrusted?.() ? resolve(ctx.cwd) : undefined;
    const cached = hashLenByCwd.get(key);
    if (cached !== undefined) return cached;
    const hashLen = resolveEffectiveHashLen(key);
    hashLenByCwd.set(key, hashLen);
    return hashLen;
  };

  pi.on("session_start", (_event, ctx) => {
    hashLenByCwd.clear();
    getSessionHashLen(ctx);
  });

  registerLocateTool(pi, getSessionHashLen);
  registerOutlineTool(pi);
  registerReadSliceTool(pi, getSessionHashLen);
}
