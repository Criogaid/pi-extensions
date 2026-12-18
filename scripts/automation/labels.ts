import { pluginForPath, plugins } from "./plugins.ts";

function labelsFor(selected: ReadonlySet<string | undefined>): string[] {
  return plugins
    .filter((plugin) => selected.has(plugin))
    .map((plugin) => `pkg: ${plugin.slice(3)}`);
}

export function issueLabels(body: string): string[] {
  const answer = /^### Plugin \/ 插件\s*\n([^\r\n]+)/m.exec(body)?.[1] ?? "";
  return labelsFor(new Set(answer.split(",").map((name) => name.trim())));
}

export interface ChangedFile {
  readonly filename: string;
  readonly previous_filename?: string;
}

export function pullRequestLabels(files: readonly ChangedFile[]): string[] {
  const paths = files.flatMap(({ filename, previous_filename }) => [filename, previous_filename]);
  return labelsFor(new Set(paths.map(pluginForPath)));
}
