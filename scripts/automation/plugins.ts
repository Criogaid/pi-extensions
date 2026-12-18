export const plugins: readonly string[] = [
  "pi-code-map",
  "pi-codex-compaction",
  "pi-file-links",
  "pi-hashline-edit",
  "pi-model-catalog",
  "pi-openai-ws",
  "pi-shell-distill",
  "pi-subagents",
  "pi-todos",
];

export function pluginForPath(path: string | undefined): string | undefined {
  const [, plugin] = /^packages\/([^/]+)\//.exec(path ?? "") ?? [];
  return plugin !== undefined && plugins.includes(plugin) ? plugin : undefined;
}
