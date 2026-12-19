<div align="center">
  <h1>pi-model-catalog</h1>
  <p>
    <strong>让 <a href="https://github.com/earendil-works/pi">Pi</a> 的模型选择器自动更新。</strong><br />
    从其他提供商、指定网址或服务端点获取聊天模型，离线时继续使用缓存。
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

## 功能

- **自动刷新** — 启动 Pi 或打开 `/model` 时刷新目录，无需手动维护模型列表。
- **继承目录** — 让多个端点共用模型列表，同时保留各自的设置。
- **保留缓存** — 网络请求失败时仍可查看上次成功加载的目录。
- **凭据隔离** — 独立的目录网址不会收到推理服务的凭据。

## 安装

需要 Pi 1.3 或更高版本和 Node.js 22.19 或更高版本。在更旧的 Pi 上，扩展会在加载时报错并说明这一要求。

此插件尚未发布到 npm。使用 Node.js 24 和 npm 11 从源码安装。

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-model-catalog
```

若已有本地仓库，从仓库根目录的 `npm ci` 这一步开始。安装后重启 Pi。

## 快速开始

假设你已经在 Pi 的 `models.json` 中配置了名为 `gateway` 的 OpenAI 兼容提供商，且该服务支持 `/models`。在 `~/.pi/agent/extensions/pi-model-catalog/config.json` 写入以下内容，把 `gateway` 换成实际的提供商 ID。

```json
{
  "providers": {
    "gateway": {}
  }
}
```

运行 `/reload`，再打开 `/model`。Pi 会先显示已有目录，刷新成功后再显示从端点获取的聊天模型。

## 使用方法

### 选择目录来源

Pi 按下列顺序为每个提供商选择第一个适用的来源。

1. `inherit` 继承另一个提供商应用 Pi 配置后的聊天模型列表。
2. `catalogUrl` 从指定的完整网址读取目录。
3. 两项都省略时，插件按提供商的 API 探测模型列表端点。

选中的来源失败时，通过 Pi 的刷新结果报告错误并保留已有目录，不会切换到低优先级来源。

### 未知模型

只有 ID 的条目优先使用目标提供商或 Pi 已知同名模型的元数据。找不到同名模型时，使用 [UNKNOWN_MODEL_DEFAULTS](src/pi/catalog.ts) 中的默认值：128,000 上下文、16,384 最大输出、纯文本、不启用推理、价格记为零。价格为零表示没有价格数据。需要其他能力或限制时，沿用 Pi 的 `modelOverrides` 设置。

## 配置

只有列在 `providers` 中的提供商会同步。未配置时插件不执行任何操作，项目级配置不生效。

| 作用域 | 路径                                                  |
| ------ | ----------------------------------------------------- |
| 用户   | `~/.pi/agent/extensions/pi-model-catalog/config.json` |

如果设置了 `PI_CODING_AGENT_DIR`，用它代替 `~/.pi/agent`。以下示例展示三种来源。请替换示例 ID 和网址，删除不需要的条目。

```json
{
  "providers": {
    "mirror": { "inherit": "upstream" },
    "catalog-service": { "catalogUrl": "https://catalog.example/models.json" },
    "discovered-service": {}
  }
}
```

| 选项                        | 类型   | 默认值 | 说明                                       |
| --------------------------- | ------ | ------ | ------------------------------------------ |
| `providers`                 | object | 必填   | 从目标提供商 ID 到目录来源的映射。         |
| `providers.<id>.inherit`    | string | 未设置 | 作为来源的提供商 ID，优先于 `catalogUrl`。 |
| `providers.<id>.catalogUrl` | string | 未设置 | 不含用户名和密码的完整 HTTP(S) 网址。      |

目标提供商仍需按 Pi 的常规方式在 `models.json` 配置推理端点和 API，凭据沿用 Pi 原有配置。模型列表由扩展自动获取，不要求填写 `models`。修改扩展配置后重启 Pi 或执行 `/reload`。

升级时会自动迁移 `~/.pi/agent/model-catalog.json`。同一范围内已有的有效新配置优先，验证通过后才会自动清理旧配置。

## 工作原理

插件在会话启动时接入 Pi 的模型注册表，负责获取并校验目录。Pi 负责刷新时机、认证、缓存和推理请求。插件不添加模型运行时、工具、命令或定时器。

端点探测为 OpenAI 兼容 API 在 base URL 下追加 `/models`，为 `anthropic-messages` 追加 `/v1/models`。探测使用目标提供商的认证和请求头。独立 `catalogUrl` 不发送推理凭据。请求不跟随重定向，超时 10 秒。

URL 和探测目录通过 Pi 的 `refreshModels` 和 `publish` 接口保存在 `models-store.json`。启动时先恢复缓存，再由 Pi 的联网刷新获取新目录。离线模式不请求目录。关闭或切换 RPC 会话时，插件会取消原会话在启动时发起的后台刷新。继承使用来源缓存，并忽略目标以前的 URL 缓存，避免旧目录覆盖继承结果。

详见[目录格式、继承和刷新流程](docs/catalogs.zh-CN.md)。

## 使用限制

- Pi 1.3 的独立 `--list-models` 命令在 `session_start` 前执行，因此不会包含本扩展的目录。正常会话中的 `/model` 和 RPC 模型列表不受此限制。
- 没有额外的定时刷新。目录声明模型存在，不代表目标推理服务已经支持该模型。

## 开发

在仓库根目录运行以下命令。Pi 提供 `pi-ai`、`pi-coding-agent` 和 `typebox`，npm 安装迁移配置所需的 `proper-lockfile`。

```sh
npm run check -w packages/pi-model-catalog
```

测试使用临时 Pi 配置、本地 HTTP 服务和真实 Pi SDK/CLI，覆盖自动刷新、来源优先级、认证隔离、元数据校验、缓存恢复、失败保留、模型覆盖、非聊天操作及原生重试。测试不调用真实远端聊天模型。

## 许可证

[MIT 许可证](LICENSE)
