# @criogaid/pi-model-catalog

## 0.2.0

### Minor Changes

- 4859d4e: 统一使用 `extensions/<插件名>/config.json`。插件首次读取时会验证新配置，随后清理旧文件或原设置中的对应字段。新旧配置冲突时，已有的有效新配置优先。Code Map 与 Hashline 共用行锚点长度。

## 0.1.0

通过继承、目录地址或端点探测加载聊天模型。
