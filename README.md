# Pi extensions

English · [简体中文](README.zh-CN.md)

Nine independent extensions for [Pi](https://github.com/earendil-works/pi). Choose the tools you want. Each package has its own version, installation instructions and changelog.

The extensions use English for commands, status messages, errors and changelogs. Each README also has a Simplified Chinese translation.

| Extension | What it does |
| --- | --- |
| [`pi-hashline-edit`](packages/pi-hashline-edit/README.md) | Read and edit files with verified line anchors. Search and replace across files. |
| [`pi-code-map`](packages/pi-code-map/README.md) | Explore outlines, locate symbols and read selected ranges with compatible anchors. |
| [`pi-shell-distill`](packages/pi-shell-distill/README.md) | Trim repetitive command output and recover the full text from local files. |
| [`pi-subagents`](packages/pi-subagents/README.md) | Delegate work to parallel or background agents and resume their sessions. |
| [`pi-todos`](packages/pi-todos/README.md) | Manage session tasks, dependencies and progress in an interactive panel. |
| [`pi-file-links`](packages/pi-file-links/README.md) | Open local paths in assistant messages from a compatible terminal. |
| [`pi-codex-compaction`](packages/pi-codex-compaction/README.md) | Use Codex remote compaction, checkpoint replay and optional reasoning effort updates. |
| [`pi-openai-ws`](packages/pi-openai-ws/README.md) | Reuse a WebSocket connection to a Responses gateway with SSE fallback. |
| [`pi-model-catalog`](packages/pi-model-catalog/README.md) | Refresh the model picker from provider catalogs, inherited models or endpoints. |

## Install

For example, install one of the two packages already on npm and run `/reload` in Pi.

```sh
pi install npm:@criogaid/pi-hashline-edit
pi install npm:@criogaid/pi-codex-compaction
```

Migration does not publish a release. Until an updated version is available, npm installs the previous release with its original configuration format. Use a local checkout for unreleased code. Before switching, remove the previous source with `pi remove <source>` using the exact entry from `pi list`. This also applies to old Git URLs. The repository root is a development workspace, so install a package by name or directory.

## Local development

Use Node.js 24 and npm 11. From the repository root, install dependencies, build the extensions and select a package.

```sh
npm ci
npm run build
pi install ./packages/pi-code-map
```

Use `pi -e ./packages/pi-code-map` to try a package for one session. Rebuild compiled packages after editing and restart Pi. Avoid loading the same plugin from both npm and a local path.

| Command | Purpose |
| --- | --- |
| `npm run check -w packages/pi-todos` | Check one plugin |
| `npm run check` | Check root tooling and all plugins |
| `npm run prepare` | Refresh the shared configuration reader copied into each independent package at install time |
| `npm run changeset` | Record a change for the [version PR](.changeset/README.md) |

## Configuration migration

The default global path is `~/.pi/agent/extensions/<plugin>/config.json`, with the full directory name such as `pi-todos`. Set `PI_CODING_AGENT_DIR` to change the agent directory. Only plugins with project settings use `.pi/extensions/<plugin>/config.json` in trusted projects. See each README for lookup and override rules.

On first use, the new versions move the `hashlineEdit` and `shellDistill` sections out of Pi settings and migrate the old Todos, Subagent and Model Catalog files. **An existing valid new configuration wins even if the old one differs.** After verifying the new file, the plugin removes the old file or just its own key. Review any project file changes before committing. Older releases may need their old configuration restored if you roll back.

Code Map reads Hashline's anchor length. Codex Compaction already uses the new location. OpenAI WS uses Pi's own transport settings. File Links needs no file. If you used the standalone reasoning effort extension, remove it before enabling effort updates in Codex Compaction.

## Releases and license

Changesets proposes versions in a PR. Merging it updates the repository only. Maintainers publish one selected package from the **Publish** action on `main`. The workflow verifies the archive, publishes it to npm, then creates a package tag and a GitHub release. Configure the npm publishing token and allow Actions to create version PRs before using this flow.

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
