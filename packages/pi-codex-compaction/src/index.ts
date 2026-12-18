// Own Pi lifecycle integration, active-session ownership, checkpoint replay hooks, and compaction orchestration.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCompactionHooks } from "./pi/hooks/compaction.ts";
import { registerRequestHooks } from "./pi/hooks/requests.ts";
import { registerSessionHooks } from "./pi/hooks/session.ts";
import { createCompactionRuntime } from "./pi/runtime.ts";

export default function codexCompaction(pi: ExtensionAPI): void {
  const runtime = createCompactionRuntime(pi);
  registerCompactionHooks(pi, runtime);
  registerSessionHooks(pi, runtime);
  registerRequestHooks(pi, runtime);
}
