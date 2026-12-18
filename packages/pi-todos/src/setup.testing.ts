import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, beforeEach, mock } from "node:test";

const testHome = mkdtempSync(join(tmpdir(), "pi-todos-test-home-"));
const originalEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
};
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
const agentDir = join(testHome, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.XDG_CONFIG_HOME;

beforeEach(
  async () => {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    delete process.env.XDG_CONFIG_HOME;
    // Import after setting the isolated home so config reads and test mocks use it.
    const store = await import("./pi/store.ts");
    store.__resetState();
    rmSync(join(testHome, ".config", "pi-todos", "config.json"), { force: true });
    rmSync(join(agentDir, "extensions", "pi-todos", "config.json"), { force: true });
  },
  { timeout: 30_000 },
);

afterEach(() => mock.reset());

after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(testHome, { recursive: true, force: true });
});
