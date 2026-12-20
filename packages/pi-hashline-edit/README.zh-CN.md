<div align="center">
  <h1>pi-hashline-edit</h1>
  <p>
    <strong>在 <a href="https://github.com/earendil-works/pi">Pi</a> 里改指定的行，即使内容重复也能准确定位。</strong><br />
    Pi 用行号和一小段哈希值标明位置，Hashline 在写入前逐一核对。
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@criogaid/pi-hashline-edit"><img src="https://img.shields.io/npm/v/@criogaid/pi-hashline-edit" alt="npm version" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-hashline-edit"><img src="https://img.shields.io/npm/dm/@criogaid/pi-hashline-edit" alt="npm downloads" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

## 功能

- **按锚点编辑** — Pi 内置的 `edit` 要靠模型复述旧文本来定位。换用 `LINE#HASH` 后，模型无需照抄空格和重复片段。
- **整批校验** — 只要有一个锚点过期，整批修改就不会写入。报告会帮你找出那一行移到了哪里。
- **保留文件格式** — 编辑时保留 BOM、换行符和所有未改动的字节。写入是原子操作，报告会说明改动是否已写入磁盘。
- **搜索和替换** — 两个工具都支持字面文本和 JavaScript 正则表达式，由 ripgrep 筛选候选文件。
- **改完就检查** — 同一次调用里就能运行 `npm test` 等命令，单独查看检查结果。
- **按需控制输出量** — 根据模型的上下文窗口大小调整读取和搜索结果的长度。

## 安装

