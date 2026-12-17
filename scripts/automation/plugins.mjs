export const plugins = [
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

export function pluginForPath(path) {
  const [, plugin] = /^packages\/([^/]+)\//.exec(path) ?? [];
  return plugins.includes(plugin) ? plugin : undefined;
}
