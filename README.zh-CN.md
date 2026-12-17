# Pi 扩展

[English](README.md) · 简体中文

这里有九个可以单独安装的 [Pi](https://github.com/earendil-works/pi) 插件。每个插件独立管理版本、安装说明和更新日志。

插件的命令说明、状态提示、报错和更新日志统一使用英文。每份 README 都提供简体中文译本。

| 插件 | 用途 |
| --- | --- |
| [`pi-hashline-edit`](packages/pi-hashline-edit/README.zh-CN.md) | 通过行锚点校验读写位置，支持跨文件搜索和替换。 |
| [`pi-code-map`](packages/pi-code-map/README.zh-CN.md) | 查看代码大纲、定位符号，按范围读取与 Hashline 兼容的行锚点。 |
| [`pi-shell-distill`](packages/pi-shell-distill/README.zh-CN.md) | 精简重复的命令输出，保留完整原文供查阅。 |
| [`pi-subagents`](packages/pi-subagents/README.zh-CN.md) | 把任务交给并行或后台子代理，按需恢复会话。 |
| [`pi-todos`](packages/pi-todos/README.zh-CN.md) | 在交互面板中管理会话任务、依赖关系和进度。 |
| [`pi-file-links`](packages/pi-file-links/README.zh-CN.md) | 在支持本地链接的终端里点击助手回复中的文件路径。 |
| [`pi-codex-compaction`](packages/pi-codex-compaction/README.zh-CN.md) | 使用 Codex 远程压缩、检查点回放和可选的推理强度更新。 |
| [`pi-openai-ws`](packages/pi-openai-ws/README.zh-CN.md) | 复用 Responses 网关的 WebSocket 连接，必要时切回 SSE。 |
| [`pi-model-catalog`](packages/pi-model-catalog/README.zh-CN.md) | 通过模型目录、继承或端点探测刷新模型选择器。 |

## 安装

以下两个插件已经发布到 npm。选择需要的命令执行，随后在 Pi 中运行 `/reload`。

```sh
pi install npm:@criogaid/pi-hashline-edit
pi install npm:@criogaid/pi-codex-compaction
```

仓库迁移不会触发发版。新版本发布前，npm 安装的仍是采用原有配置格式的版本。要使用未发布的功能，请从本地目录加载。切换安装方式前，用 `pi list` 找到原来的安装来源，再用 `pi remove <原来源>` 移除对应条目。通过旧 Git 地址安装的用户也请按此方式切换。仓库根目录用于开发，安装时请选择具体包名或子目录。

## 本地开发

建议使用 Node.js 24 和 npm 11。在仓库根目录安装依赖、构建插件，然后选择要加载的包。

```sh
npm ci
npm run build
pi install ./packages/pi-code-map
```

只想试用一次时，运行 `pi -e ./packages/pi-code-map`。修改需要编译的插件后，请重新构建并重启 Pi。避免同时从 npm 和本地目录加载同一插件。

| 命令 | 作用 |
| --- | --- |
| `npm run check -w packages/pi-todos` | 检查单个插件 |
| `npm run check` | 检查根目录工具和全部插件 |
| `npm run prepare` | 更新各插件中的公共配置读取代码，安装依赖时会自动执行 |
| `npm run changeset` | 为[版本更新 PR](.changeset/README.md) 记录变更 |

## 配置迁移

全局配置默认保存在 `~/.pi/agent/extensions/<插件名>/config.json`。插件名使用完整目录名，例如 `pi-todos`。可通过 `PI_CODING_AGENT_DIR` 指定其他 agent 目录。支持项目级配置的插件会在受信任项目中读取 `.pi/extensions/<插件名>/config.json`，具体查找和覆盖规则见各插件说明。

新版插件首次读取配置时，会从 Pi 设置中提取 `hashlineEdit` 和 `shellDistill`，并迁移 Todos、Subagent 和 Model Catalog 原来的配置文件。**如果新配置已经存在且有效，即使内容不同，也以新配置为准。** 验证通过后，插件会清理旧文件或对应的字段。提交项目代码前请检查配置文件的变更。回退旧版插件时，可能需要恢复旧格式的配置。

Code Map 读取 Hashline 的行锚点长度。Codex Compaction 已使用统一目录。OpenAI WS 沿用 Pi 的传输设置。File Links 无需配置文件。原先使用独立推理强度插件的用户，请先移除旧插件，再启用 Codex Compaction 的推理强度更新功能。

## 发布和许可

Changesets 通过 PR 提议版本号，合并只更新仓库。维护者在 `main` 的 **Publish** 工作流中手动选择一个包，工作流会验证压缩包、发布到 npm，再创建包标签和 GitHub Release。首次使用前需要配置 npm 发布令牌，允许 Actions 创建版本更新 PR。

[MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
