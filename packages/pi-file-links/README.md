<div align="center">
  <h1>pi-file-links</h1>
  <p>
    <strong>Open local files directly from <a href="https://github.com/earendil-works/pi">Pi</a> replies.</strong><br />
    Click a Markdown link or a path in inline code to open it in your default application.
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>

## Features

- **Project paths** — Resolve relative links from the session's working directory.
- **Inline code** — Turn paths to existing files into links once the reply is complete.
- **WSL support** — Open both mounted Windows drives and Linux files from Windows Terminal.
- **Display only** — Keep the original text in session history and model context.

## Installation

Requires Node.js 22.19 or later and a terminal that supports OSC 8 and local `file://` links, such as Windows Terminal.

This plugin is not yet on npm. Install from source with Node.js 24 and npm 11.

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-file-links
```

If you already have a checkout, start with `npm ci` at its root. Restart Pi after installation.

## Quick start

Start Pi in a project that contains a `README.md` file and ask it to do the following.

```text
Give me a Markdown link to README.md in this directory. Use “Project guide” as the label.
```

In Windows Terminal, hold Ctrl and left-click “Project guide” to open the file in its default application. The extension needs no configuration.

## Usage

### Open a project file

For example, in a session under `E:\Github\demo`, the assistant’s `[Guide](docs/guide.md)` still displays “Guide” and links to `file:///E:/Github/demo/docs/guide.md`.

After the assistant finishes, inline code such as `` `src/links.ts:42` `` becomes clickable. The path and line number stay visible. Clicking opens the file. Only single-line code containing a dot or path separator is checked. Only existing regular files get links. Checks use metadata without reading contents.

During streaming only existing Markdown links change. Code blocks, images, link labels and bare paths in prose stay intact. Thinking content gets explicit links only.

### Try it for one session

If you have not installed the extension, run this from your project directory with the path to your local checkout.

```sh
pi -e /path/to/pi-extensions/packages/pi-file-links
```

### Use WSL in Windows Terminal

Load the same extension from your WSL project directory. Adjust the path if drive E is mounted elsewhere.

```sh
pi -e /mnt/e/Github/pi-extensions/packages/pi-file-links
```

On Linux with both `WSL_DISTRO_NAME` and `WT_SESSION`, the extension reads `/proc/self/mounts` once at load time to identify Windows drive mounts. Run `/reload` after mount changes.

For example, on `Ubuntu-20.04` with E mounted at `/mnt/e` these links reach Windows Terminal.

| Pi target | Windows Terminal target |
| --- | --- |
| `/mnt/e/Github/demo/a.ts` | `file:///E:/Github/demo/a.ts` |
| `/etc/hosts`, `file:///etc/hosts` | `file://wsl.localhost/Ubuntu-20.04/etc/hosts` |

Windows drive paths in inline code map back to WSL mounts for existence checks. Without a matching mount they remain plain code. Rendering runs no external commands. Ordinary Linux terminals, missing environment variables or an unreadable mount table leave local paths in use.

## How it works

| Markdown target | Behavior |
| --- | --- |
| `docs/guide.md`, `./a.md`, `../b.md` | Resolve against the session working directory |
| `C:\Project\Guide.md`, `D:/work/a.ts`, `/D:/work/a.ts` | Resolve as Windows paths with the drive preserved |
| `~/notes.md` | Resolve against the home directory |
| `src/app.ts:42`, `:42:7`, `:42-60`, `docs/a.md#L10` | Strip positions and open the file without jumping to a line |
| `<C:/My Docs/Report (1).md>`, `docs/a%20b.md` | Handle spaces, parentheses, Chinese characters and existing percent encoding |
| Web, email, existing protocol links, page anchors and network shares | Leave unchanged |

- Inline and reference links work. Use Markdown angle brackets for spaces, as in `[Report](<My Docs/Report.md>)`.
- [Pi’s Markdown transformer](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md#piregistermarkdowntransformertransformer-options) processes assistant replies and thinking. User messages, session files and model context stay unchanged. Terminals without hyperlink support skip conversion.

## Limitations

- As upstream, explicit links skip existence checks. Query strings and fragments after file extensions are removed. A domain without a protocol can look like a filename.
- Restored messages use the current session directory. Remote sessions or containers with a different filesystem from the terminal may generate inaccessible local links.
- Line and column numbers remain visible. Clicking opens the file without jumping to that position.

## Development

Run from the repository root.

```sh
npm run check -w packages/pi-file-links
```

Requires Pi 0.84.0 or later, which added `pi.registerMarkdownTransformer`; older versions stop at load with an error naming it. Use Node.js 22.19+. Development dependencies target Pi 1.10.0. Pi loads the [entry point](extensions/file-links.ts) through `pi.extensions` in [package.json](package.json) and supplies runtime modules.

In WSL, the [extension tests](https://github.com/Criogaid/pi-extensions/blob/main/packages/pi-file-links/test/extension.test.ts) also compare terminal targets with the system’s `wslpath -w`.

The [parser](src/pi-parser.ts) follows Pi’s Markdown renderer. Rerun [parity tests](https://github.com/Criogaid/pi-extensions/blob/main/packages/pi-file-links/test/parity.test.ts) after Pi upgrades to verify visible text and targets through Pi TUI.

## License

Forked from [Jetemple/pi-file-links](https://github.com/Jetemple/pi-file-links/tree/8f11ddeb14c04a2d25043bb5ad16ace22a6095c8) under the [MIT license](LICENSE).
