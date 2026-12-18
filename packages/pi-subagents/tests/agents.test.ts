import {
  type Dirent,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverAgents, findNearestConfig, userAgentsDir } from "../src/agents.js";
import { THINKING_LEVELS } from "../src/names.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readdirSync: vi.fn(fs.readdirSync), readFileSync: vi.fn(fs.readFileSync) };
});
// Discovery must exercise the real environment-based directory resolver, bypassing the shared SDK mock.
vi.unmock("@earendil-works/pi-coding-agent");

function markdown(name: string, description: string, fields = "", role = "Agent role"): string {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n${fields}\n---\n\n${role}\n`;
}

function writeFixture(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

describe("agent files", () => {
  let root: string;
  let userDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-subagent-agents-test-"));
    const agentDir = join(root, "user-config");
    userDir = join(agentDir, "agents");
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  });

  afterEach(() => {
    vi.mocked(readdirSync).mockReset();
    vi.mocked(readFileSync).mockReset();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  function discoverUserAgent(content: string, problems: string[] = []) {
    writeFixture(join(userDir, "fixture.md"), content);
    return discoverAgents(root, false, problems).find(({ scope }) => scope === "user");
  }

  it.each([
    ["numeric name", "name: 42\ndescription: Valid"],
    ["boolean name", "name: false\ndescription: Valid"],
    ["boolean description", "name: scout\ndescription: false"],
    ["null name", "name: null\ndescription: Valid"],
    ["null description", "name: scout\ndescription: null"],
    ["array name", "name: [scout]\ndescription: Valid"],
    ["array description", "name: scout\ndescription: [Valid]"],
    ["object name", "name: {text: scout}\ndescription: Valid"],
    ["object description", "name: scout\ndescription: {text: Valid}"],
  ])("rejects %s", (_label, fields) => {
    expect(discoverUserAgent(`---\n${fields}\n---\nRole`)).toBeUndefined();
  });

  it("skips markdown without a name without recording a diagnostic", () => {
    const problems: string[] = [];
    expect(
      discoverUserAgent("---\ndescription: Reference notes\n---\nNotes", problems),
    ).toBeUndefined();
    expect(problems).toEqual([]);
  });

  it("rejects content without frontmatter", () => {
    expect(discoverUserAgent("Only a role")).toBeUndefined();
  });

  it("trims the name and role while preserving quoted description and scope", () => {
    writeFixture(
      join(root, CONFIG_DIR_NAME, "agents", "fixture.md"),
      markdown(
        " scout ",
        " Finds code ",
        'model: "provider/model"\nthinking: high',
        " \n First line\n\nSecond line \n ",
      ),
    );
    expect(discoverAgents(root, true, []).find(({ scope }) => scope === "project")).toEqual({
      name: "scout",
      description: " Finds code ",
      tools: undefined,
      model: "provider/model",
      thinking: "high",
      role: "First line\n\nSecond line",
      scope: "project",
    });
  });

  it.each(["", " \t\n "])("rejects blank name %j", (name) => {
    const problems: string[] = [];
    expect(discoverUserAgent(markdown(name, "Finds code"), problems)).toBeUndefined();
    expect(problems).toEqual([expect.stringContaining("name must not be blank")]);
  });

  it.each([".", "..", " . ", " .. ", "folder/scout", "folder\\scout", " ./ ", " ../ "])(
    "accepts and trims path-like display name %j",
    (name) => {
      expect(discoverUserAgent(markdown(name, "Finds code"))).toMatchObject({ name: name.trim() });
    },
  );

  it("accepts an empty description and an empty role", () => {
    expect(discoverUserAgent(markdown("scout", "", "", " \n "))).toMatchObject({
      name: "scout",
      description: "",
      role: "",
    });
  });

  it.each([
    { label: "CSV", value: '" read, , grep , "', expected: ["read", "grep"] },
    { label: "YAML flow array", value: '[" read ", "", "grep", " "]', expected: ["read", "grep"] },
    {
      label: "YAML block array",
      value: '\n  - " read "\n  - ""\n  - grep',
      expected: ["read", "grep"],
    },
    { label: "empty array", value: "[]", expected: [] },
    { label: "empty CSV", value: '", ,"', expected: [] },
    { label: "null", value: "null", expected: undefined },
  ])("parses tools from $label", ({ value, expected }) => {
    const agent = discoverUserAgent(markdown("scout", "Finds code", `tools: ${value}`));
    expect(agent).toMatchObject({ tools: expected });
  });

  it("ignores obsolete memory, origin, and excludeTools frontmatter", () => {
    const fields = "tools: read, grep";
    const baseline = discoverUserAgent(markdown("scout", "Finds code", fields));
    const parsed = discoverUserAgent(
      markdown(
        "scout",
        "Finds code",
        `${fields}\nmemory: false\norigin: agent\nexcludeTools: [read, bash]`,
      ),
    );
    expect(baseline).toMatchObject({ tools: ["read", "grep"] });
    expect(parsed).toEqual(baseline);
    expect(parsed).not.toHaveProperty("memory");
    expect(parsed).not.toHaveProperty("origin");
    expect(parsed).not.toHaveProperty("excludeTools");
  });

  it.each(THINKING_LEVELS)("accepts thinking level %s", (thinking) => {
    expect(
      discoverUserAgent(markdown("scout", "Finds code", `thinking: ${thinking}`)),
    ).toMatchObject({
      thinking,
    });
  });

  it.each(["", "thinking: null"])("accepts absent or null thinking: %j", (fields) => {
    expect(discoverUserAgent(markdown("scout", "Finds code", fields))).toMatchObject({
      thinking: undefined,
    });
  });

  it.each(["42", "false", "[high]", "{level: high}", "hihg", '""'])(
    "rejects invalid thinking %s",
    (value) => {
      const problems: string[] = [];
      expect(
        discoverUserAgent(markdown("scout", "Finds code", `thinking: ${value}`), problems),
      ).toBeUndefined();
      expect(problems).toEqual([expect.stringContaining("thinking")]);
    },
  );
  describe("user agent discovery", () => {
    const userAgents = (problems: string[] = []) =>
      discoverAgents(root, false, problems).filter(({ scope }) => scope === "user");

    it("finds no user agents in a missing or empty directory", () => {
      expect(userAgents()).toEqual([]);
      mkdirSync(userDir, { recursive: true });
      expect(userAgents()).toEqual([]);
    });

    it("loads only direct markdown files and skips invalid agents, history, and proposals", () => {
      const file = join(userDir, "custom-basename.md");
      writeFixture(file, markdown("scout", "Finds code"));
      writeFixture(join(userDir, "invalid.md"), "---\nname: invalid\n---\nMissing description");
      for (const relative of [
        "ignored.txt",
        "nested/agent.md",
        ".history/old.md",
        ".proposals/proposed.md",
        "folder.md/child.md",
      ]) {
        writeFixture(join(userDir, relative), markdown("ignored", relative));
      }
      expect(userAgents()).toEqual([
        expect.objectContaining({ name: "scout", description: "Finds code" }),
      ]);
    });

    it.each([
      {
        label: "missing description",
        content: "---\nname: invalid\n---\nRole",
        error: "description must be a string.",
      },
      {
        label: "non-string description",
        content: "---\nname: invalid\ndescription: 42\n---\nRole",
        error: "description must be a string.",
      },
      {
        label: "invalid thinking",
        content: markdown("invalid", "Invalid agent", "thinking: hihg"),
        error: `thinking "hihg" is not one of ${THINKING_LEVELS.join(", ")}.`,
      },
      {
        label: "blank name",
        content: markdown(" \t ", "Invalid agent"),
        error: "name must not be blank.",
      },
    ])(
      "collects the diagnostic for $label while discovering neighboring agents",
      ({ content, error }) => {
        const before = join(userDir, "a-valid.md");
        const invalid = join(userDir, "b-invalid.md");
        const after = join(userDir, "z-valid.md");
        writeFixture(before, markdown("before", "Before invalid file"));
        writeFixture(invalid, content);
        writeFixture(after, markdown("after", "After invalid file"));
        const message = `Agent file ${invalid}: ${error}`;
        const problems = ["Earlier problem"];
        expect(userAgents(problems).map(({ name }) => name)).toEqual(["after", "before"]);
        expect(problems).toEqual(["Earlier problem", message]);
      },
    );

    it.for(["file", "directory", "missing target"] as const)(
      "handles a markdown symlink to a %s alongside a regular agent",
      (kind, { skip }) => {
        const file = join(userDir, "z-regular.md");
        writeFixture(file, markdown("regular", "Regular agent"));
        const target = join(root, "target.md");
        const link = join(userDir, "a-linked.md");
        if (kind === "file") writeFixture(target, markdown("linked", "Linked agent"));
        if (kind === "directory") mkdirSync(target);
        try {
          symlinkSync(target, link, kind === "directory" ? "dir" : "file");
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "EPERM") return skip();
          throw error;
        }

        const expected = [
          expect.objectContaining({ name: "regular", description: "Regular agent" }),
        ];
        if (kind === "file") {
          expected.unshift(
            expect.objectContaining({ name: "linked", description: "Linked agent" }),
          );
        }
        expect(userAgents()).toEqual(expected);
      },
    );
  });

  describe("findNearestConfig", () => {
    it.each(["file", "directory"] as const)("finds a %s in cwd before ancestors", (kind) => {
      const name = basename(root);
      const cwd = join(root, "project");
      const outer = join(root, CONFIG_DIR_NAME, name);
      const local = join(cwd, CONFIG_DIR_NAME, name);
      if (kind === "file") {
        writeFixture(outer, "outer");
        writeFixture(local, "local");
      } else {
        mkdirSync(outer, { recursive: true });
        mkdirSync(local, { recursive: true });
      }
      expect(findNearestConfig(cwd, name, kind)).toBe(local);
    });

    it.each(["file", "directory"] as const)(
      "finds the closest ancestor %s across missing levels",
      (kind) => {
        const name = basename(root);
        const project = join(root, "project");
        const cwd = join(project, "missing", "nested");
        const outer = join(root, CONFIG_DIR_NAME, name);
        const nearest = join(project, CONFIG_DIR_NAME, name);
        mkdirSync(cwd, { recursive: true });
        if (kind === "file") {
          writeFixture(outer, "outer");
          writeFixture(nearest, "nearest");
        } else {
          mkdirSync(outer, { recursive: true });
          mkdirSync(nearest, { recursive: true });
        }
        expect(findNearestConfig(cwd, name, kind)).toBe(nearest);
      },
    );

    it.each(["file", "directory"] as const)(
      "skips a wrong-type candidate in cwd for a %s ancestor",
      (kind) => {
        const name = basename(root);
        const cwd = join(root, "project");
        const outer = join(root, CONFIG_DIR_NAME, name);
        const local = join(cwd, CONFIG_DIR_NAME, name);
        if (kind === "file") {
          writeFixture(outer, "outer");
          mkdirSync(local, { recursive: true });
        } else {
          mkdirSync(outer, { recursive: true });
          writeFixture(local, "local");
        }
        expect(findNearestConfig(cwd, name, kind)).toBe(outer);
      },
    );

    it.each(["file", "directory"] as const)("returns undefined when no %s matches", (kind) => {
      const cwd = join(root, "project");
      mkdirSync(cwd, { recursive: true });
      expect(findNearestConfig(cwd, basename(root), kind)).toBeUndefined();
    });
  });

  describe("agent directories", () => {
    it("resolves the bundled directory independently of the working directory", () => {
      const originalCwd = process.cwd();
      const expected = discoverAgents(root, false, []);
      try {
        process.chdir(root);
        expect(discoverAgents(root, false, [])).toEqual(expected);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it("uses PI_CODING_AGENT_DIR for the real user directory", () => {
      expect(userAgentsDir()).toBe(userDir);
    });

    it("finds the nearest directory from cwd or its ancestors", () => {
      const outer = join(root, CONFIG_DIR_NAME, "agents");
      const project = join(root, "project");
      const nearest = join(project, CONFIG_DIR_NAME, "agents");
      const cwd = join(project, "src", "nested");
      writeFixture(join(outer, "outer.md"), markdown("outer", "Outer project"));
      writeFixture(join(nearest, "nearest.md"), markdown("nearest", "Nearest project"));
      mkdirSync(cwd, { recursive: true });
      for (const from of [project, cwd]) {
        const found = discoverAgents(from, true, []).filter(({ scope }) => scope === "project");
        expect(found.map(({ name }) => name)).toEqual(["nearest"]);
      }
    });

    it("skips a file named agents when searching ancestors", () => {
      const cwd = join(root, "project", "src");
      mkdirSync(cwd, { recursive: true });
      writeFixture(join(root, "project", CONFIG_DIR_NAME, "agents"), "Not a directory");
      writeFixture(
        join(root, CONFIG_DIR_NAME, "agents", "outer.md"),
        markdown("outer", "Outer project"),
      );
      const found = discoverAgents(cwd, true, []).filter(({ scope }) => scope === "project");
      expect(found.map(({ name }) => name)).toEqual(["outer"]);
    });
  });

  describe("discoverAgents", () => {
    it.each(["model:", "model: null"])(
      "discovers an agent with no model override for %j",
      (fields) => {
        writeFixture(
          join(userDir, "default-model.md"),
          markdown("default-model", "Uses the parent model", fields),
        );
        const problems: string[] = [];
        const found = discoverAgents(root, false, problems);

        expect(found.find(({ name }) => name === "default-model")).toMatchObject({
          model: undefined,
        });
        expect(problems).toEqual([]);
      },
    );

    it.each([
      { field: "model", value: "42", allowed: "string or empty." },
      { field: "model", value: "false", allowed: "string or empty." },
      { field: "model", value: "[provider, id]", allowed: "string or empty." },
      { field: "model", value: "{id: model}", allowed: "string or empty." },
      { field: "tools", value: "{read: true}", allowed: "list of strings" },
      { field: "tools", value: "[read, false]", allowed: "list of strings" },
      { field: "tools", value: "42", allowed: "comma-separated string" },
    ])("skips files with invalid $field: $value", ({ field, value, allowed }) => {
      const file = join(userDir, "invalid.md");
      writeFixture(file, markdown("invalid", "Invalid agent", `${field}: ${value}`));
      const problems: string[] = [];
      const found = discoverAgents(root, false, problems);

      expect(found.map(({ name }) => name)).not.toContain("invalid");
      expect(problems).toEqual([expect.stringContaining(`Agent file ${file}: ${field} must be`)]);
      expect(problems[0]).toContain(allowed);
    });

    it("names the file in the malformed YAML diagnostic", () => {
      const file = join(userDir, "invalid-yaml.md");
      writeFixture(file, markdown("invalid", "Invalid agent", "tools: [read"));
      writeFixture(join(userDir, "valid.md"), markdown("valid", "Valid agent"));
      const problems: string[] = [];
      const found = discoverAgents(root, false, problems);

      expect(found.filter(({ scope }) => scope === "user").map(({ name }) => name)).toEqual([
        "valid",
      ]);
      expect(problems).toEqual([expect.stringContaining(file)]);
      expect(problems[0]).toContain("line 3");
    });

    it("loads the five packaged agents with their tools and no model", () => {
      const agents = discoverAgents(root, false, []);
      expect(
        agents.map(({ name, scope, tools, model }) => ({ name, scope, tools, model })),
      ).toEqual([
        {
          name: "researcher",
          scope: "bundled",
          tools: ["read", "grep", "find", "ls", "bash", "*search*", "*fetch*"],
          model: undefined,
        },
        {
          name: "reviewer",
          scope: "bundled",
          tools: ["read", "grep", "find", "ls", "bash"],
          model: undefined,
        },
        {
          name: "scout",
          scope: "bundled",
          tools: ["read", "grep", "find", "ls"],
          model: undefined,
        },
        { name: "test-writer", scope: "bundled", tools: undefined, model: undefined },
        { name: "worker", scope: "bundled", tools: undefined, model: undefined },
      ]);
    });

    it.each(["bundled", "user", "project"] as const)(
      "skips invalid %s files and collects their diagnostics",
      async (scope) => {
        const project = join(root, "project");
        const projectDir = join(project, CONFIG_DIR_NAME, "agents");
        const file =
          scope === "bundled"
            ? fileURLToPath(new URL("../agents/scout.md", import.meta.url))
            : join(scope === "project" ? projectDir : userDir, "scout.md");
        const fixture = join(root, "invalid-scout.md");
        writeFixture(fixture, markdown("scout", "Invalid scout", "thinking: hihg"));
        if (scope === "bundled") {
          const original = await vi.importActual<typeof import("node:fs")>("node:fs");
          const readAgent: (path: string, encoding: "utf8") => string = readFileSync;
          vi.mocked(readAgent).mockImplementation((path, encoding) =>
            original.readFileSync(path === file ? fixture : path, encoding),
          );
        } else {
          writeFixture(file, readFileSync(fixture, "utf8"));
        }
        writeFixture(join(userDir, "valid.md"), markdown("user-valid", "Valid user agent"));
        writeFixture(
          join(projectDir, "valid.md"),
          markdown("project-valid", "Valid project agent"),
        );
        const message = `Agent file ${file}: thinking "hihg" is not one of ${THINKING_LEVELS.join(", ")}.`;

        const problems: string[] = [];
        const found = discoverAgents(project, true, problems);
        expect(problems).toEqual([message]);
        expect(found).toHaveLength(scope === "bundled" ? 6 : 7);
        expect(found).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: "reviewer", scope: "bundled" }),
            expect.objectContaining({ name: "user-valid", scope: "user" }),
            expect.objectContaining({ name: "project-valid", scope: "project" }),
          ]),
        );
        expect(found.find(({ name }) => name === "scout")).toEqual(
          scope === "bundled" ? undefined : expect.objectContaining({ scope: "bundled" }),
        );
      },
    );

    it("ignores invalid project files when the project is untrusted", () => {
      const project = join(root, "project");
      writeFixture(
        join(project, CONFIG_DIR_NAME, "agents", "blank.md"),
        markdown(" ", "Invalid agent"),
      );
      const problems: string[] = [];
      expect(discoverAgents(project, false, problems)).toEqual(discoverAgents(root, false, []));
      expect(problems).toEqual([]);
    });

    it.each([false, true])(
      "applies bundled, user and trusted project precedence: trusted=%s",
      (trusted) => {
        const project = join(root, "project");
        const projectDir = join(project, CONFIG_DIR_NAME, "agents");
        writeFixture(join(userDir, "scout.md"), markdown("scout", "User scout"));
        writeFixture(join(projectDir, "scout.md"), markdown("scout", "Project scout"));
        writeFixture(join(projectDir, "reviewer.md"), markdown("reviewer", "Project reviewer"));
        const found = discoverAgents(project, trusted, []);
        expect(found.find(({ name }) => name === "scout")).toMatchObject({
          scope: trusted ? "project" : "user",
          description: trusted ? "Project scout" : "User scout",
        });
        expect(found.find(({ name }) => name === "reviewer")?.scope).toBe(
          trusted ? "project" : "bundled",
        );
      },
    );

    it.each([false, true])(
      "merges sorted user agents with only the nearest trusted project: trusted=%s",
      (trusted) => {
        const project = join(root, "project");
        const cwd = join(project, "src");
        const nearest = join(project, CONFIG_DIR_NAME, "agents");
        mkdirSync(cwd, { recursive: true });
        writeFixture(join(userDir, "a.md"), markdown("zulu", "User only"));
        const userShared = join(userDir, "b.md");
        writeFixture(userShared, markdown("shared", "User shared"));
        const projectShared = join(nearest, "different-basename.md");
        writeFixture(projectShared, markdown("shared", "Project shared"));
        const projectOnly = join(nearest, "z.md");
        writeFixture(projectOnly, markdown("alpha", "Project only"));
        writeFixture(
          join(root, CONFIG_DIR_NAME, "agents", "outer.md"),
          markdown("outer", "Outer project"),
        );

        const found = discoverAgents(cwd, trusted, []);
        expect(found.map(({ name }) => name)).toEqual(
          trusted
            ? [
                "alpha",
                "researcher",
                "reviewer",
                "scout",
                "shared",
                "test-writer",
                "worker",
                "zulu",
              ]
            : ["researcher", "reviewer", "scout", "shared", "test-writer", "worker", "zulu"],
        );
        expect(found.filter(({ scope }) => scope === "bundled")).toHaveLength(5);
        expect(found.find(({ name }) => name === "shared")).toMatchObject({
          description: trusted ? "Project shared" : "User shared",
          scope: trusted ? "project" : "user",
        });
        expect(found.find(({ name }) => name === "zulu")).toMatchObject({
          scope: "user",
          description: "User only",
        });
        if (trusted)
          expect(found[0]).toMatchObject({ scope: "project", description: "Project only" });
      },
    );
  });

  it("sorts filenames and discovers the last duplicate name", async () => {
    const first = join(userDir, "a.md");
    const middle = join(userDir, "m.md");
    const last = join(userDir, "z.md");
    writeFixture(first, markdown("scout", "First"));
    writeFixture(middle, markdown("alpha", "Middle"));
    writeFixture(last, markdown("scout", "Last"));
    const readDirectory: (dir: string, options: { withFileTypes: true }) => Dirent[] = readdirSync;
    const entries = readDirectory(userDir, { withFileTypes: true }).sort((a, b) =>
      b.name.localeCompare(a.name),
    );
    expect(entries.map(({ name }) => name)).toEqual(["z.md", "m.md", "a.md"]);
    const original = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(readDirectory).mockImplementation((dir, options) =>
      dir === userDir ? entries : original.readdirSync(dir, options),
    );

    expect(discoverAgents(root, false, []).find(({ name }) => name === "scout")).toMatchObject({
      description: "Last",
    });
  });
});
