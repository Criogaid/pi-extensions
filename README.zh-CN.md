<div align="center">
  <h1>pi-extensions</h1>
  <p>
    <strong>为 <a href="https://github.com/earendil-works/pi">Pi</a> 选择你需要的插件。</strong><br />
    九个插件均可独立安装，各自维护版本和更新日志。
  </p>
  <p>
    <a href="https://github.com/Criogaid/pi-extensions/actions/workflows/ci.yml"><img src="https://github.com/Criogaid/pi-extensions/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
    <a href="#插件列表"><img src="https://img.shields.io/badge/extensions-9-blue" alt="9 extensions" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

## 插件列表

插件的命令说明、状态提示、报错和更新日志使用英文。每个插件都有中英文使用说明。

| 插件 | 用途 | npm 版本 | 月下载量 |
| --- | --- | --- | --- |
| [`pi-hashline-edit`](packages/pi-hashline-edit/README.zh-CN.md) | 通过行锚点校验读写位置，支持跨文件搜索和替换。 | [![npm](https://img.shields.io/npm/v/@criogaid/pi-hashline-edit)](https://www.npmjs.com/package/@criogaid/pi-hashline-edit) | [![月下载量](https://img.shields.io/npm/dm/@criogaid/pi-hashline-edit)](https://www.npmjs.com/package/@criogaid/pi-hashline-edit) |
| [`pi-code-map`](packages/pi-code-map/README.zh-CN.md) | 查看代码大纲、定位符号，按范围读取与 Hashline 兼容的行锚点。 | 仅源码 | — |
| [`pi-shell-distill`](packages/pi-shell-distill/README.zh-CN.md) | 精简重复的命令输出，保留完整原文供查阅。 | 仅源码 | — |
| [`pi-subagents`](packages/pi-subagents/README.zh-CN.md) | 把任务交给并行或后台子代理，按需恢复会话。 | 仅源码 | — |
| [`pi-todos`](packages/pi-todos/README.zh-CN.md) | 在交互面板中管理会话任务、依赖关系和进度。 | 仅源码 | — |
| [`pi-file-links`](packages/pi-file-links/README.zh-CN.md) | 在支持本地链接的终端里点击助手回复中的文件路径。 | 仅源码 | — |
| [`pi-codex-compaction`](packages/pi-codex-compaction/README.zh-CN.md) | 使用 Codex 远程压缩、检查点回放和可选的推理强度更新。 | [![npm](https://img.shields.io/npm/v/@criogaid/pi-codex-compaction)](https://www.npmjs.com/package/@criogaid/pi-codex-compaction) | [![月下载量](https://img.shields.io/npm/dm/@criogaid/pi-codex-compaction)](https://www.npmjs.com/package/@criogaid/pi-codex-compaction) |
| [`pi-openai-ws`](packages/pi-openai-ws/README.zh-CN.md) | 复用 Responses 网关的 WebSocket 连接，必要时切回 SSE。 | 仅源码 | — |
| [`pi-model-catalog`](packages/pi-model-catalog/README.zh-CN.md) | 通过模型目录、继承或端点探测刷新模型选择器。 | 仅源码 | — |

## 安装

### npm

从下列命令中选择一条，安装后在 Pi 中运行 `/reload`。

```sh
pi install npm:@criogaid/pi-hashline-edit
pi install npm:@criogaid/pi-codex-compaction
```

仓库迁移不会触发发版。新版本发布前，npm 安装的仍是采用原有配置格式的版本。要使用未发布的功能，请从本地目录加载。切换安装方式前，用 `pi list` 找到原来的安装来源，再用 `pi remove <原来源>` 移除对应条目。通过旧 Git 地址安装的用户也请按此方式切换。仓库根目录用于开发，安装时请选择具体包名或子目录。

### 从源码安装

使用 Node.js 24 和 npm 11。这里以 Code Map 为例，最后一行的目录名可以换成表中任意插件名。已有本地仓库时，从仓库根目录运行 `npm ci` 及后续命令。

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-code-map
```

只想试用一次时，运行 `pi -e ./packages/pi-code-map`。修改需要编译的插件后，请重新构建并重启 Pi。避免同时从 npm 和本地目录加载同一插件。

## 配置

全局配置默认保存在 `~/.pi/agent/extensions/<插件名>/config.json`。插件名使用完整目录名，例如 `pi-todos`。可通过 `PI_CODING_AGENT_DIR` 指定其他 agent 目录。支持项目级配置的插件会在受信任项目中读取 `.pi/extensions/<插件名>/config.json`，具体查找和覆盖规则见各插件说明。

新版插件首次读取配置时，会从 Pi 设置中提取 `hashlineEdit` 和 `shellDistill`，并迁移 Todos、Subagents 和 Model Catalog 原来的配置文件。**如果新配置已经存在且有效，即使内容不同，也以新配置为准。** 验证通过后，插件会清理旧文件或对应的字段。提交项目代码前请检查配置文件的变更。回退旧版插件时，可能需要恢复旧格式的配置。

Code Map 读取 Hashline 的行锚点长度。Codex Compaction 已使用统一目录。OpenAI WS 沿用 Pi 的传输设置。File Links 无需配置文件。原先使用独立推理强度插件的用户，请先移除旧插件，再启用 Codex Compaction 的推理强度更新功能。

## 开发

在仓库根目录运行以下命令。

| 命令 | 作用 |
| --- | --- |
| `npm run check -w packages/pi-todos` | 检查单个插件 |
| `npm run check` | 检查根目录工具和全部插件 |
| `npm run prepare` | 更新各插件中的公共配置读取代码，安装依赖时会自动执行 |
| `npm run changeset` | 为[版本更新 PR](.changeset/README.md) 记录变更 |

### 发布

Changesets 通过 PR 提议版本号，合并只更新仓库。维护者在 `main` 的 **Publish** 工作流中手动选择一个包，工作流会验证压缩包、发布到 npm，再创建包标签和 GitHub Release。发布使用 [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)，不需要令牌。首次使用前，在 npmjs.com 上为每个包添加指向本仓库 `publish.yml` 的 trusted publisher 并允许 `npm publish`，同时允许 Actions 创建版本更新 PR。只有已存在的包才能添加 trusted publisher，因此新包需要先手动发布一次。

如果 npm 已经接收了包，而后续步骤失败，不要重新发布该版本，工作流会拒绝 npm 上已有的版本号。先确认 npm 上的版本与该次运行的压缩包一致，再在该次运行的提交上手动补建标签和 Release：`gh release create <plugin>@<version> --target <sha> --title <plugin>@<version> --notes-file <notes>`。说明内容取自 CHANGELOG 中该版本的章节。npm 标签不是 `latest` 时加上 `--latest=false`，预发布版本加上 `--prerelease`。

## 许可证

[MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
