import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import subagent from "../../src/index.js";

const ownedTools = ["subagent", "subagent_control"];

it.each([
  { history: "recorded removal of subagent", recordRemoval: true, expected: ["subagent_control"] },
  { history: "neither subagent tool mentioned", recordRemoval: false, expected: ownedTools },
])("resumes a session with $history", async ({ recordRemoval, expected }) => {
  const root = await mkdtemp(join(tmpdir(), "pi-subagent-resume-"));
  try {
    const cwd = join(root, "workspace");
    const agentDir = join(root, "agent");
    await Promise.all([mkdir(cwd), mkdir(agentDir)]);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

    const faux = fauxProvider({ models: [{ id: "faux-1" }] });
    faux.setResponses([
      fauxAssistantMessage("Before tool selection"),
      fauxAssistantMessage("After tool selection"),
    ]);
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      modelsStorePath: join(agentDir, "models-cache.json"),
      allowModelNetwork: false,
    });
    modelRuntime.registerNativeProvider(faux.provider);
    await modelRuntime.setRuntimeApiKey(faux.provider.id, "offline-test-key");
    const settingsManager = SettingsManager.inMemory({
      cacheWarming: "off",
      defaultTools: ["read"],
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    const errors: string[] = [];
    const runtime = await createAgentSessionRuntime(
      async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
        const services = await createAgentSessionServices({
          cwd,
          agentDir,
          settingsManager,
          modelRuntime,
          resourceLoaderOptions: {
            noSkills: true,
            noThemes: true,
            noPromptTemplates: true,
            noContextFiles: true,
            extensionFactories:
              recordRemoval || sessionStartEvent?.reason === "resume" ? [subagent] : [],
          },
        });
        const result = await createAgentSessionFromServices({
          services,
          sessionManager,
          sessionStartEvent,
          model: faux.getModel(),
        });
        await result.session.bindExtensions({ onError: (error) => errors.push(error.error) });
        return { ...result, services, diagnostics: services.diagnostics };
      },
      { cwd, agentDir, sessionManager: SessionManager.create(cwd, join(root, "sessions")) },
    );
    try {
      await runtime.session.prompt("Record the initial tool selection");
      if (recordRemoval) {
        runtime.session.setActiveToolsByName(["read", "subagent_control"]);
        await runtime.session.prompt("Record the updated tool selection");
      }
      const file = runtime.session.sessionFile;
      if (!file) throw new Error("Expected a persisted session file");
      const systemMessages = SessionManager.open(file)
        .getBranch()
        .flatMap((entry) =>
          entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
        );
      const added = systemMessages
        .flatMap((message) => message.toolsAdded ?? [])
        .map((tool) => tool.name);
      const removed = systemMessages
        .flatMap((message) => message.toolsRemoved ?? [])
        .map((tool) => tool.name);
      expect(added).toContain("read");
      expect(added.filter((name) => ownedTools.includes(name)).sort()).toEqual(
        recordRemoval ? ownedTools : [],
      );
      expect(removed.filter((name) => ownedTools.includes(name))).toEqual(
        recordRemoval ? ["subagent"] : [],
      );

      await runtime.switchSession(file);
      expect(errors).toEqual([]);
      expect(
        runtime.session
          .getActiveToolNames()
          .filter((name) => ownedTools.includes(name))
          .sort(),
      ).toEqual(expected);
    } finally {
      await runtime.dispose();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
