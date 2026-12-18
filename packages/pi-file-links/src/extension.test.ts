import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { join, parse } from "node:path";
import { pathToFileURL } from "node:url";
import type {
  MarkdownTransformContext,
  MarkdownTransformer,
} from "@earendil-works/pi-coding-agent";
import { Markdown, setCapabilityOverrides } from "@earendil-works/pi-tui";
import extension from "../extensions/file-links.ts";

type Handler = (event: unknown, ctx: { cwd: string }) => void;

function load(windowsTerminal = false) {
  let transformer: MarkdownTransformer | undefined;
  const handlers = new Map<string, Handler>();
  const pi = {
    on: (event: string, handler: Handler) => handlers.set(event, handler),
    registerMarkdownTransformer: (fn: MarkdownTransformer) => {
      transformer = fn;
    },
  };
  // Exercise native rendering independently of the terminal running the test suite.
  const session = process.env.WT_SESSION;
  try {
    if (windowsTerminal) process.env.WT_SESSION = "test";
    else delete process.env.WT_SESSION;
    extension(pi as never);
  } finally {
    if (session === undefined) delete process.env.WT_SESSION;
    else process.env.WT_SESSION = session;
  }
  assert.ok(transformer, "transformer registered");
  return {
    transform: transformer,
    startSession: (cwd: string) => handlers.get("session_start")?.({}, { cwd }),
  };
}

const context = (
  messageType: MarkdownTransformContext["messageType"],
): MarkdownTransformContext => ({
  messageType,
  isStreaming: false,
  availableWidth: 120,
});

function osc8Targets(markdown: string, transform: (markdown: string) => string): string[] {
  const theme = new Proxy({}, { get: () => (text: string) => text });
  const lines = new Markdown(markdown, 0, 0, theme as never, undefined, { transform }).render(200);
  return [...lines.join("\n").matchAll(/\x1b\]8;;([^\x1b\x07]+)(?:\x1b\\|\x07)/g)].map(
    (match) => match[1],
  );
}

if (process.platform === "linux" && process.env.WSL_DISTRO_NAME) {
  it("matches wslpath for real Linux and mounted files through Pi's renderer", () => {
    setCapabilityOverrides({ hyperlinks: true });
    const { transform, startSession } = load(true);
    for (const file of ["/etc/hosts", import.meta.filename]) {
      const windowsPath = execFileSync("wslpath", ["-w", file], { encoding: "utf8" }).trimEnd();
      const target = pathToFileURL(windowsPath, { windows: true }).href;
      const { dir, base } = parse(file);
      startSession(dir);
      const paths = ["./" + base, ".\\" + base, file];
      if (!windowsPath.startsWith("\\\\"))
        paths.push(windowsPath, windowsPath.replaceAll("\\", "/"));
      for (const path of paths) {
        const input = "[source](<" + path + ">) and `" + path + ":42`";
        assert.deepEqual(
          osc8Targets(input, (md) => transform(md, context("assistant"))),
          [target, target],
          path,
        );
      }
    }
  });
}

