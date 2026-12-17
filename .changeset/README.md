# Plugin releases

For a change that needs a release, run `npm run changeset` at the repository root. Select only the affected plugins, choose the version bump for each, and describe the change in English for users. Commit the generated Markdown file with the change. Documentation-only edits can skip this step.

After changes reach `main`, Changesets opens or updates a version PR. Check each package version, its changelog, and the root lockfile before merging. Merging the PR only updates files in the repository.

To publish, run **Publish** in GitHub Actions. Select `main`, one plugin, and an npm distribution tag. The default is `latest`. For a prerelease, use a different tag such as `next`.

The workflow publishes the verified tarball, creates a `pi-<plugin>@<version>` tag, and uses that version's changelog entry for the GitHub release. If npm publication succeeds but the GitHub release fails, create the missing tag and release at the same commit. npm cannot overwrite a published version.
