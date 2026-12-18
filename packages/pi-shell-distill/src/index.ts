import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerShellDistill } from "./pi/register.ts";

export { cleanTerminalText } from "./core/ansi.ts";
export {
  distillCodemodeOutput,
  type CodemodeDistillOptions,
  type CodemodeDistillResult,
} from "./core/codemode-unwrap.ts";
export {
  DEFAULT_MAX_DIFF_CHARS,
  distillShellOutput,
  type ShellDistillOptions,
  type ShellDistillResult,
} from "./core/shell-distill.ts";
export {
  registerShellDistill,
  type DistillSessionStats,
  type ShellDistillConfig,
} from "./pi/register.ts";

export default function (pi: ExtensionAPI): void {
  registerShellDistill(pi);
}
