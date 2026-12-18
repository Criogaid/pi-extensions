<div align="center">
  <h1>pi-file-links</h1>
  <p>
    <strong>从 <a href="https://github.com/earendil-works/pi">Pi</a> 的回复中直接打开本地文件。</strong><br />
    点击 Markdown 链接或行内代码里的路径，用系统关联的应用打开文件。
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

## 功能

- **项目路径** — 相对路径从当前会话的工作目录解析。
- **行内代码** — 回复完成后，自动为行内代码中存在的文件添加链接。
- **WSL 支持** — 在 Windows Terminal 中打开挂载盘和 Linux 文件系统里的文件。
- **保留原文** — 只改变终端中的显示效果，会话记录和模型上下文保持原样。

## 安装

需要 Node.js 22.19 或更高版本，以及支持 OSC 8 和本地 `file://` 链接的终端，例如 Windows Terminal。

此插件尚未发布到 npm。使用 Node.js 24 和 npm 11 从源码安装。

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-file-links
```

若已有本地仓库，从仓库根目录的 `npm ci` 这一步开始。安装后重启 Pi。

## 快速开始

在包含 `README.md` 的项目目录中启动 Pi，然后发送以下请求。

```text
请用 Markdown 链接指向当前目录下的 README.md，链接文字写“项目说明”。
```

在 Windows Terminal 中按住 Ctrl 并用鼠标左键点击“项目说明”。系统会用默认应用打开文件。插件自动生效，无需配置。

## 使用方法

### 打开项目文件

例如，会话目录为 `E:\Github\demo` 时，模型回复的 `[说明](docs/guide.md)` 依然显示为“说明”，点击目标会变为 `file:///E:/Github/demo/docs/guide.md`。

助手回复完成后，像 `` `src/links.ts:42` `` 这样的行内代码也可以点击。原来的路径和行号仍然可见，点击后打开文件。插件只检查含点号或路径分隔符的单行代码，只为已存在的普通文件添加链接。检查使用文件元数据，不读取文件内容。

流式输出过程中只转换已有的 Markdown 链接。代码块、图片、链接标签和正文里的裸路径保持原样。思考内容只处理显式链接。

### 仅本次启动时加载

如果还未安装，在项目目录中运行以下命令，将路径替换为本机源码所在位置。

```sh
pi -e /path/to/pi-extensions/packages/pi-file-links
```

### 在 Windows Terminal 中使用 WSL

在 WSL 的项目目录里加载同一份插件。如果 E 盘挂载到了别处，请相应调整命令中的路径。

```sh
pi -e /mnt/e/Github/pi-extensions/packages/pi-file-links
```

Pi 在 Linux 下运行，且环境中同时有 `WSL_DISTRO_NAME` 和 `WT_SESSION` 时，插件会在加载时读取一次 `/proc/self/mounts`。它根据实际的 Windows 盘符挂载点生成链接。挂载发生变化后可执行 `/reload` 刷新。

以 `Ubuntu-20.04` 为例，E 盘挂载在 `/mnt/e` 时，点击目标如下。

| Pi 中的地址 | Windows Terminal 收到的地址 |
| --- | --- |
| `/mnt/e/Github/demo/a.ts` | `file:///E:/Github/demo/a.ts` |
| `/etc/hosts`、`file:///etc/hosts` | `file://wsl.localhost/Ubuntu-20.04/etc/hosts` |

行内代码里的 Windows 盘符路径会先映射回 WSL 挂载点，确认文件存在后再添加链接。没有相应挂载点时保留行内代码原样。插件不在渲染时运行外部命令。普通 Linux 终端、缺少上述环境变量或无法读取挂载表时沿用原有的本地路径。

## 工作原理

| Markdown 链接中的目标 | 处理方式 |
| --- | --- |
| `docs/guide.md`、`./a.md`、`../b.md` | 按会话工作目录解析 |
| `C:\项目\说明.md`、`D:/work/a.ts`、`/D:/work/a.ts` | 保留盘符，按 Windows 路径解析 |
| `~/notes.md` | 按用户主目录解析 |
| `src/app.ts:42`、`:42:7`、`:42-60`、`docs/a.md#L10` | 去掉定位信息，打开文件。不会跳到具体行 |
| `<C:/My Docs/报告 (1).md>`、`docs/a%20b.md` | 处理空格、括号、中文及已有的百分号编码 |
| 网页、邮箱、已可用的协议链接、页内锚点、网络共享地址 | 保持原样 |

- 支持行内链接和引用式链接。含空格的地址按 Markdown 语法写成 `[报告](<My Docs/报告.md>)`。
- 通过 [Pi 的 Markdown 转换接口](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md#piregistermarkdowntransformertransformer-options) 处理助手回复及思考内容。用户消息、会话文件和模型上下文保持原样。终端不支持超链接时跳过转换。

## 使用限制

- 显式链接沿用上游行为，不检查文件是否存在。扩展名后的查询参数及片段会被移除。没有协议的域名可能被当成文件名。
- 恢复历史消息时使用当前会话的目录。远程会话或容器与终端使用不同的文件系统时，本地文件链接可能无法打开。
- 行号和列号会保留在显示文字中。点击只打开文件，不会跳到指定位置。

## 开发

在仓库根目录运行以下命令。

```sh
npm run check -w packages/pi-file-links
```

需要 Pi 0.84.0 或更新版本，该版本加入了 `pi.registerMarkdownTransformer`；更旧的版本会在加载时报错并指出缺少的接口。使用 Node.js 22.19 或更新版本，开发依赖对齐 Pi 1.10.0。Pi 根据 [package.json](package.json) 中的 `pi.extensions` 加载 [插件入口](extensions/file-links.ts)，运行时使用 Pi 提供的模块。

在 WSL 里运行测试时，[扩展测试](https://github.com/Criogaid/pi-extensions/blob/main/packages/pi-file-links/test/extension.test.ts) 还会用系统自带的 `wslpath -w` 核对 Pi 发给终端的链接目标。

[解析规则](src/pi-parser.ts) 参照 Pi 的 Markdown 渲染器。[一致性测试](https://github.com/Criogaid/pi-extensions/blob/main/packages/pi-file-links/test/parity.test.ts) 通过 Pi TUI 验证可见文字和链接目标。升级 Pi 后应重新执行。

## 许可证

本地分叉自 [Jetemple/pi-file-links](https://github.com/Jetemple/pi-file-links/tree/8f11ddeb14c04a2d25043bb5ad16ace22a6095c8)，保留 [MIT 许可](LICENSE)。
