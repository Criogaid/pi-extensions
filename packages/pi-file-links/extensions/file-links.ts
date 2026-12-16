import { statSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";
import { codePathUrl, rewriteFileLinks, toFileUrl } from "../src/links.ts";

function existingFileUrl(text: string, cwd: string): string | undefined {
	const url = codePathUrl(text, cwd);
	if (!url) return undefined;
	try {
		return statSync(url, { throwIfNoEntry: false })?.isFile() ? url.href : undefined;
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
	let cwd = process.cwd();

	pi.on("session_start", (_event, ctx) => {
		cwd = ctx.cwd;
	});

	pi.registerMarkdownTransformer((markdown, context) => {
		// Without hyperlink support Pi prints the destination inline, where the short relative path reads better.
		if (context.messageType === "user" || !getCapabilities().hyperlinks) return markdown;
		// Never probe the filesystem on each streaming update.
		const inferFiles = context.messageType === "assistant" && !context.isStreaming;
		return rewriteFileLinks(
			markdown,
			(href) => toFileUrl(href, cwd),
			inferFiles ? (text) => existingFileUrl(text, cwd) : undefined,
		);
	});
}