需要 Pi 1.5.0 或更高版本，只支持本地文件。Pi 版本过低时，扩展会停止加载并提示所需版本。使用远程或自定义存储时，将 [`enabled`](#配置) 设为 `false` 后重新加载 Pi，即可恢复内置工具。

```sh
pi install npm:@criogaid/pi-hashline-edit
```

npm 上的 0.16.0 版使用 `settings.json`。当前源码版新增了独立配置文件，能自动迁移旧设置。下文介绍的工具直调输出和 CodeMode 返回值尚未发布。

<details>
<summary>从源码安装</summary>

使用 Node.js 24 和 npm 11。扩展本身可在 Node.js 22.19 或更新版本上运行。

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-hashline-edit
```

</details>

## 快速开始

假设项目里的 `greet.ts` 包含下文的函数，可以在 Pi 里试试这条提示。

> 读取 `greet.ts`，带上行锚点。让问候语里带上对方的名字，其他地方保持原样。

Pi 终端会显示修改前后的差异。只有 `return` 那一行变了，原来的 `"hello"` 后面加上了传入的名字。

## 使用方法

### 只改其中一处

模型用 `{"path":"greet.ts","anchors":true}` 直接调用 `read` 时，会看到下面的文本。如果只知道一段文本，也可以用 `grep` 搜索，传入 `anchors: true` 就能拿到锚点。

```text
greet.ts · 3 lines
1#EV5B§export function greet(name: string) {
2#GFYR§  return "hello";
3#FNSZ§}
```

把 `§` 前面的部分复制到 `edit` 的操作里。只需给出新的一行，记得保留缩进。

```json
{
  "path": "greet.ts",
  "steps": [{ "action": "replace", "anchor": "2#GFYR", "lines": ["  return `hello, ${name}`;"] }]
}
```

只有第 2 行仍与 `GFYR` 匹配时才会写入。成功后模型收到 `{"publication":"PUBLISHED"}`。下次修改前要重新获取锚点。只有用 `edit` 修改时，第一处改动上方的旧锚点才仍然有效。

### 找回移动过的行

读取之后、编辑之前，如果有人在文件开头插入一行，Hashline 就会拒绝写入。下面节选了模型直调时看到的回执，换行方便阅读。

```json
{
  "error": "ANCHOR_MISMATCH",
  "publication": "NOT_PUBLISHED",
  "failures": [{ "cited": "2#GFYR", "result": "shifted", "candidate": "3#CTW7", "content": "  return \"hello\";" }],
  "next": "Confirm a candidate or observed anchor is the intended target before reusing it. Otherwise use read or grep with anchors: true."
}
```

先确认 `3#CTW7` 指向要改的那条 `return` 语句，再重新提交。Hashline 会再次校验新锚点。拿不准时，带上锚点重新读取或搜索。脚本返回的字段见[锚点失配后的处理](docs/limits.zh-CN.md#锚点失配后的处理)。

参数出错时，回执会指出字段并给出修改建议 `fix`。模型直调时，有 `next` 就按提示操作。写入报错后，重试前先看 `publication`。如果是 `UNKNOWN` 或没拿到结果，先读回文件核实。

### 在整个文件里改名并运行检查

同一段文本出现多次，或者只想改长行的一部分时，可以用 `replace`。下面的调用会替换 `src/foo.ts` 中所有字面匹配的名字，然后运行测试。

```json
{
  "path": "src/foo.ts",
  "replacements": [{ "find": "oldName", "literal": true, "replace": "newName" }],
  "then_run": { "command": "npm test", "timeout": 60 }
}
```

启用 Action Fusion 后，`edit`、`replace` 或 `write` 成功时会通过当前会话的 Bash 工具运行 `then_run`，审批和钩子照常生效。检查失败不会回滚写入。要新建文件或完整覆盖文件，请用 `write`。

### 在 CodeMode 中查找锚点

直接使用 `page.lines` 里的 `[anchor, content]`。下面的脚本在 `greet.ts` 的当前页查找 `return` 语句，只把锚点和可用的续读行号发回给模型。

```js
try {
  const page = await tools.read({ path: "greet.ts", anchors: true })
  if (page.error) return { error: page.error, message: page.message }
  if (!page.lines) return "No editable text"
  if (page.lineTooLong) return "Line exceeds the read budget"
  const anchors = page.lines.filter(([, line]) => line.includes("return ")).map(([anchor]) => anchor)
  return { anchors, nextOffset: page.nextOffset }
} catch (error) {
  return { rejected: String(error) }
}
```

**脚本要处理两种失败。** 参数校验失败或权限被拒绝时，Pi 可能在执行前就拒绝 Promise。Hashline 能处理的失败会作为结果返回，对象顶层有错误码 `error`、`message` 和可用的恢复信息。即使整批 Promise 都正常返回，也要逐项检查 `error`。成功时没有 `ok` 字段。

在 CodeMode 中用 `await api("edit")` 查询工具的返回类型，包括它可能报告的错误码和恢复字段。文件操作返回顶层 `error` 时，若有 `then_run`，其中只包含命令状态。文件操作成功时，即使命令失败，也可以拿到 Bash 的执行结果。

## 工具参考

Hashline 接管 Pi 的 `read`、`grep`、`edit` 和 `write`，另加 `replace`。路径支持相对路径、绝对路径、`~`、`@` 前缀和 `file://` URL。Windows 还支持 `/c/...` 形式的盘符路径。`anchors` 和 `literal` 只接受 JSON 布尔值。

直调时，模型看到的是 `content` 中的文本或图片。所有结果的结构都一样：先是正文，例如文件行或匹配行；报告中有正文没体现的信息时，再接一行 JSON 报告。写入工具把报告放在最前面，失败时只有报告。失败时带有 `isError: true` 标记。`next` 只给模型提供操作提示，终端卡片会把它显示成暗色的 `model next:`。CodeMode 脚本拿到结构化数据，不会再附一份展示文本。只有脚本通过 `return` 或 `text()` 发回的内容才会交给模型。

### `read`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `path` | string | 是 | 要读取的文件。 |
| `anchors` | boolean | 是 | `true` 返回带编辑锚点的行，`false` 返回纯文本。 |
| `offset` | integer | 否 | 起始行号，从 1 开始，默认 1。 |
| `limit` | integer | 否 | 最多读取多少行，取正整数。默认用 `read.defaultLimit`（2,000）。 |

**模型直调**时，带锚点的结果有路径标题和 `LINE#HASH§` 行前缀。纯文本通常只显示正文，CRLF 显示为 LF，单独的 CR 显示为 `␍`。只读了一部分、正文为空或全是空白、开头像工具消息时，正文前会加一行 `[read …]` 说明。

**CodeMode** 在带锚点时返回 `{ lines: [[anchor, content], …] }`，行内容不含行尾换行符。纯文本返回 `{ text }`，保留原始换行符。有 `nextOffset` 时从该行继续读。详见[分页读取与超长行](docs/limits.zh-CN.md#分页读取与超长行)。

图片和含 NUL 字节的文件交给 Pi 内置工具读取。图片以附件形式显示，脚本收到 `{ type: "image", data, mimeType, note }`。内置工具返回文本时，脚本收到 `{ text, nativeRead: true }`，即使请求了锚点也一样。

### `grep`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `pattern` | string[] | 是 | 至少一个非空模式。任一模式匹配就选中该行。按字面搜索时 `\|` 只是普通字符，多个候选词要分开写。 |
| `literal` | boolean | 是 | `true` 按字面搜索，`false` 使用 JavaScript 正则表达式。 |
| `anchors` | boolean | 是 | `true` 为完整且有效的 UTF-8 行添加锚点。`false` 或只返回预览时用数字行号。 |
| `path` | string[] | 否 | 一个或多个已有文件或目录，默认为当前工作目录。不展开通配符。 |
| `glob` | string[] | 否 | 按顺序应用的一个或多个文件名模式，例如 `["*.ts","!**/*.test.ts"]`。 |
| `ignoreCase` | boolean | 否 | 省略时，只有所有模式都能分析且都不含大写字母，才忽略大小写。 |
| `context` | integer | 否 | 每处匹配前后各返回 0–20 行，默认 0。 |
| `limit` | integer | 否 | 所有文件合计最多匹配多少行，取正整数，默认 100。 |

搜索目录时遵守忽略规则，但正向 glob 模式匹配的路径除外。搜索会跳过 `.git` 和链接目录，要搜这些路径，请在 `path` 中直接指定。含 NUL 字节的文件会被跳过，无效 UTF-8 内容只显示普通预览。

**模型直调**时，结果按文件分组。匹配行的行号或锚点后面是 `§`，上下文行用 `¦`。预览行标明是预览，只给数字行号。搜索完整结束、没有命中也没有诊断信息时，只显示 `0 matches`。

**CodeMode** 返回 `{ files: [{ path, lines, matchIndices?, previewIndices? }] }`，没有命中时返回 `{ files: [] }`。用[文件内的索引和搜索诊断](docs/limits.zh-CN.md#搜索范围)区分匹配行、上下文、预览和不完整的结果。

### `edit`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `path` | string | 是 | 已有文件。 |
| `steps` | object[] | 是 | 基于同一份快照的 1–64 个操作。 |
| `steps[].action` | string | 是 | `replace`、`delete`、`insert_before`、`insert_after`、`prepend` 或 `append`。 |
| `steps[].anchor` | string | 除 `prepend` 和 `append` 外必填 | 从带锚点的结果或已核实的诊断信息中复制 `LINE#HASH`。 |
| `steps[].end` | string | 否 | `replace` 或 `delete` 的结束锚点，包含这一行。只改一行时省略。 |
| `steps[].lines` | string[] | 除 `delete` 外必填 | 至少一行。每项可以包含独立的 CR，包括行尾的 CR。不能包含 LF 或 CRLF。空行写成 `[""]`。 |

用不到的字段可以省略或设为 `null`。修改范围不能重叠。插入时保留锚点所在行。在第 N 行后插入和在第 N+1 行前插入指向同一个位置，同一位置的所有新行要合成一步。如果插入位置恰好是替换或删除范围的起点，新行排在该范围之前。

请从原始 `[anchor, content]` 行生成编辑内容。直调读取、搜索和锚点诊断把 CR 显示为 `␍` 时会给出提示，文件中也可能有字面字符 `␍`。自行拆分原始文件文本时，用 `/\r?\n/` 匹配换行，并单独处理文件末尾的换行符。仅按 `"\n"` 拆分 Windows 文本会在写回时多出 CR。

### `replace`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `path` | string | 是 | 已有文件。 |
| `replacements` | object[] | 是 | 至少一条规则。所有规则都匹配原文，新增内容不会再次参与匹配。 |
| `replacements[].find` | string | 是 | 非空文本或 JavaScript 正则表达式。文件里的 CRLF 按 LF 读取。 |
| `replacements[].literal` | boolean | 是 | `true` 时标点和替换文本里的美元符号都按字面处理。`false` 启用正则，可用 `$1`、`$<name>` 和 `$&` 等替换语法。 |
| `replacements[].replace` | string | 是 | 替换文本。写成 `""` 即可删除匹配内容。 |
| `replacements[].flags` | string | 否 | 两种模式都能用的额外正则标志。始终启用 `g`。要让 `^` 和 `$` 逐行匹配，加上 `m`。 |

每条规则都必须命中。匹配范围重叠或有规则未命中时，整批替换都会被拒绝。正则语法出错时保留 V8 的诊断信息，不会自动改成字面匹配。成功后 `matches` 给出替换次数。

### `write`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `path` | string | 是 | 目标文件。缺少的父目录会自动创建。 |
| `mode` | string | 是 | `create` 要求文件尚不存在，`overwrite` 要求文件已存在。 |
| `content` | string | 是 | 完整文件内容，连同换行符一起原样写入。 |

### 写入工具的共用选项和返回值

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `then_run` | object | 否 | 启用 `actionFusion` 后，在 `edit`、`replace` 或 `write` 成功时执行一条命令。 |
| `then_run.command` | string | 提供 `then_run` 时必填 | Bash 命令，不能全为空白。 |
| `then_run.timeout` | number | 否 | 超时秒数，大于 0 且不超过 2,147,483.647。默认不限时。 |

成功时通常只返回 `publication`，`replace` 还会返回 `matches`。结果也可能包含 `freshness`、`freshnessError` 和 `then_run`。差异在 Pi 终端里显示。重试前先分别核对[写入和命令结果](docs/limits.zh-CN.md#写入结果)。

## 配置

配置可选。**npm 0.16.0 版**读取 `~/.pi/agent/settings.json` 或 `<project>/.pi/settings.json` 中的 `hashlineEdit`，例如 `{"hashlineEdit":{"hashLen":4}}`。项目里的这个键会整体替换用户设置。

**当前源码版**直接从以下文件的 JSON 根对象读取选项。

| 作用域 | 路径 |
| --- | --- |
| 用户 | `~/.pi/agent/extensions/pi-hashline-edit/config.json` |
| 受信任的项目 | `<project>/.pi/extensions/pi-hashline-edit/config.json` |

```json
{
  "enabled": true,
  "actionFusion": true,
  "hashLen": 4,
  "shiftRadius": 15,
  "read": { "defaultLimit": 2000 },
  "grep": { "defaultLimit": 100, "defaultContext": 0, "regexTimeoutMs": 5000 },
  "replace": { "regexTimeoutMs": 5000 }
}
```

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 初始化并注册工具。 |
| `actionFusion` | boolean | `true` | 允许使用 `then_run`。 |
| `hashLen` | integer | `4` | 每个锚点的哈希字符数，2–8。 |
| `shiftRadius` | integer | `15` | 先在原位置上下各查多少行，再查整个文件。范围 0–100，设为 0 关闭查找。 |
| `read.defaultLimit` | integer | `2000` | 省略 `limit` 时最多读取多少行，取正整数。 |
| `read.maxKiB` | integer | 按模型计算 | 固定读取上限，1–4,096 KiB。 |
| `grep.defaultLimit` | integer | `100` | 省略 `limit` 时最多匹配多少行，取正整数。 |
| `grep.defaultContext` | integer | `0` | 每处匹配前后各显示多少行，0–20。 |
| `grep.regexTimeoutMs` | integer | `5000` | 搜索时单次正则计算的时限，3,000–300,000 毫秒。 |
| `replace.regexTimeoutMs` | integer | `5000` | 替换时单次正则计算的时限，3,000–300,000 毫秒。 |

设置了 `PI_CODING_AGENT_DIR` 时，用它替换 `~/.pi/agent`。源码版会等 Pi 确认项目信任状态。只有受信任的项目才能整体覆盖用户配置，缺失或无效的选项采用[默认值](src/pi/config.ts)。其他项目使用用户配置和默认值。

源码版会自动迁移用户或项目中有效的 `hashlineEdit` 设置。同一作用域内，已有的有效新配置优先。验证通过后才会清理旧键。修改配置后执行 `/reload`。

## 工作原理

哈希值由行号和行内容共同决定。操作一段连续的行时，只校验起止两行的锚点。写入前，Hashline 会再次核对本次调用读到的字节，检测到变化就拒绝写入。

### 输出预算

模型的上下文窗口为 384,000 token 时，`read` 的展示上限为 93.8 KiB，`grep` 为 46.9 KiB。窗口大小未知时，两者分别为 64 KiB 和 50 KiB。脚本收到的最后一行可能不同。详见[预算计算和搜索限制](docs/limits.zh-CN.md#输出预算)。

## 使用限制

- 锚点可能碰撞，也无法证明模型读过这一行。内容已变的行碰巧通过校验的概率，默认长度下约为百万分之一，`hashLen: 2` 时为 1/1,024。
- 只能编辑不含 NUL 字节的本地 UTF-8 文本。覆盖时保留符号链接，实际目标必须是只有一个硬链接的普通文件。
- 文件编辑没有跨进程锁，也不支持多文件事务。搜索可能只覆盖部分文件，详见[搜索范围](docs/limits.zh-CN.md#搜索范围)。

## 开发

在仓库根目录运行以下命令，检查格式、代码规范和类型，构建并运行单元测试和集成测试。

```sh
npm run check -w packages/pi-hashline-edit
```

修改正则转换或候选文件筛选逻辑后，还要运行 `npm run test:cartesian -w packages/pi-hashline-edit`。从源码安装时，Pi 直接加载 TypeScript，修改后执行 `/reload` 即可，无需重新构建。在本仓库中，`npm pack` 和 `npm publish` 会调用 `npm run build`，用 esbuild 预编译工具和两个正则工作线程。

欢迎到 [GitHub Issues](https://github.com/Criogaid/pi-extensions/issues) 提问、报告问题，也欢迎提交拉取请求。

## 许可证

[MIT](LICENSE) · [第三方声明及借鉴的技术](THIRD_PARTY_NOTICES.md)
