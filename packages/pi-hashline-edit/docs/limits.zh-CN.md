# Hashline 的输出与写入限制

[English](limits.md) · 简体中文

## 输出预算

Hashline 根据模型声明的上下文窗口大小估算输出上限。每个 token 按一字节计算，最多计入 4 MiB。带锚点的 `read` 正文分到四分之一，`grep` 的搜索结果分到八分之一，两者的上限都至少为 512 字节。计算时不考虑当前对话还剩多少空间。

| 上下文窗口 | 读取 | 搜索 |
| --- | ---: | ---: |
| 384,000 token | 93.8 KiB | 46.9 KiB |
| 未知 | 64 KiB | 50 KiB |

[`read.maxKiB`](../README.zh-CN.md#配置) 可以覆盖读取上限。如果一页没读完，下次把 `nextOffset` 的值填入 `offset`。遇到超长行时可能需要调高上限。详见[预算定义](../src/pi/budgets.ts)。

## 搜索范围

搜索目录时会遵守忽略规则，但被正向 glob 模式选中的文件和目录除外。即使指定了父目录，搜索也会跳过其中的 `.git` 和链接目录。要搜索被忽略的文件或跳过的目录，请把它本身的路径写入 `path`。含 NUL 字节的文件会被跳过。遇到无效 UTF-8 时，只显示不带锚点的预览。

扩大搜索范围之前，先看 [`grep` 结果](../README.zh-CN.md#grep) 中的以下字段。

- `missing` 列出找不到的路径，`omittedMissing` 表示省略了多少项。`invalidUtf8` 和 `diagnostics` 提示输入或搜索过程中遇到的问题。
- `matchLimit` 表示匹配行数已达上限。`scanLimit` 表示只搜索了部分范围。缩小 `path` 或 `glob` 的范围可以补查遗漏的部分。
- `outputLimit` 和 `linePreviewLimit` 表示输出有截断。可以减少上下文行数，或直接读取相关行。
- `literalPipe` 提醒你，按字面搜索时 `|` 只匹配竖线本身。要查两个名字中的任意一个，写成 `"pattern": ["foo", "bar"]`。

搜索允许单行最多包含 64 × 1024² 个 UTF-16 码元，最多同时运行四个工作线程，每个线程的老生代堆上限为 512 MiB（`src/pi/grep-search.ts`）。退回到扫描整个范围时，累计达到 256 MiB 就停止向队列添加文件（`grep-candidates.ts`）。ripgrep 的单条记录上限为 16 MiB（`rg-process.ts`）。

## 写入结果

`publication` 说明这次写入是否生效。`freshness` 说明随后检查时文件的状态，可能为 `unchanged`、`changed`、`missing` 或 `unknown`。检查失败时还可能给出 `freshnessError`。无法确定文件当前内容时，重新读取后再改。

`then_run.status` 可能为 `succeeded`、`failed`、`timeout`、`cancelled` 或 `skipped`。跳过的命令没有启动，取消的命令可能已经执行过。重试前先检查命令是否产生了副作用。仓库中的 `src/pi/report-schema.ts` 定义了脚本返回值，`src/pi/edit-tool.ts` 规定了每次最多 64 步。

锚点过期后的处理示例见[找回移动过的行](../README.zh-CN.md#找回移动过的行)。
