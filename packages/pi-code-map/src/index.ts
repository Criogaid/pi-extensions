import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHashLenReader } from "./pi/hash-len.ts";
import { registerLocateTool } from "./pi/tools/locate.ts";
import { registerOutlineTool } from "./pi/tools/outline.ts";
import { registerReadSliceTool } from "./pi/tools/read-slice.ts";

export default function (pi: ExtensionAPI): void {
  const hashLenOf = createHashLenReader(pi);
  registerLocateTool(pi, hashLenOf);
  registerOutlineTool(pi);
  registerReadSliceTool(pi, hashLenOf);
}
