<div align="center">
  <h1>pi-extensions</h1>
  <p>
    <strong>Choose the extensions you need for <a href="https://github.com/earendil-works/pi">Pi</a>.</strong><br />
    Each of the nine extensions has its own installation, version and changelog.
  </p>
  <p>
    <a href="https://github.com/Criogaid/pi-extensions/actions/workflows/ci.yml"><img src="https://github.com/Criogaid/pi-extensions/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
    <a href="#extensions"><img src="https://img.shields.io/badge/extensions-9-blue" alt="9 extensions" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Extensions

Commands, status messages, errors and changelogs are in English. Each plugin has English and Simplified Chinese documentation.

| Extension | What it does | npm version | Monthly downloads |
| --- | --- | --- | --- |
| [`pi-hashline-edit`](packages/pi-hashline-edit/README.md) | Read and edit files with verified line anchors. Search and replace across files. | [![npm](https://img.shields.io/npm/v/@criogaid/pi-hashline-edit)](https://www.npmjs.com/package/@criogaid/pi-hashline-edit) | [![Monthly downloads](https://img.shields.io/npm/dm/@criogaid/pi-hashline-edit)](https://www.npmjs.com/package/@criogaid/pi-hashline-edit) |
| [`pi-code-map`](packages/pi-code-map/README.md) | Explore outlines, locate symbols and read selected ranges with compatible anchors. | Source only | — |
| [`pi-shell-distill`](packages/pi-shell-distill/README.md) | Trim repetitive command output and recover the full text from local files. | Source only | — |
| [`pi-subagents`](packages/pi-subagents/README.md) | Delegate work to parallel or background agents and resume their sessions. | Source only | — |
| [`pi-todos`](packages/pi-todos/README.md) | Manage session tasks, dependencies and progress in an interactive panel. | Source only | — |
| [`pi-file-links`](packages/pi-file-links/README.md) | Open local paths in assistant messages from a compatible terminal. | Source only | — |
| [`pi-codex-compaction`](packages/pi-codex-compaction/README.md) | Use Codex remote compaction, checkpoint replay and optional reasoning effort updates. | [![npm](https://img.shields.io/npm/v/@criogaid/pi-codex-compaction)](https://www.npmjs.com/package/@criogaid/pi-codex-compaction) | [![Monthly downloads](https://img.shields.io/npm/dm/@criogaid/pi-codex-compaction)](https://www.npmjs.com/package/@criogaid/pi-codex-compaction) |
| [`pi-openai-ws`](packages/pi-openai-ws/README.md) | Reuse a WebSocket connection to a Responses gateway with SSE fallback. | Source only | — |
| [`pi-model-catalog`](packages/pi-model-catalog/README.md) | Refresh the model picker from provider catalogs, inherited models or endpoints. | Source only | — |

## Installation

### npm

Run the command for the extension you want, then use `/reload` in Pi.

```sh
pi install npm:@criogaid/pi-hashline-edit
pi install npm:@criogaid/pi-codex-compaction
```

Migration does not publish a release. Until an updated version is available, npm installs the previous release with its original configuration format. Use a local checkout for unreleased code. Before switching, remove the previous source with `pi remove <source>` using the exact entry from `pi list`. This also applies to old Git URLs. The repository root is a development workspace, so install a package by name or directory.

### Install from source

Use Node.js 24 and npm 11. This example installs Code Map. Substitute any directory name from the table in the last line. In an existing checkout, start with `npm ci` at the repository root.

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-code-map
```

Use `pi -e ./packages/pi-code-map` to try a package for one session. Rebuild compiled packages after editing and restart Pi. Avoid loading the same plugin from both npm and a local path.

## Configuration

The default global path is `~/.pi/agent/extensions/<plugin>/config.json`, with the full directory name such as `pi-todos`. Set `PI_CODING_AGENT_DIR` to change the agent directory. Only plugins with project settings use `.pi/extensions/<plugin>/config.json` in trusted projects. See each README for lookup and override rules.

On first use, the new versions move the `hashlineEdit` and `shellDistill` sections out of Pi settings and migrate the old Todos, Subagents and Model Catalog files. **An existing valid new configuration wins even if the old one differs.** After verifying the new file, the plugin removes the old file or just its own key. Review any project file changes before committing. Older releases may need their old configuration restored if you roll back.

Code Map reads Hashline's anchor length. Codex Compaction already uses the new location. OpenAI WS uses Pi's own transport settings. File Links needs no file. If you used the standalone reasoning effort extension, remove it before enabling effort updates in Codex Compaction.

## Development

Run these commands from the repository root.

| Command | Purpose |
| --- | --- |
| `npm run check -w packages/pi-todos` | Check one plugin |
| `npm run check` | Check root tooling and all plugins |
| `npm run prepare` | Refresh the shared configuration reader copied into each independent package at install time |
| `npm run changeset` | Record a change for the [version PR](.changeset/README.md) |

### Releases

Changesets proposes versions in a PR. Merging it updates the repository only. Maintainers publish one selected package from the **Publish** action on `main`. The workflow verifies the archive, publishes it to npm, then creates a package tag and a GitHub release. Publishing uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) instead of a token. Before using this flow, add a trusted publisher to each package on npmjs.com for this repository and `publish.yml` with `npm publish` allowed, and allow Actions to create version PRs. A trusted publisher can only be added to an existing package, so publish a new package once by hand first.

If a run fails after npm accepted the package, do not publish the version again. The workflow refuses a version that already exists on npm. Check that the npm version matches the archive from that run, then create the missing tag and release by hand at the run's commit: `gh release create <plugin>@<version> --target <sha> --title <plugin>@<version> --notes-file <notes>`. Use that version's CHANGELOG section as the notes. Add `--latest=false` for a dist-tag other than `latest` and `--prerelease` for a prerelease version.

## License

[MIT](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
