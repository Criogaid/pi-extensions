# Pi extensions

Get explicit user approval before pushing, changing package versions, creating tags or GitHub releases, or publishing. Local commits and Changeset notes are allowed. Keep publication manual and limited to the selected package.

- Work from the root with npm 11 and a supported Node release (CI uses Node 24). Run `npm ci` to install dependencies and copy `shared/` modules into the packages that use them. Edit the shared source and rerun `npm run prepare` after changing it. Never edit generated copies.
- Read the target package's AGENTS.md when present. Keep shared development dependencies at the root and runtime dependencies and Pi peers in the package that imports them. Keep one root lockfile. Each tarball must load outside this checkout.
- Run `npm run check -w packages/<name>` for each affected plugin. Check pi-code-map when changing Hashline anchors. Run `npm run check` for shared changes and `npm run build` before loading compiled extensions locally. Exercise configuration changes with temporary Pi and XDG directories.
- For package code, follow [pi-extension-dev](.agents/skills/pi-extension-dev/SKILL.md).
- For repository or plugin READMEs and technical guides, follow [pi-extension-docs](.agents/skills/pi-extension-docs/SKILL.md).
- Update both README languages and add a Changeset for user-visible changes. Scope local commits by package or use `repo` for work spanning packages. Run `git diff --check` and verify affected tarballs with `npm pack -w packages/<name>` in a disposable destination.
- Before removing a worktree, detach any borrowed node_modules junction without traversing its target. Otherwise Git can clear dependencies in the main checkout.
