# @criogaid/pi-model-catalog

[English](README.md) · 简体中文

通用的 Pi 聊天模型目录扩展。模型目录跟随 Pi 的启动和模型选择器自动刷新，联网失败时继续使用缓存，离线启动时恢复上次成功的目录。无需执行同步命令，也不需要手动把目录写入 `models.json`。

扩展在会话启动时接入当前 Pi 的模型注册表。目录获取和校验由扩展完成，刷新时序、认证、缓存发布和请求由 Pi 管理。不创建额外的模型运行时，不注册工具、命令或定时器。

## 安装

发布到 npm 后可用以下命令安装。发布前请使用下方的本地安装方式。

```sh
pi install npm:@criogaid/pi-model-catalog
```

本地开发时，在 [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) 仓库根目录运行以下命令。

```sh
npm ci && npm run build
pi install ./packages/pi-model-catalog
```

需要 Node.js 22.19+ 和 Pi 1.3 或更新版本。使用 Pi 提供的 `pi-ai`、`pi-coding-agent` 和 `typebox`，无需安装额外的生产依赖。

## 配置与使用

用户配置文件为 `~/.pi/agent/extensions/pi-model-catalog/config.json`。设置了 `PI_CODING_AGENT_DIR` 时，用它替换路径中的 `~/.pi/agent`。仅支持用户配置。配置项直接写在 JSON 根对象中。

升级时会自动迁移`~/.pi/agent/model-catalog.json`。同一范围内已有的有效新配置优先，验证通过后才会自动清理旧配置。

仅配置中列出的提供商会启用同步。没有配置时不执行任何操作。

```json
{
  "providers": {
    "mirror": { "inherit": "upstream" },
    "catalog-service": { "catalogUrl": "https://catalog.example/models.json" },
    "discovered-service": {}
  }
}
```

目标提供商仍需按 Pi 的常规方式在 `models.json` 配置推理端点和 API，凭据沿用 Pi 原有配置。模型列表由扩展自动获取，不要求填写 `models`。修改扩展配置后重启 Pi 或执行 `/reload`。

## 目录来源

每个启用的提供商按以下优先级选择来源：

1. `inherit`：继承另一个提供商应用 Pi 配置后的聊天目录。
2. `catalogUrl`：请求配置的完整目录 URL。
3. 两者都未配置：按提供商 API 探测模型列表接口。

选中的来源失败时，通过 Pi 的刷新结果报告错误并保留已有目录，不会切换到低优先级来源。

继承读取当前会话的模型注册表，支持内置提供商、`models.json` 中定义的提供商及其他扩展已注册的提供商。来源也在本扩展配置中时，沿继承链解析；循环继承会被拒绝。继承包含来源的 `modelOverrides`，目标自己的覆盖项仍由 Pi 最后应用。

目录 URL 接受模型数组、`{ "models": [...] }` 或 OpenAI 风格的 `{ "data": [...] }`。只同步聊天模型，跳过明确标为 `image` 或 `classifier` 的条目。`type: "model"` 表示模型对象，`display_name` 可作为显示名称。

远端元数据使用 Pi 的校验定义，包括思考等级映射、兼容选项、采样参数、输入限制和价格等字段。Pi 的模块加载兼容及配置预处理函数复用集中在 `src/host.ts`。目录中携带的 `provider`、`baseUrl` 和请求头不会改变目标的路由或凭据。

端点探测为 OpenAI 兼容 API 在 base URL 下追加 `/models`，为 `anthropic-messages` 追加 `/v1/models`。探测使用目标提供商的认证和请求头；独立 `catalogUrl` 不发送推理凭据。请求不跟随重定向，超时 10 秒。

## Pi 配置与缓存

扩展只调整聊天目录及其刷新方法，不改写 `models.json`。文件中的注释、格式、端点、凭据和 `modelOverrides` 继续由 Pi 自己读取。原有非聊天模型、推理操作、可用性过滤和认证保持不变；自动重试也由 Pi 的设置和错误分类决定。

URL 和探测目录通过 Pi 的 `refreshModels` 和 `publish` 接口保存在 `models-store.json`。启动时先恢复缓存，再由 Pi 的联网刷新获取新目录；离线模式不请求目录。继承使用来源缓存，并忽略目标以前的 URL 缓存，避免旧目录覆盖继承结果。

启动时，扩展按继承顺序注册提供商，再对注册成功的提供商执行离线刷新。准备失败的提供商保留原有目录，Pi 在这次启动的扩展错误中报告该提供商及原因。同一模型注册表之后再次收到启动事件时会沿用这次注册结果。

正常交互会话在启动及打开 `/model` 时参与 Pi 的目录刷新；RPC 会话由 Pi 的启动流程刷新。使用 SDK 的调用者按 Pi 的常规方式绑定扩展、调用 registry/runtime 的 `refresh`。刷新会先展示已有目录，再异步更新，不保证每次打开选择器前都已完成网络请求。

Pi 1.3 的独立 `--list-models` 命令在 `session_start` 前执行，因此不会包含本扩展的目录；正常会话中的 `/model` 和 RPC 模型列表不受此限制。

没有额外的定时刷新。目录声明模型存在，不代表目标推理服务已经支持该模型。

## 未知模型

只有 ID 的条目优先使用目标提供商或 Pi 已知同名模型的元数据。找不到同名模型时，使用 [UNKNOWN_MODEL_DEFAULTS](src/catalog.ts) 中的默认值：128,000 上下文、16,384 最大输出、纯文本、不启用推理、价格记为零。价格为零表示没有价格数据。需要其他能力或限制时，沿用 Pi 的 `modelOverrides` 设置。

## 开发

```sh
# 在包目录运行
npm run check
```

测试使用临时 Pi 配置、本地 HTTP 服务和真实 Pi SDK/CLI，覆盖自动刷新、来源优先级、认证隔离、元数据校验、缓存恢复、失败保留、模型覆盖、非聊天操作及原生重试。测试不调用真实远端聊天模型。