describe("extension", () => {
  it("rejects Pi versions without the Markdown transformer before registering handlers", () => {
    const handlers = new Map<string, Handler>();
    const pi = {
      on: (event: string, handler: Handler) => handlers.set(event, handler),
    };
    assert.throws(() => extension(pi as never), {
      message: /Pi 0\.84\.0.*pi\.registerMarkdownTransformer/,
    });
    assert.equal(handlers.has("session_start"), false);
  });

  it("resolves against the session cwd, not process.cwd()", () => {
    setCapabilityOverrides({ hyperlinks: true });
    const { transform, startSession } = load();
    startSession("/Users/me/project");
    assert.equal(
      transform("[r](build/report.txt)", context("assistant")),
      "[r](<file:///Users/me/project/build/report.txt>)",
    );
  });

  it("rewrites thinking but not user messages", () => {
    setCapabilityOverrides({ hyperlinks: true });
    const { transform, startSession } = load();
    startSession("/w");
    assert.equal(transform("[a](a.md)", context("assistant-thinking")), "[a](<file:///w/a.md>)");
    assert.equal(transform("[a](a.md)", context("user")), "[a](a.md)");
  });

  it("preserves Windows separators before Markdown punctuation", () => {
    setCapabilityOverrides({ hyperlinks: true });
    const { transform, startSession } = load();
    startSession("E:/repo");
    const markdown =
      "[cfg](C:\\.pi\\agent\\settings.json) [mod](.\\src\\_name.ts) [doc](docs/r\\(1\\).md)";
    assert.deepEqual(
      osc8Targets(markdown, (md) => transform(md, context("assistant"))),
      [
        "file:///C:/.pi/agent/settings.json",
        "file:///E:/repo/src/_name.ts",
        "file:///E:/repo/docs/r(1).md",
      ],
    );
  });

  it("renders both Windows path separators without changing labels or web links", () => {
    setCapabilityOverrides({ hyperlinks: true });
    const { transform, startSession } = load();
    startSession("E:/Github/project");
    const markdown =
      "[A](C:\\docs\\a.md) [B](<E:/My Docs/说明.md>) [C](.\\src\\index.ts:42) [web](https://pi.dev)";
    assert.deepEqual(
      osc8Targets(markdown, (md) => transform(md, context("assistant"))),
      [
        "file:///C:/docs/a.md",
        "file:///E:/My%20Docs/%E8%AF%B4%E6%98%8E.md",
        "file:///E:/Github/project/src/index.ts",
        "https://pi.dev",
      ],
    );
  });

  it("links existing files in completed assistant code spans and preserves the visible path", () => {
    setCapabilityOverrides({ hyperlinks: true });
    const { transform, startSession } = load();
    startSession(import.meta.dirname);
    const file = join(import.meta.dirname, "extension.test.ts");
    const target = pathToFileURL(file).href;
    const markdown = "见 `./extension.test.ts:42:7`，以及 `" + file + "`";
    const output = transform(markdown, context("assistant"));
    assert.equal(
      output,
      "见 [`./extension.test.ts:42:7`](<" + target + ">)，以及 [`" + file + "`](<" + target + ">)",
    );
    assert.deepEqual(
      osc8Targets(markdown, (md) => transform(md, context("assistant"))),
      [target, target],
    );
    assert.equal(transform(output, context("assistant")), output);
  });

  it("leaves missing files, directories, code examples and existing labels alone", () => {
    setCapabilityOverrides({ hyperlinks: true });
    const { transform, startSession } = load();
    startSession(import.meta.dirname);
    const markdown = [
      "`missing-file.md` `../src` `npm test` `https://pi.dev` `//server/share.md`",
      "[`extension.test.ts`](https://pi.dev) ![`extension.test.ts`](image.png)",
      "!`extension.test.ts`",
      "```ts\n`extension.test.ts`\n```",
    ].join("\n\n");
    assert.equal(transform(markdown, context("assistant")), markdown);
  });

  it("only infers paths after a reply finishes and keeps explicit links during streaming", () => {
    setCapabilityOverrides({ hyperlinks: true });
    const { transform, startSession } = load();
    startSession(import.meta.dirname);
    const code = "`extension.test.ts`";
    for (const type of ["assistant-thinking", "user"] as const) {
      assert.equal(transform(code, context(type)), code);
    }
    const input = code + " [source](extension.test.ts)";
    const streaming = { ...context("assistant"), isStreaming: true };
    assert.equal(
      transform(input, streaming),
      code + " [source](<" + new URL("./extension.test.ts", import.meta.url).href + ">)",
    );
    assert.equal(transform(input, context("user")), input);
    setCapabilityOverrides({ hyperlinks: false });
    assert.equal(transform(input, context("assistant")), input);
  });

  it("does nothing when the terminal has no hyperlink support", () => {
    setCapabilityOverrides({ hyperlinks: false });
    const { transform, startSession } = load();
    startSession("/w");
    assert.equal(transform("[a](a.md)", context("assistant")), "[a](a.md)");
  });

  it("makes Pi's renderer emit an absolute file URL in the OSC 8 hyperlink", () => {
    setCapabilityOverrides({ hyperlinks: true });
    const { transform, startSession } = load();
    startSession("/Users/me/project");
    const target = "build/runs/42/evidence/report.txt";
    const markdown = `[Current full generated report](${target}) and [web](https://pi.dev)`;

    assert.deepEqual(
      osc8Targets(markdown, (md) => md),
      [target, "https://pi.dev"],
      "baseline: Pi emits the relative target unchanged",
    );
    assert.deepEqual(
      osc8Targets(markdown, (md) => transform(md, context("assistant"))),
      [`file:///Users/me/project/${target}`, "https://pi.dev"],
    );
  });
});
