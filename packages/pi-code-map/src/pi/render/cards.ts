import { createHash } from "node:crypto";
import {
  getLanguageFromPath,
  highlightCode,
  type Theme,
  type ThemeColor,
  type ToolDefinition,
  type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { CR_DISPLAY_NOTE, ROW_SEPARATOR } from "../../core/hash.ts";
import type { FilePlacement } from "../../core/output-layout.ts";
import { SLICE_ANCHORED_NOTE } from "../../core/slice-text.ts";

const COLLAPSED_OUTPUT_LINES = 15;
const TERMINAL_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
const NON_SPACE_RE = /[^ ]/;

type CodeMapTool = "locate" | "outline" | "read_slice";
type RenderResult = NonNullable<ToolDefinition["renderResult"]>;
type RenderContext = Parameters<RenderResult>[3];

interface CardLayout {
  readonly textHash: string;
  readonly files: readonly FilePlacement[];
}

interface CardDetails {
  readonly card?: CardLayout;
  readonly error?: string;
  readonly missingSymbols?: readonly string[];
  readonly truncated?: boolean;
}

// Pi can render a streaming title before arguments are complete or validated.
interface CallArgs {
  readonly path?: unknown;
  readonly paths?: unknown;
  readonly queries?: unknown;
  readonly files?: unknown;
}

function hashText(text: string): string {
  return createHash("sha256").update(text, "utf16le").digest("base64url");
}

/** Saved offsets are valid only for the result text they were computed from. */
export function cardDetails(
  text: string,
  files: readonly FilePlacement[],
): Pick<CardDetails, "card"> {
  return files.length > 0 ? { card: { textHash: hashText(text), files } } : {};
}

function escapeControls(text: string): string {
  return text.replace(
    TERMINAL_CONTROL_RE,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function styleText(text: string, color: ThemeColor, theme: Theme): string {
  return escapeControls(text)
    .split("\n")
    .map((line) => (line ? theme.fg(color, line) : line))
    .join("\n");
}

function setText(text: string, context: RenderContext): Text {
  const component =
    context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
  component.setText(text);
  return component;
}

function sharedIndent(runs: readonly (readonly string[])[]): number {
  let indent = Infinity;
  for (const run of runs) {
    for (const line of run) {
      const first = line.search(NON_SPACE_RE);
      if (first >= 0) indent = Math.min(indent, first);
    }
  }
  return indent === Infinity ? 0 : indent;
}

function renderOutput(text: string, files: readonly FilePlacement[], theme: Theme): string {
  let lineNoWidth = 0;
  for (const file of files) {
    for (const span of file.source?.spans ?? []) {
      lineNoWidth = Math.max(lineNoWidth, String(span.lastLine).length);
    }
  }

  const parts: string[] = [];
  let cursor = 0;
  for (const { path, offset, source } of files) {
    parts.push(styleText(text.slice(cursor, offset), "toolOutput", theme));
    cursor = offset;
    if (text.startsWith(`${path} · `, offset)) {
      const pathEnd = offset + path.length;
      const newline = text.indexOf("\n", pathEnd);
      cursor = newline < 0 ? text.length : newline;
      const summary = text.slice(pathEnd, cursor);
      const anchorSuffix = `${SLICE_ANCHORED_NOTE})`;
      const hasAnchorSuffix =
        summary.endsWith(anchorSuffix) || summary.endsWith(`${anchorSuffix}${CR_DISPLAY_NOTE}`);
      const display =
        source?.anchors && hasAnchorSuffix ? summary.replace(anchorSuffix, ")") : summary;
      parts.push(styleText(path, "success", theme), styleText(display, "dim", theme));
    }
    if (!source) continue;

    const runs = source.spans.map(({ start, end }) => {
      return text
        .slice(offset + start, offset + end)
        .split("\n")
        .map((row) => {
          const code = source.anchors
            ? row.slice(row.indexOf(ROW_SEPARATOR) + ROW_SEPARATOR.length)
            : row;
          return escapeControls(code.replace(/\t/g, "   "));
        });
    });
    const indent = sharedIndent(runs);
    const fold = indent > 0 ? `${theme.fg("dim", "›")} ` : "";
    // Pi's file extension lookup can match inherited properties such as .constructor.
    const language: unknown = getLanguageFromPath(path);
    for (const [index, span] of source.spans.entries()) {
      parts.push(styleText(text.slice(cursor, offset + span.start), "dim", theme));
      const rows = runs[index].map((row) => row.slice(indent));
      const highlighted =
        typeof language === "string" ? highlightCode(rows.join("\n"), language) : undefined;
      parts.push(
        rows
          .map((row, i) => {
            const lineNo = String(span.firstLine + i).padStart(lineNoWidth);
            const code =
              highlighted?.length === rows.length ? highlighted[i] : theme.fg("toolOutput", row);
            return theme.fg("dim", `   ${lineNo}: `) + fold + code;
          })
          .join("\n"),
      );
      cursor = offset + span.end;
    }
  }
  parts.push(styleText(text.slice(cursor), "toolOutput", theme));
  return parts.join("");
}

export function codeMapRenderers(tool: CodeMapTool) {
  return {
    renderCall(args: CallArgs | undefined, theme: Theme, context: RenderContext): Text {
      const raw =
        tool === "locate" ? args?.queries : tool === "outline" ? args?.paths : args?.files;
      const entries: readonly unknown[] = Array.isArray(raw) ? raw : [];
      const labels =
        tool === "read_slice"
          ? entries.map((entry) =>
              entry !== null && typeof entry === "object" && "path" in entry
                ? entry.path
                : undefined,
            )
          : entries;
      const targets = labels.filter(
        (label): label is string => typeof label === "string" && label.length > 0,
      );
      const path = typeof args?.path === "string" ? args.path : "";
      const target =
        targets.join(tool === "locate" ? " | " : " ") || (tool === "read_slice" ? path : "");
      const title = theme.fg("toolTitle", theme.bold(tool));
      const display = target ? ` ${theme.fg("accent", escapeControls(target))}` : "";
      const scope =
        tool === "locate" && path ? theme.fg("toolOutput", ` in ${escapeControls(path)}`) : "";
      return setText(title + display + scope, context);
    },

    renderResult(
      {
        content,
        details,
      }: Omit<Parameters<RenderResult>[0], "details"> & { readonly details?: CardDetails },
      { expanded }: ToolRenderResultOptions,
      theme: Theme,
      context: RenderContext,
    ): Text {
      const text = content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n");
      const card = details?.card;
      const files = !context.isError && card?.textHash === hashText(text) ? card.files : [];
      if (
        !expanded &&
        tool === "read_slice" &&
        files.length > 0 &&
        details?.missingSymbols?.length === 0 &&
        !details.truncated
      ) {
        return setText("", context);
      }

      const output = context.isError
        ? styleText(text, "error", theme)
        : renderOutput(text, files, theme);
      const lines = output.split("\n");
      const hidden = lines.length - COLLAPSED_OUTPUT_LINES;
      if (!expanded && hidden > 0) {
        lines.length = COLLAPSED_OUTPUT_LINES;
        const hint = context.keyHint("app.tools.expand", "to expand");
        lines.push(
          `${theme.fg("muted", `... (${hidden} more lines,`)} ${hint}${theme.fg("muted", ")")}`,
        );
      }
      return setText(lines.join("\n"), context);
    },
  };
}
