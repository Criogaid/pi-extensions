<div align="center">
  <h1>pi-code-map</h1>
  <p>
    <strong>在 <a href="https://github.com/earendil-works/pi">Pi</a> 里查找函数定义，看看谁调用了它。</strong><br />
    先浏览目录大纲，再按符号或行号读取多个文件里需要的片段。
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

## 功能

- **查找符号** — 定义按相关度排序，标明起止行号。每条引用都归在它所在的函数或其他符号下面。
- **浏览大纲** — 先看目录里有哪些源文件，再看文件里的声明或 Markdown 标题层级。
- **按需读取** — 一次最多读 12 个文件，可混用符号和行范围，还能附上上下文或 JavaScript、TypeScript 文件中直接引用的本地声明。
- **获取编辑锚点** — 对准备修改的文件，可以要求返回与 [@criogaid/pi-hashline-edit](https://github.com/Criogaid/pi-extensions/blob/main/packages/pi-hashline-edit/README.zh-CN.md) 兼容的 `LINE#HASH§` 行前缀。

## 安装

需要 Pi 1.5.0 或更高版本，版本过低时扩展会在加载时报错并停止。Code Map 尚未发布到 npm，请用 Node.js 24 和 npm 11 从源码安装。

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
pi install ./packages/pi-code-map
```

## 快速开始

如果项目中有 `handleLogin` 函数，可以在 Pi 里试试这条提示。

> 在 `src` 里找到 `handleLogin`，给我看它的实现，再列出哪些函数调用了它。

`locate` 卡片会显示定义所在的文件、起止行号和代码正文，引用按所在的符号分组。展开卡片可以查看完整结果。

## 使用方法

### 查找定义和引用

一次调用就能连同定义正文一起读出来。准备修改时，加上 `anchors: true`。

```ts
locate({ queries: ["handleLogin"], path: "src", readDefs: true, anchors: true })
```

Pi 会为 `locate` 返回的定义正文和 `read_slice` 返回的片段对齐行号，并按文件类型高亮。每个文件块的共同缩进用 `›` 表示。供编辑使用的哈希值保留在工具返回的文本里。

### 浏览目录，顺着引用读代码

```ts
outline({ paths: ["src/auth"] })
read_slice({ path: "src/auth/login.ts", symbols: ["handleLogin"], bundle: "local", anchors: true })
```

第一步按文件名顺序列出目录下的直接子文件。第二步先读 `handleLogin`，再附上它直接引用的同文件声明。如果有多个同名符号，每个符号的依赖都会带上，共用的声明只显示一次。

`bundle: "local"` 在当前文件快照里只追踪一层引用。私有方法和字段、重载、合并的声明，以及同名的类型和值都能一并读到。

### 一次读取多个文件

用 `files` 一起读取准备修改的函数和另一个文件里的相关代码。下面的调用会为两处代码前后各加两行上下文，只给 `login.ts` 加锚点。

```ts
read_slice({
  files: [
    { path: "src/auth/login.ts", symbols: ["handleLogin"], anchors: true },
    { path: "src/auth/session.ts", ranges: [{ start: 1, end: 8 }] }
  ],
  contextLines: 2
})
```

如果想在输出上限内读取整个文件，在 `files` 条目里只写 `path` 即可。要读多段不连续的内容，可以混用 `symbols` 和 `ranges`。

## 工具参考

### `locate`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `queries` | string[] | 是 | 1–10 个非空符号名。 |
| `path` | string | 否 | 搜索的文件或目录，默认为当前工作目录。 |
| `glob` | string[] | 否 | 最多 10 个按顺序应用的路径模式。排除项以 `!` 开头。 |
| `include` | string | 否 | `defs` 只看定义，`refs` 只看引用，默认 `both` 两者都看。 |
| `readDefs` | boolean | 否 | 显示定义时附上正文，默认 `false`。 |
| `anchors` | boolean | 否 | 为定义正文添加行锚点，默认 `false`。 |
| `maxRefsPerQuery` | integer | 否 | 每个查询最多显示多少条引用，范围 1–60，默认 20。 |

即使在 Windows 上，`glob` 也只能用 `/` 分隔路径。包含反斜杠的模式会报错。要匹配左方括号本身，请用 `[[]`，例如用 `[[]id[]].ts` 匹配 `[id].ts`。

设置 `readDefs: true` 后，先为索引预留空间，再用剩余空间显示定义正文和省略提示。有定义连一个完整行都没显示时，提示会给出数量。只显示了部分正文时，会列出还没读的行。较长的引用行只截取命中处附近的 140 个字符，不带锚点。

### `outline`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `paths` | string[] | 是 | 1–20 个文件或目录。 |
| `filter` | string | 否 | 在名称、限定名或签名中查找包含指定文本的条目，忽略大小写。 |
| `maxDepth` | integer | 否 | 嵌套深度，范围 0–4。文件默认 2，目录默认 0。调高后可以展开成员。对 Markdown 来说，0 表示显示一、二级标题。 |

文件大纲列出符号或标题，标明起止行号，两端都计入。目录大纲只列出支持的直接子文件，每个文件一行，最多显示 6 个符号，默认只显示顶层符号。每次调用每个目录最多扫描 60 个文件。末尾的提示会分别说明有多少文件没有扫描，又有多少文件扫描了却放不下。

### `read_slice`

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `path` | string | 单文件必填 | 要读取的文件。至少指定一个符号或行范围。 |
| `files` | object[] | 批量必填 | 1–12 个条目。每项必须有 `path`，其余选项见下方。 |
| `symbols` | string[] | 否 | 每个文件最多 32 个符号名。用 `outline` 给出的限定名可以缩小匹配范围。 |
| `ranges` | object[] | 否 | 每个文件最多 32 个行范围，包含两端。每项都要写 `start` 和 `end`，行号为从 1 开始的整数。 |
| `bundle` | string | 否 | `"local"` 要求至少指定一个 JS 或 TS 符号。省略时只读指定的片段。 |
| `anchors` | boolean | 否 | 添加 `LINE#HASH§` 行前缀，默认 `false`。 |
| `contextLines` | integer | 否 | 前后各多读多少行，范围 0–20，默认 0。 |

使用 `files` 时，把 `path`、`symbols`、`ranges` 和 `bundle` 放在对应的文件条目里。只有 `anchors` 和 `contextLines` 可以写在顶层供所有文件共用。条目里的设置优先。起始行必须在文件内，且 `start ≤ end`。结束行超出文件时，只读到最后一行。

文件放不下时，文本末尾用 `remaining` 列出还没读的行，本地依赖的未读行列在 `remainingDependencies` 里。把它们作为 `ranges` 传回来就能接着读，`anchors` 保持不变，不再传 `symbols` 或 `bundle`，`contextLines` 保持为 0。

### Codemode 返回值

直接调用时返回文本。在脚本里通过 `tools.*` 调用时返回数据，不再附带展示用的文本。行号从 1 开始，两端都计入。可选字段没有内容时会省略。运行 `return await api("read_slice")` 可以查看工具的完整类型。

| 工具 | 返回内容 |
| --- | --- |
| `locate` | `results` 按去重后的查询排列，每项含 `query`、`defs` 和 `refs`。设置 `readDefs: true` 时另有 `bodies`。 |
| `outline` | `results` 按请求顺序排列。文件含 `path` 和 `symbols`，目录含 `path` 和 `files`。 |
| `read_slice` | `files` 按请求顺序排列，每项含 `path` 和 `slices`。设置 `bundle: "local"` 时另有 `dependencies`。 |

数量较多的记录用数组表示，每个位置的含义固定。

| 字段 | 记录 |
| --- | --- |
| 文件的 `symbols` | `[qualifiedName, start, end, kind, signature, depth?]` |
| 目录的 `files[].symbols` | `[qualifiedName, start, end, kind]`，非顶层符号为 `[qualifiedName, start, end, kind, null, depth]` |
| `defs` | `[path, symbol, bodyIndex?]`，`symbol` 与文件的符号记录相同，`bodyIndex` 是 `bodies` 中从 0 开始的索引 |
| `refs` | `[path, enclosing, [[line, snippet], ...]]`，`enclosing` 为 `[qualifiedName, start, end, kind, signature?]`，顶层引用为 `null` |

普通片段和正文包含 `start` 和 `text`。设置 `anchors: true` 时改用 `lines`，每行是 `[anchor, content]`，其中的锚点可以直接传给 Hashline 的 `edit`。按符号读取的片段还带有 `symbols`，每项是 `[qualifiedName, start, end]`。即使片段被截断，这里仍是符号的完整范围。

只改指定位置时，请从原始 `content` 生成新内容并保留对应锚点。直调中，CR 和字面字符 `␍` 都可能显示为 `␍`。普通片段或正文用 `/\r?\n/` 拆行，可保留行尾属于正文的 CR。两段内容相同时，仅凭文本无法指定改哪一段。

```js
const result = await tools.locate({ queries: ["handleLogin"], path: "src", readDefs: true });
if (result.error) return result;
const [{ defs, refs }] = result.results;
return {
  definitions: defs.map(([path, [name, start], bodyIndex]) => ({
    at: `${path}:${start}`,
    name,
    code: result.bodies[bodyIndex]?.text,
  })),
  callers: refs.map(([path, enclosing]) => `${path} ${enclosing?.[0] ?? "(top level)"}`),
};
```

#### 错误和不完整的结果

先检查 `error`。调用失败时，`error` 是 `PATH_NOT_FOUND` 这样的稳定错误码，`message` 说明原因。批量调用中失败的条目留在原位，内容为 `{ path, error, message }`。所有条目都失败时，顶层也会带上 `error`。多个条目时为 `BATCH_FAILED`，只有一个条目时沿用它自己的错误码。参数未通过校验或调用被 Pi 拦下时，Promise 仍会被拒绝。

| 字段 | 含义 |
| --- | --- |
| `truncated` | 结果因输出上限被截断。 |
| `omittedSymbols`、`omittedFiles`、`omittedDefs`、`omittedRefs`、`omittedBodies` | 已经找到但没有返回的条目数。 |
| `unscannedFiles` | 目录中超出 60 个文件上限、没有扫描的源文件数。 |
| `scanLimit`、`parseLimit` | `locate` 触及的每轮文件数上限。 |
| `matchLimit` | `locate` 触及了单个文件或整次扫描的匹配上限。 |
| `missingSymbols` | 在文件中没有找到的符号名。 |
| `unsupported` | 没有适用于该文件类型的解析器，`symbols` 为空不代表文件里没有内容。 |
| `failedFiles` | `locate` 读取正文时无法再次读取的文件。 |

#### 分页读取长文件

即使是批量调用，脚本也能从每个文件拿到最多一份 `read_slice` 额度：模型上下文窗口的四分之一（按 UTF-8 字节计），不知道窗口大小时为 32,000 字节。`remaining` 的格式与 `ranges` 相同。每次最多传 32 个范围，其余的留给后面的调用。

```js
let ranges = [{ start: 1, end: 5000 }];
const lines = [];
while (ranges.length > 0) {
  const result = await tools.read_slice({
    path: "src/auth/login.ts",
    ranges: ranges.slice(0, 32),
    anchors: true,
  });
  if (result.error) return result;
  const [file] = result.files;
  if (file.lineTooLong) return `Line ${file.remaining[0].start} is too long to read`;
  lines.push(...file.slices.flatMap((slice) => slice.lines));
  ranges = [...(file.remaining ?? []), ...ranges.slice(32)];
}
return lines.filter(([, content]) => content.includes("TODO")).map(([anchor]) => anchor);
```

`remainingDependencies` 的读法相同。`pendingSymbols` 给出还没有返回任何一行的符号范围。如果文件在两次调用之间发生变化，各页内容可能对不上。

## 配置

配置可选。Code Map 读取 Hashline 的设置，无需单独创建配置文件。

| 作用域 | 路径 |
| --- | --- |
| 用户 | `~/.pi/agent/extensions/pi-hashline-edit/config.json` |
| 受信任的项目 | `<project>/.pi/extensions/pi-hashline-edit/config.json` |

```json
{
  "hashLen": 4
}
```

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `hashLen` | integer | `4` | 每个行锚点的哈希字符数，范围 2–8。 |

设置了 `PI_CODING_AGENT_DIR` 时，用它替换 `~/.pi/agent`。受信任项目的配置会整体替换用户配置。选中的配置里缺少长度设置或值无效时，使用默认值 4。未受信任的项目使用用户设置和默认值。修改后执行 `/reload`。

Code Map 也能读取用户或项目 `settings.json` 中的 `hashlineEdit`。同一作用域内，有效的独立配置文件优先。迁移由 Hashline 源码版负责。如果搭配 npm 上的 Hashline 0.16.0，请把长度设置保留在 `settings.json` 中，避免在独立配置文件里填入不同的值。

## 工作原理

`locate` 用 ripgrep 找到候选文件，再用缓存的 Tree-sitter WASM 大纲识别声明。Markdown 由专门的标题解析器处理。Code Map 复用大纲前会核对文件指纹，批量读取时会在文件之间分配输出空间。详见[支持的声明、缓存和锚点](docs/implementation.zh-CN.md)。

## 基准测试

在历史测试的 6 个文件中（`d84110a`，`o200k_base` BPE，`hashLen=2`），带锚点读取全文共用 110,835 个 token。只读大纲用了 7,414 个，减少 93.3%。读大纲后每个文件再读两个带锚点的符号，合计用了 12,465 个，减少 88.8%。当前脚本用的是 `hashLen=4`，测试文件也不同。详见[逐文件数据和测试方法](docs/implementation.zh-CN.md#基准测试)。

## 使用限制

- `locate` 跳过超过 2 MiB 的文件。只要有一项请求的定义或引用没有命中，结果就会提示这个上限，每次调用只提示一次。用 `path` 直接指定超限文件时，会返回 `FILE_TOO_LARGE` 错误，说明文件的字节数和上限。
- 扫描不完整或输出被截断时，先缩小 `path` 或 `glob` 的范围再查，不能据此断定没有调用方。
- Code Map 拒绝无效的 UTF-8 和 NUL 字节。一行太长、输出放不下时，只显示行号和预览，不附锚点。这一行仍算未读，不能凭预览直接编辑。

## 开发

在仓库根目录运行以下命令。检查脚本依次运行 Biome、类型检查和测试。Pi 直接加载 TypeScript 源码，修改后执行 `/reload` 即可生效。

```sh
npm run check -w packages/pi-code-map
npm run bench -w packages/pi-code-map
```

## 许可证

[MIT](LICENSE)
