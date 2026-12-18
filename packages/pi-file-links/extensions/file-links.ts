import { statSync } from "node:fs";
import { homedir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";
import { codeFileTarget, type FileContext, rewriteFileLinks, toFileUrl } from "../src/links.ts";
import { detectWslPaths } from "../src/wsl.ts";

function existingFileUrl(text: string, context: FileContext): string | undefined {
  const target = codeFileTarget(text, context);
  if (!target?.localPath) return undefined;
  try {
    return statSync(target.localPath, { throwIfNoEntry: false })?.isFile()
      ? target.href
      : undefined;
  } catch {
    // An inaccessible or invalid path should leave the code span and other links usable.
    return undefined;
  }
}

/**
 * Make local file links in assistant replies clickable.
 *
 * Terminals need an absolute URL in an OSC 8 hyperlink, but models write `[report](out/report.txt)`.
 * This resolves those links against the session's working directory before Pi renders them.
 * Display only: the saved session keeps the original Markdown.
 */
export default function (pi: ExtensionAPI) {
  if (typeof pi.registerMarkdownTransformer !== "function") {
    throw new Error("pi-file-links requires Pi 0.84.0 or later (pi.registerMarkdownTransformer).");
  }
  let files: FileContext = { cwd: process.cwd(), home: homedir(), wsl: detectWslPaths() };

  pi.on("session_start", (_event, ctx) => {
    files = { ...files, cwd: ctx.cwd };
  });

  pi.registerMarkdownTransformer((markdown, context) => {
    // Without hyperlink support Pi prints the destination inline, where the short relative path reads better.
    if (context.messageType === "user" || !getCapabilities().hyperlinks) return markdown;
    // Never probe the filesystem on each streaming update.
    const inferFiles = context.messageType === "assistant" && !context.isStreaming;
    return rewriteFileLinks(
      markdown,
      (href) => toFileUrl(href, files),
      inferFiles ? (text) => existingFileUrl(text, files) : undefined,
    );
  });
}
