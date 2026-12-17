# Hashline 的输出与写入限制

[English](limits.md) · 简体中文

下文介绍的直调和 CodeMode 输出格式尚未发布。

## 输出预算

Hashline 根据模型声明的上下文窗口大小估算输出上限。每个 token 按一字节计算，最多计入 4 MiB。带锚点的 `read` 正文分到四分之一，`grep` 的搜索结果分到八分之一，两者的上限都至少为 512 字节。计算时不考虑当前对话还剩多少空间。

| 上下文窗口 | 读取 | 搜索 |
| --- | ---: | ---: |
| 384,000 token | 93.8 KiB | 46.9 KiB |
| 未知 | 64 KiB | 50 KiB |

[`read.maxKiB`](../README.zh-CN.md#配置) 可以覆盖读取上限，详见[预算定义](../src/pi/budgets.ts)。模型直调和 CodeMode 使用同一份源数据，各自按 UTF-8 字节数计算输出预算。脚本可能拿到更多完整记录，但仍受输入、文件大小和扫描上限约束。续读位置和截断情况以各自收到的结果为准。

## 分页读取与超长行

**模型直调**时，用纯文本模式读取三行文件的前两行，结果如下。

```text
[read 1-2/3 nextOffset=3]
One
Two
```

从中间读到文件末尾时，说明行仍会标明范围和总行数。只有后面还有内容时才给出 `nextOffset`。读满指定的 `limit` 可以正常分页，触及字节上限时才标出 `outputLimit`。提示都放在首行，避免把文件末行误当成提示。

空文件只显示 `[read 0 lines]`。只有一个空行时，显示 `[read 1-1/1 whitespace only]`，后面保留换行。整页都是空白、正文恰好是占位符 `(no tool output)`、开头像说明行或错误回执（包括首字段为 `"error"` 的 JSON）时，也会加说明行。判断时跳过开头的空白和 BOM，显示正文时原样保留。只有最外层的说明行来自 Hashline。

**CodeMode** 读取由 Hashline 处理的 UTF-8 文本时，`anchors: false` 会保留 BOM、空行、混合的 CRLF 和 LF、单独的 CR，文件末尾有没有换行也保持原样。把各页的 `text` 依次拼接即可，无需添加分隔符。含 NUL 的文件由 Pi 内置工具读取，可能夹带分页提示，不能这样拼接带有 `nativeRead: true` 的结果。

使用 `anchors: true` 时，每个 `[anchor, content]` 只去掉行尾换行符，行内字符原样保留。空文件分别返回 `{ text: "" }` 或 `{ lines: [] }`。

- 把 `nextOffset` 填入下一次的 `offset`。它是第一条尚未返回的行号，从 1 开始。各页都没有 `revision`，只有文件在读取期间保持不变，拼接结果才可靠。
- 脚本结果因字节预算截断时会带上 `truncated: true`，仅达到 `limit` 时不会。
- 如果连第一行都放不下，两种格式都会标出 `lineTooLong`，省略 `nextOffset`。可以尝试调高读取上限，跳过这行再读会丢失内容。

## 搜索范围

搜索目录时会遵守忽略规则，但被正向 glob 模式选中的文件和目录除外。即使指定了父目录，搜索也会跳过其中的 `.git` 和链接目录。要搜索被忽略的文件或跳过的目录，请把它本身的路径写入 `path`。含 NUL 字节的文件会被跳过。遇到无效 UTF-8 时，只显示不带锚点的预览。

用 `anchors: true` 和 `context: 1` 直接调用 [`grep`](../README.zh-CN.md#grep) 搜索 `Button`，可以看到命中行和上下各一行。

```text
View.xaml · 1 match
1#38MM¦<Grid>
2#KYKZ§  <Button Content="Save" />
3#6G81¦</Grid>
```

同一次搜索在 CodeMode 中返回以下数据。可以把 `files[0].lines[1][0]` 直接传给 `edit`。

```json
{
  "files": [{
    "path": "View.xaml",
    "lines": [
      ["1#38MM", "<Grid>"],
      ["2#KYKZ", "  <Button Content=\"Save\" />"],
      ["3#6G81", "</Grid>"]
    ],
    "matchIndices": [1]
  }]
}
```

每个文件的行按源码顺序排列，每行只出现一次。命中行与上下文重叠时按命中行处理。每行是 `[anchor, content]` 或 `[line, content]`，数字行号从 1 开始。两个索引数组都指向该文件实际返回的行，从 0 开始计数。

- `matchIndices` 列出命中行的索引。省略时表示每行都命中，空数组表示本次只返回了上下文。
- `previewIndices` 标出被截短的行。即使请求了锚点，预览也只给数字行号，不带哈希。替换整行前先读全这一行。

模型直调时，结果会说明触及了哪些限制。CodeMode 结果完整时，从数组统计命中行数和文件数。结果不完整时，`matchedLines` 和 `matchedFiles` 只统计已知命中。仅有行预览被截短时，不会额外返回这两个计数。

- `missing` 列出找不到的路径，`omittedMissing` 表示省略了多少项。`invalidUtf8` 和 `diagnostics` 提示输入或搜索过程中遇到的问题。
- `matchLimit` 表示命中行数上限，`scanLimit` 表示扫描字节上限，值为整数。两者都无法说明未扫描范围内有没有命中。缩小 `path` 或 `glob` 的范围可以补查遗漏的部分。
- `truncated: true` 表示输出预算不足，部分记录未返回。调高 `limit` 无法增加字节预算，可以减少上下文或缩小搜索范围。
- `literalPipe` 提醒你，按字面搜索时 `|` 只匹配竖线本身。要查两个名字中的任意一个，写成 `"pattern": ["foo", "bar"]`。

搜索允许单行最多包含 64 × 1024² 个 UTF-16 码元，最多同时运行四个工作线程，每个线程的老生代堆上限为 512 MiB（`src/pi/grep-search.ts`）。退回到扫描整个范围时，累计达到 256 MiB 就停止向队列添加文件（`grep-candidates.ts`）。ripgrep 的单条记录上限为 16 MiB（`rg-process.ts`）。

## 写入结果

模型直调时，第一块是紧凑的 JSON 回执。失败回执以 `error` 开头，包含错误消息和已知的写入状态。只有命令输出了文本或附件时，才会出现 `Command output:` 标签。下例中，命令自己打印了一段 JSON，随后以退出码 7 结束。文件已经写入成功。

```text
{"publication":"PUBLISHED","then_run":{"status":"failed"}}
Command output:
{"publication":"NOT_PUBLISHED"}

Command exited with code 7
```

即使 Hashline 在写入后报错，也要先看 `publication`。

- `PUBLISHED` 表示已确认写入，不要重复写入。后续命令仍可能修改或删除文件。
- `NOT_PUBLISHED` 可能只是内容相同，无需写入。查看 `error` 判断调用是否失败。
- 如果是 `UNKNOWN` 或没有可信结果，先读回文件核实。只有改动确实缺失时才考虑重试。

`freshness` 说明随后检查时文件的状态，可能为 `unchanged`、`changed`、`missing` 或 `unknown`。检查失败时还可能给出 `freshnessError`。

单独查看 `then_run.status`（`succeeded`、`failed`、`timeout`、`cancelled` 或 `skipped`）以及 Bash 返回的输出和退出信息。非零退出码本身不会触发顶层 `error`。跳过的命令没有启动，取消的命令可能已经执行过。重试前先检查命令是否产生了副作用。

## 锚点失配后的处理

遇到 `ANCHOR_MISMATCH` 时，用 `field`、`action` 和 `cited` 找到 `failures` 每一项对应的原操作。模型直调时可能看到带锚点的行和 `next` 提示。CodeMode 的恢复字段保留原始字符，包括单独的 CR。

- `shifted` 给出候选锚点 `candidate`，能提供完整行时还会给出原始行内容 `content`。遇到 `ambiguous` 时，先比较 `candidates` 里的多个候选。
- `unresolved` 时，能读到的当前行用 `observed` 表示，格式为 `[anchor, content]`。`notShown` 说明为什么缺少行内容或当前行。
- `candidateNeighborhoods` 是数组，每组的结构为 `{ lines: string, rows: [string, string][] }`。`lines` 标明行号范围，如 `"2-4"`。`rows` 里每一项都是完整的 `[anchor, content]`。

查看 `omittedFailures`、`omittedCandidates` 和 `omittedNeighborhoodRows`，了解省略了多少项。重试前先[确认目标行](../README.zh-CN.md#找回移动过的行)，拿不准就重新读取。
