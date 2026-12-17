# @criogaid/pi-file-links

English · [简体中文](README.zh-CN.md)

In Pi’s interactive UI, Ctrl+left-click an assistant file link to open it in the system’s associated application. This requires a terminal with OSC 8 and local `file://` link support, such as Windows Terminal.

## Installation

Once published on npm, install with the following command. Until then, use the local installation below.

```sh
pi install npm:@criogaid/pi-file-links
```

For local development, run these commands from the [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) repository root.

```sh
npm ci && npm run build
pi install ./packages/pi-file-links
```

## Usage and configuration

The extension works automatically without a configuration file. To load the built package for one launch, run this in your project directory with the actual package path.

```sh
pi -e /path/to/pi-extensions/packages/pi-file-links
```

For example, in a session under `E:\Github\demo`, the assistant’s `[Guide](docs/guide.md)` still displays “Guide” and links to `file:///E:/Github/demo/docs/guide.md`.

## WSL in Windows Terminal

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

## Paths in inline code

After the assistant finishes, inline code such as `` `src/links.ts:42` `` becomes clickable. The path and line number stay visible. Clicking opens the file. Only single-line code containing a dot or path separator is checked. Only existing regular files get links. Checks use metadata without reading contents.

During streaming only existing Markdown links change. Code blocks, images, link labels and bare paths in prose stay intact. Thinking content gets explicit links only.

## Conversion rules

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
- As upstream, explicit links skip existence checks. Query strings and fragments after file extensions are removed. A domain without a protocol can look like a filename.
- Restored messages use the current session directory. Remote sessions or containers with a different filesystem from the terminal may generate inaccessible local links.

## Development

In WSL, the [extension tests](test/extension.test.ts) also compare terminal targets with the system’s `wslpath -w`.

Use Node.js 22.19+. Development dependencies target Pi 1.10.0. Pi loads the [entry point](extensions/file-links.ts) through `pi.extensions` in [package.json](package.json) and supplies runtime modules.

```sh
# Run in the package directory
npm test
npm run typecheck
```

The [parser](src/pi-parser.ts) follows Pi’s Markdown renderer. Rerun [parity tests](test/parity.test.ts) after Pi upgrades to verify visible text and targets through Pi TUI.

Forked from [Jetemple/pi-file-links](https://github.com/Jetemple/pi-file-links/tree/8f11ddeb14c04a2d25043bb5ad16ace22a6095c8) under the [MIT license](LICENSE).
