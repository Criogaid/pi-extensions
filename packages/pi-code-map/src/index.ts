import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCodeMap } from "./pi/index.ts";

export default function (pi: ExtensionAPI): void {
  registerCodeMap(pi);
}
