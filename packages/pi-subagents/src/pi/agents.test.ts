import assert from "node:assert/strict";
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
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { THINKING_LEVELS } from "./names.ts";

import original from "node:fs";
const readAgent = mock.fn<(path: string, encoding: "utf8") => string>(readFileSync);
const readDirectory =
  mock.fn<(dir: string, options: { withFileTypes: true }) => Dirent[]>(readdirSync);
mock.module("node:fs", {
  defaultExport: { ...original },
  namedExports: { ...original, readFileSync: readAgent, readdirSync: readDirectory },
});
// Discovery must exercise the real environment-based directory resolver, bypassing the shared SDK mock.
const { discoverAgents, findNearestConfig, userAgentsDir } = await import("./agents.ts");

function markdown(name: string, description: string, fields = "", role = "Agent role"): string {
  return `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n${fields}\n---\n\n${role}\n`;
}

function writeFixture(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

const previousDir = process.env.PI_CODING_AGENT_DIR;
describe("agent files", () => {
  let root: string;
  let userDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pi-subagent-agents-test-"));
    const agentDir = join(root, "user-config");
    userDir = join(agentDir, "agents");
    process.env.PI_CODING_AGENT_DIR = agentDir;
  });

  afterEach(() => {
    readDirectory.mock.restore();
    readAgent.mock.restore();
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(root, { recursive: true, force: true });
  });

  function discoverUserAgent(content: string, problems: string[] = []) {
    writeFixture(join(userDir, "fixture.md"), content);
    return discoverAgents(root, false, problems).find(({ scope }) => scope === "user");
  }

  for (const [_label, fields] of [
    ["numeric name", "name: 42\ndescription: Valid"],
    ["boolean name", "name: false\ndescription: Valid"],
    ["boolean description", "name: scout\ndescription: false"],
    ["null name", "name: null\ndescription: Valid"],
    ["null description", "name: scout\ndescription: null"],
    ["array name", "name: [scout]\ndescription: Valid"],
    ["array description", "name: scout\ndescription: [Valid]"],
    ["object name", "name: {text: scout}\ndescription: Valid"],
    ["object description", "name: scout\ndescription: {text: Valid}"],
  ] as const) {
    it(`rejects ${_label}`, () => {
      assert.equal(discoverUserAgent(`---\n${fields}\n---\nRole`), undefined);
    });
  }

  it("skips markdown without a name without recording a diagnostic", () => {
    const problems: string[] = [];
    assert.equal(
      discoverUserAgent("---\ndescription: Reference notes\n---\nNotes", problems),
      undefined,
    );
    assert.deepEqual(problems, []);
  });

  it("rejects content without frontmatter", () => {
    assert.equal(discoverUserAgent("Only a role"), undefined);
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
    assert.deepEqual(
      discoverAgents(root, true, []).find(({ scope }) => scope === "project"),
      {
        name: "scout",
        description: " Finds code ",
        tools: undefined,
        model: "provider/model",
        thinking: "high",
        role: "First line\n\nSecond line",
        scope: "project",
      },
    );
  });

  for (const name of ["", " \t\n "]) {
    it(`rejects blank name ${JSON.stringify(name)}`, () => {
      const problems: string[] = [];
      assert.equal(discoverUserAgent(markdown(name, "Finds code"), problems), undefined);
      assert.equal(problems.length, 1);
      assert.ok(problems[0].includes("name must not be blank"));
    });
  }

  for (const name of [".", "..", " . ", " .. ", "folder/scout", "folder\\scout", " ./ ", " ../ "]) {
    it(`accepts and trims path-like display name ${JSON.stringify(name)}`, () => {
      assert.partialDeepStrictEqual(discoverUserAgent(markdown(name, "Finds code")), {
        name: name.trim(),
      });
    });
  }

  it("accepts an empty description and an empty role", () => {
    assert.partialDeepStrictEqual(discoverUserAgent(markdown("scout", "", "", " \n ")), {
      name: "scout",
      description: "",
      role: "",
    });
  });

  for (const row of [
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
  ]) {
    it(`parses tools from ${JSON.stringify(row.label)}`, () => {
      const { value, expected } = row;
      const agent = discoverUserAgent(markdown("scout", "Finds code", `tools: ${value}`));
      assert.ok(agent && "tools" in agent);
      assert.deepEqual(agent.tools, expected);
    });
  }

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
    assert.deepEqual(baseline?.tools, ["read", "grep"]);
    assert.deepEqual(parsed, baseline);
    assert.ok(parsed);
    assert.ok(!("memory" in parsed));
    assert.ok(!("origin" in parsed));
    assert.ok(!("excludeTools" in parsed));
  });

  for (const thinking of THINKING_LEVELS) {
    it(`accepts thinking level ${thinking}`, () => {
      assert.partialDeepStrictEqual(
        discoverUserAgent(markdown("scout", "Finds code", `thinking: ${thinking}`)),
        {
          thinking,
        },
      );
    });
  }

  for (const fields of ["", "thinking: null"]) {
    it(`accepts absent or null thinking: ${JSON.stringify(fields)}`, () => {
      assert.partialDeepStrictEqual(discoverUserAgent(markdown("scout", "Finds code", fields)), {
        thinking: undefined,
      });
    });
  }

  for (const value of ["42", "false", "[high]", "{level: high}", "hihg", '""']) {
    it(`rejects invalid thinking ${value}`, () => {
      const problems: string[] = [];
      assert.equal(
        discoverUserAgent(markdown("scout", "Finds code", `thinking: ${value}`), problems),
        undefined,
      );
      assert.equal(problems.length, 1);
      assert.ok(problems[0].includes("thinking"));
    });
  }
  describe("user agent discovery", () => {
    const userAgents = (problems: string[] = []) =>
      discoverAgents(root, false, problems).filter(({ scope }) => scope === "user");

    it("finds no user agents in a missing or empty directory", () => {
      assert.deepEqual(userAgents(), []);
      mkdirSync(userDir, { recursive: true });
      assert.deepEqual(userAgents(), []);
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
      assert.deepEqual(
        userAgents().map(({ name, description }) => ({ name, description })),
        [{ name: "scout", description: "Finds code" }],
      );
    });

    for (const row of [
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
    ]) {
      it(`collects the diagnostic for ${JSON.stringify(row.label)} while discovering neighboring agents`, () => {
        const { content, error } = row;
        const before = join(userDir, "a-valid.md");
        const invalid = join(userDir, "b-invalid.md");
        const after = join(userDir, "z-valid.md");
        writeFixture(before, markdown("before", "Before invalid file"));
        writeFixture(invalid, content);
        writeFixture(after, markdown("after", "After invalid file"));
        const message = `Agent file ${invalid}: ${error}`;
        const problems = ["Earlier problem"];
        assert.deepEqual(
          userAgents(problems).map(({ name }) => name),
          ["after", "before"],
        );
        assert.deepEqual(problems, ["Earlier problem", message]);
      });
    }

    for (const kind of ["file", "directory", "missing target"] as const) {
      it(`handles a markdown symlink to a ${kind} alongside a regular agent`, (t) => {
        const file = join(userDir, "z-regular.md");
        writeFixture(file, markdown("regular", "Regular agent"));
        const target = join(root, "target.md");
        const link = join(userDir, "a-linked.md");
        if (kind === "file") writeFixture(target, markdown("linked", "Linked agent"));
        if (kind === "directory") mkdirSync(target);
        try {
          symlinkSync(target, link, kind === "directory" ? "dir" : "file");
        } catch (error) {
          if (error instanceof Error && "code" in error && error.code === "EPERM") return t.skip();
          throw error;
        }

        const expected = [{ name: "regular", description: "Regular agent" }];
        if (kind === "file") {
          expected.unshift({ name: "linked", description: "Linked agent" });
        }
        assert.deepEqual(
          userAgents().map(({ name, description }) => ({ name, description })),
          expected,
        );
      });
    }
  });

  describe("findNearestConfig", () => {
    for (const kind of ["file", "directory"] as const) {
      it(`finds a ${kind} in cwd before ancestors`, () => {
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
        assert.equal(findNearestConfig(cwd, name, kind), local);
      });
    }

    for (const kind of ["file", "directory"] as const) {
      it(`finds the closest ancestor ${kind} across missing levels`, () => {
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
        assert.equal(findNearestConfig(cwd, name, kind), nearest);
      });
    }

    for (const kind of ["file", "directory"] as const) {
      it(`skips a wrong-type candidate in cwd for a ${kind} ancestor`, () => {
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
        assert.equal(findNearestConfig(cwd, name, kind), outer);
      });
    }

    for (const kind of ["file", "directory"] as const) {
      it(`returns undefined when no ${kind} matches`, () => {
        const cwd = join(root, "project");
        mkdirSync(cwd, { recursive: true });
        assert.equal(findNearestConfig(cwd, basename(root), kind), undefined);
      });
    }
  });

  describe("agent directories", () => {
    it("resolves the bundled directory independently of the working directory", () => {
      const originalCwd = process.cwd();
      const expected = discoverAgents(root, false, []);
      try {
        process.chdir(root);
        assert.deepEqual(discoverAgents(root, false, []), expected);
      } finally {
        process.chdir(originalCwd);
      }
    });

    it("uses PI_CODING_AGENT_DIR for the real user directory", () => {
      assert.equal(userAgentsDir(), userDir);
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
        assert.deepEqual(
          found.map(({ name }) => name),
          ["nearest"],
        );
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
      assert.deepEqual(
        found.map(({ name }) => name),
        ["outer"],
      );
    });
  });

  describe("discoverAgents", () => {
    for (const fields of ["model:", "model: null"]) {
      it(`discovers an agent with no model override for ${JSON.stringify(fields)}`, () => {
        writeFixture(
          join(userDir, "default-model.md"),
          markdown("default-model", "Uses the parent model", fields),
        );
        const problems: string[] = [];
        const found = discoverAgents(root, false, problems);

        assert.partialDeepStrictEqual(
          found.find(({ name }) => name === "default-model"),
          {
            model: undefined,
          },
        );
        assert.deepEqual(problems, []);
      });
    }

    for (const row of [
      { field: "model", value: "42", allowed: "string or empty." },
      { field: "model", value: "false", allowed: "string or empty." },
      { field: "model", value: "[provider, id]", allowed: "string or empty." },
      { field: "model", value: "{id: model}", allowed: "string or empty." },
      { field: "tools", value: "{read: true}", allowed: "list of strings" },
      { field: "tools", value: "[read, false]", allowed: "list of strings" },
      { field: "tools", value: "42", allowed: "comma-separated string" },
    ]) {
      it(`skips files with invalid ${JSON.stringify(row.field)}: ${JSON.stringify(row.value)}`, () => {
        const { field, value, allowed } = row;
        const file = join(userDir, "invalid.md");
        writeFixture(file, markdown("invalid", "Invalid agent", `${field}: ${value}`));
        const problems: string[] = [];
        const found = discoverAgents(root, false, problems);

        assert.ok(!found.map(({ name }) => name).includes("invalid"));
        assert.equal(problems.length, 1);
        assert.ok(problems[0].includes(`Agent file ${file}: ${field} must be`));
        assert.ok(problems[0].includes(allowed));
      });
    }

    it("names the file in the malformed YAML diagnostic", () => {
      const file = join(userDir, "invalid-yaml.md");
      writeFixture(file, markdown("invalid", "Invalid agent", "tools: [read"));
      writeFixture(join(userDir, "valid.md"), markdown("valid", "Valid agent"));
      const problems: string[] = [];
      const found = discoverAgents(root, false, problems);

      assert.deepEqual(
        found.filter(({ scope }) => scope === "user").map(({ name }) => name),
        ["valid"],
      );
      assert.equal(problems.length, 1);
      assert.ok(problems[0].includes(file));
      assert.ok(problems[0].includes("line 3"));
    });

    it("loads the five packaged agents with their tools and no model", () => {
      const agents = discoverAgents(root, false, []);
      assert.deepEqual(
        agents.map(({ name, scope, tools, model }) => ({ name, scope, tools, model })),
        [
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
        ],
      );
    });

    for (const scope of ["bundled", "user", "project"] as const) {
      it(`skips invalid ${scope} files and collects their diagnostics`, async () => {
        const project = join(root, "project");
        const projectDir = join(project, CONFIG_DIR_NAME, "agents");
        const file =
          scope === "bundled"
            ? fileURLToPath(new URL("../../agents/scout.md", import.meta.url))
            : join(scope === "project" ? projectDir : userDir, "scout.md");
        const fixture = join(root, "invalid-scout.md");
        writeFixture(fixture, markdown("scout", "Invalid scout", "thinking: hihg"));
        if (scope === "bundled") {
          readAgent.mock.mockImplementation((path, encoding) =>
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
        assert.deepEqual(problems, [message]);
        assert.equal(found.length, scope === "bundled" ? 6 : 7);
        for (const expected of [
          { name: "reviewer", scope: "bundled" },
          { name: "user-valid", scope: "user" },
          { name: "project-valid", scope: "project" },
        ])
          assert.ok(
            found.some((agent) => agent.name === expected.name && agent.scope === expected.scope),
          );
        assert.partialDeepStrictEqual(
          found.find(({ name }) => name === "scout"),
          scope === "bundled" ? undefined : { scope: "bundled" },
        );
      });
    }

    it("ignores invalid project files when the project is untrusted", () => {
      const project = join(root, "project");
      writeFixture(
        join(project, CONFIG_DIR_NAME, "agents", "blank.md"),
        markdown(" ", "Invalid agent"),
      );
      const problems: string[] = [];
      assert.deepEqual(discoverAgents(project, false, problems), discoverAgents(root, false, []));
      assert.deepEqual(problems, []);
    });

    for (const trusted of [false, true]) {
      it(`applies bundled, user and trusted project precedence: trusted=${trusted}`, () => {
        const project = join(root, "project");
        const projectDir = join(project, CONFIG_DIR_NAME, "agents");
        writeFixture(join(userDir, "scout.md"), markdown("scout", "User scout"));
        writeFixture(join(projectDir, "scout.md"), markdown("scout", "Project scout"));
        writeFixture(join(projectDir, "reviewer.md"), markdown("reviewer", "Project reviewer"));
        const found = discoverAgents(project, trusted, []);
        assert.partialDeepStrictEqual(
          found.find(({ name }) => name === "scout"),
          {
            scope: trusted ? "project" : "user",
            description: trusted ? "Project scout" : "User scout",
          },
        );
        assert.equal(
          found.find(({ name }) => name === "reviewer")?.scope,
          trusted ? "project" : "bundled",
        );
      });
    }

    for (const trusted of [false, true]) {
      it(`merges sorted user agents with only the nearest trusted project: trusted=${trusted}`, () => {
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
        assert.deepEqual(
          found.map(({ name }) => name),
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
        assert.equal(found.filter(({ scope }) => scope === "bundled").length, 5);
        assert.partialDeepStrictEqual(
          found.find(({ name }) => name === "shared"),
          {
            description: trusted ? "Project shared" : "User shared",
            scope: trusted ? "project" : "user",
          },
        );
        assert.partialDeepStrictEqual(
          found.find(({ name }) => name === "zulu"),
          {
            scope: "user",
            description: "User only",
          },
        );
        if (trusted)
          assert.partialDeepStrictEqual(found[0], {
            scope: "project",
            description: "Project only",
          });
      });
    }
  });

  it("sorts filenames and discovers the last duplicate name", async () => {
    const first = join(userDir, "a.md");
    const middle = join(userDir, "m.md");
    const last = join(userDir, "z.md");
    writeFixture(first, markdown("scout", "First"));
    writeFixture(middle, markdown("alpha", "Middle"));
    writeFixture(last, markdown("scout", "Last"));
    const entries = readDirectory(userDir, { withFileTypes: true }).sort((a, b) =>
      b.name.localeCompare(a.name),
    );
    assert.deepEqual(
      entries.map(({ name }) => name),
      ["z.md", "m.md", "a.md"],
    );
    readDirectory.mock.mockImplementation((dir, options) =>
      dir === userDir ? entries : original.readdirSync(dir, options),
    );

    assert.partialDeepStrictEqual(
      discoverAgents(root, false, []).find(({ name }) => name === "scout"),
      {
        description: "Last",
      },
    );
  });
});
