---
"@criogaid/pi-codex-compaction": minor
---

新增持续推理，更新远程压缩和思考等级切换。

- 使用 `openai-responses` 默认端点时，V2 跟随 Pi 的传输设置，支持通过同一条 WebSocket 连接增量压缩。自定义压缩端点和 `openai-codex-responses` 继续使用 SSE。
- README 提供英文和简体中文两个版本，均随 npm 包发布。
- 源码中的相对导入直接指向 `.ts` 文件，减少 Pi 启动和重载插件时查找不存在的文件所花的时间。
- 新增会话命令 `/persistent`，可在 `openai-responses` 的 `gpt-6.3-astra` 上切换持续推理。Pi 原生页脚在思考等级的位置显示模式和倒计时。关闭后恢复 Pi 当前的等级。
- `/persistent` 开启时按模型的 `baseUrl` 选择协议。与 `https://api.openai.com` 同源的地址使用公开 Responses 协议，由服务端管理时钟和期限。其他地址默认使用 Codex 协议。可在 `models.json` 的模型或 `modelOverrides` 条目中设置 `compat.persistentReasoning.protocol` 为 `"responses"` 或 `"codex"`。切换 SSE 和 WebSocket 保留持续模式和历史记录。
- Codex 协议使用本地 UTC 时间提醒、可中断的 `clock.sleep` 和 `clock.curr_time`。同一任务每满 12 小时，在下次推理时刷新本地 24 小时预算。
- 思考等级改写直接读取 Pi 的更新，普通对话、V2 重试和检查点回放保留各自窗口的初始等级。切换 Codex 持续模式保留已有输入前缀，支持 WebSocket 续接的服务商可以只发送新增内容。
- 修复其他扩展补入任务后，切换 `/persistent` 或加载工具时会把后续系统更新移到请求开头的问题。重载后重新开启持续模式时，历史中的本地时钟声明也保持一致。
- V2 默认请求省略工具列表回显、逐项用量归属、增量序号和初始推理密文。可复用 WebSocket 的普通请求与 V2 使用相同的功能头和精简头，保留模型与认证配置显式设置的精简头。
- 手动压缩和需要重试当前对话的溢出恢复使用 Pi 配置的全部 `retry.provider.maxRetries` 次重试。其他自动压缩仍最多额外重试 2 次。未配置时默认额外重试 2 次，设为 0 时不重试。
- V2 压缩在 GPT-5、GPT-5.1、GPT-5.2（不含 GPT-5.2-Codex）和 GPT-5.4-Nano 系列上省略普通对话的 JSON Schema，避免用最终答案的格式限制摘要。其他文本设置和普通对话保持原样。
- `openai-codex-responses` 等待 V2 响应头时，适配器计时器产生的 `DOMException` `TimeoutError` 可在剩余重试额度内重发。标准 `openai-responses` 的 SDK 响应头超时产生 `AbortError`，该错误不重试。两种适配器的响应体读取与响应头等待共用网络错误分类，取消压缩仍会立即停止。
- 同一次思考等级切换的更新随助手回复移入历史时，V2 只发送该次切换的一条更新，并继续复用普通请求的前缀、缓存键和请求参数。尾部归属有歧义时使用 Pi 当次序列化。
- 开启思考等级改写时，Pi 1.7.0 的 Codex Responses 普通请求和 V2 请求保留 Pi 的初始等级与历史中的等级变化。
- 前置请求钩子追加用户项导致来源无法对应时，V2 重建历史，避免把隐藏消息写进检查点明文。
- V2 关闭或不可用时，如果文字压缩会丢掉上一个 V2 检查点的加密历史，Pi 会先提示，并说明用 `/tree` 回到压缩前。
