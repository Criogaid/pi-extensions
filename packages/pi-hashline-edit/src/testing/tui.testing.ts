import assert from "node:assert/strict";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiMainScreen } from "@earendil-works/pi-tui";
import { theme } from "../../../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

export async function bindTui(session: AgentSession) {
  const tui = new TuiMainScreen(new ProcessTerminal());
  tui.requestRender = () => {};
  await session.bindExtensions({
    mode: "tui",
    uiContext: {
      ...session.extensionRunner.createContext().ui,
      setWidget(_, content) {
        if (typeof content === "function") assert.deepEqual(content(tui, theme).render(100), []);
      },
    },
    onError: ({ error }) => assert.fail(error),
  });
  return tui;
}
