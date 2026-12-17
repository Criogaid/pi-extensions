# @criogaid/pi-hashline-edit

## 0.17.0

### Minor Changes

- 4859d4e: 统一使用 `extensions/<插件名>/config.json`。插件首次读取时会验证新配置，随后清理旧文件或原设置中的对应字段。新旧配置冲突时，已有的有效新配置优先。Code Map 与 Hashline 共用行锚点长度。

## 0.16.0

带行哈希校验的文件读取、搜索、编辑、替换和写入工具。
