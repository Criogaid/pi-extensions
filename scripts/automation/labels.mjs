import { pluginForPath, plugins } from "./plugins.mjs";

function labelsFor(selected) {
  return plugins
    .filter((plugin) => selected.has(plugin))
    .map((plugin) => `pkg: ${plugin.slice(3)}`);
}

export function issueLabels(body) {
  const answer = /^### Plugin \/ 插件\s*\n([^\r\n]+)/m.exec(body)?.[1] ?? "";
  return labelsFor(new Set(answer.split(",").map((name) => name.trim())));
}

export function pullRequestLabels(files) {
  const paths = files.flatMap(({ filename, previous_filename }) => [filename, previous_filename]);
  return labelsFor(new Set(paths.map(pluginForPath)));
}
