<div align="center">
  <h1>pi-shell-distill</h1>
  <p>
    <strong>Trim repetitive command output in <a href="https://github.com/earendil-works/pi">Pi</a>.</strong><br />
    Keep failures and key results in view and use the backup path to inspect the original output.
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Features

- **Shorter logs** — Collapse repetitive build progress and passing tests while keeping errors and warnings.
- **File previews** — Summarize large Git diffs and search results by file with selected excerpts.
- **Script safety** — Preserve the raw output of calls nested inside `codemode`.
- **Session statistics** — Check savings by tool with `/distill-stats`.

## Installation

Requires Pi 1.5.0 or later; an older Pi stops at load with an error stating this.

This plugin is not yet on npm. Install from source with Node.js 24 and npm 11.

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
pi install ./packages/pi-shell-distill
```

If you already have a checkout, start with `npm ci` at its root. Restart Pi after installation.

## Quick start

Ask Pi to run a command that produces repeated lines.

```text
Run this with bash and tell me what you see.
node -e "console.log('Checking dependencies\n'.repeat(40) + 'Done')"
```

The command prints 40 identical progress lines. Pi receives the following text followed by a notice with the backup path.

```text
Checking dependencies
[... repeated 39 more times]
Done
```

## Usage

### Inspect the original

The extension automatically processes `bash`, `powershell` and Action Fusion `then_run` results. Use `read` on the file named after `raw:` in the notice to inspect every line. Use the original patch for `git apply`.

### Check session savings

Enter `/distill-stats` for a breakdown by tool, including call counts and character totals before and after processing. Token savings are estimates based on character counts.

## Configuration

Configuration is optional. A trusted project file replaces the entire global configuration. Use `{}` to restore the defaults.

| Scope | Path |
| --- | --- |
| User | `~/.pi/agent/extensions/pi-shell-distill/config.json` |
| Trusted project | `<project>/.pi/extensions/pi-shell-distill/config.json` |

If set, `PI_CODING_AGENT_DIR` replaces `~/.pi/agent`. Settings are cached by working directory. Run `/reload` after changes.

```json
{
  "enabled": true,
  "unwrapCodemode": true,
  "maxDiffChars": 8192,
  "maxGrepChars": 10240,
  "maxLineChars": 2000,
  "maxCodemodeChars": 38000
}
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Enable output processing. |
| `unwrapCodemode` | boolean | `true` | Unwrap recognized top-level `codemode` results. |
| `maxDiffChars` | number | `8192` | Character budget for Git diffs. |
| `maxGrepChars` | number | `10240` | Character budget for search previews. |
| `maxLineChars` | number | `2000` | Maximum length of an ordinary line. |
| `maxCodemodeChars` | number | `38000` | Character budget for `codemode` output recovered after Pi truncated it. |

The minimum is 512 characters, or 2,000 for `maxCodemodeChars`. Smaller values fall back to defaults. Fractional values round down.

Upgrades automatically migrate the `shellDistill` key in user or project `settings.json`. A valid new configuration takes precedence in the same scope. Automatic cleanup of the old settings happens only after verification. If migration would drop a field, substitute a default or round a value, the old settings stay in place.

## How it works

The extension processes `tool_result` after execution. Commands and `structuredContent` stay unchanged. Before discarding content it verifies a backup of the original. If the backup fails, Pi receives the original. See [output and recovery rules](docs/output.md).

## Limitations

- Backups can contain sensitive log data. Temporary files are pruned at 7 days, 200 files or 50 MiB.
- Ambiguous output stays intact. Errors and diagnostics have a higher line length limit.

## Development

Run the checks from the repository root. The optional second command replays tool output from local Pi session logs.

```sh
npm run check -w packages/pi-shell-distill
npm run bench:replay -w packages/pi-shell-distill
```

## License

[MIT](LICENSE)
