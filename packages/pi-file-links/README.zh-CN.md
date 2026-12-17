# @criogaid/pi-file-links

[English](README.md) · 简体中文

在 Pi 的交互界面中按住 Ctrl，用鼠标左键点击助手给出的文件链接，即可用系统关联的应用打开文件。需要终端支持 OSC 8 和本地 `file://` 链接，例如 Windows Terminal。

## 安装

发布到 npm 后可用以下命令安装。发布前请使用下方的本地安装方式。

```sh
pi install npm:@criogaid/pi-file-links
```

本地开发时，在 [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) 仓库根目录运行以下命令。

```sh
npm ci && npm run build
pi install ./packages/pi-file-links
```

## 使用与配置

插件自动生效，无需配置文件。也可以在项目目录中用 `-e` 临时加载已构建的本地包，路径换成实际位置。

```sh
pi -e /path/to/pi-extensions/packages/pi-file-links
```

例如，会话目录为 `E:\Github\demo` 时，模型回复的 `[说明](docs/guide.md)` 依然显示为“说明”，点击目标会变为 `file:///E:/Github/demo/docs/guide.md`。

## 在 Windows Terminal 中运行 WSL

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

## 行内代码中的路径

助手回复完成后，像 `` `src/links.ts:42` `` 这样的行内代码也可以点击。原来的路径和行号仍然可见，点击后打开文件。插件只检查含点号或路径分隔符的单行代码，只为已存在的普通文件添加链接。检查使用文件元数据，不读取文件内容。

流式输出过程中只转换已有的 Markdown 链接。代码块、图片、链接标签和正文里的裸路径保持原样。思考内容只处理显式链接。

## 转换范围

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
- 显式链接沿用上游行为，不检查文件是否存在。扩展名后的查询参数及片段会被移除。没有协议的域名可能被当成文件名。
- 恢复历史消息时使用当前会话的目录。远程会话或容器与终端使用不同的文件系统时，本地文件链接可能无法打开。

## 开发

在 WSL 里运行测试时，[扩展测试](test/extension.test.ts) 还会用系统自带的 `wslpath -w` 核对 Pi 发给终端的链接目标。

使用 Node.js 22.19 或更新版本，开发依赖对齐 Pi 1.10.0。Pi 根据 [package.json](package.json) 中的 `pi.extensions` 加载 [插件入口](extensions/file-links.ts)，运行时使用 Pi 提供的模块。

```sh
# 在包目录中运行
npm test
npm run typecheck
```

[解析规则](src/pi-parser.ts) 参照 Pi 的 Markdown 渲染器。[一致性测试](test/parity.test.ts) 通过 Pi TUI 验证可见文字和链接目标。升级 Pi 后应重新执行。

本地分叉自 [Jetemple/pi-file-links](https://github.com/Jetemple/pi-file-links/tree/8f11ddeb14c04a2d25043bb5ad16ace22a6095c8)，保留 [MIT 许可](LICENSE)。
