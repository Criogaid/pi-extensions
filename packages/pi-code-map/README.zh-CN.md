# @criogaid/pi-code-map

[English](README.md) · 简体中文

为 [Pi](https://github.com/earendil-works/pi)（1.5.0 及以上）提供仓库级符号定位、基于 Tree-sitter WASM 的代码大纲、Markdown 标题大纲和多文件符号切片读取。可按需生成兼容 `@criogaid/pi-hashline-edit` 的 `LINE#HASH§` 锚点。

## 安装

发布到 npm 后可用以下命令安装。发布前请使用下方的本地安装方式。

```sh
pi install npm:@criogaid/pi-code-map
```

本地开发时，在 [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) 仓库根目录运行以下命令。

```sh
npm ci && npm run build
pi install ./packages/pi-code-map
```

## 配置

本扩展读取 [@criogaid/pi-hashline-edit](../pi-hashline-edit/README.zh-CN.md) 的配置，无需单独文件。用户配置为 `~/.pi/agent/extensions/pi-hashline-edit/config.json`，设置了 `PI_CODING_AGENT_DIR` 时用它替换 `~/.pi/agent`。仅受信任项目的 `<project>/.pi/extensions/pi-hashline-edit/config.json` 可整体覆盖用户配置。直接在根对象写 `{"hashLen":4}`（范围 2–8，默认 4）。更改后重新加载 Pi。旧 `settings.json` 中的 `hashlineEdit` 仍可读取，迁移由 Hashline 执行。

## 工具

| 工具 | 用途 |
| --- | --- |
| `locate` | 结合单次 ripgrep 扫描和带缓存的 Tree-sitter WASM 查找仓库内的定义与引用。定义按相关度排序并标明行范围，引用按所属符号分组。用 `readDefs: true` 附上定义正文，准备编辑时加 `anchors: true`。 |
| `outline` | 批量列出文件的符号或标题及精确行范围。传入目录时，每个受支持的直接子文件占一行，显示顶层符号。Tree-sitter WASM 和 Markdown 解析使用缓存，共享输出预算。 |
| `read_slice` | 按 `symbols[]` 或 `ranges[]` 读取不连续的片段，两者可混用。用 `path` 读一个文件，或用 `files[]` 最多读 12 个文件。批量条目省略两者时读取整份文件。读取 TypeScript 或 JavaScript 符号时加 `bundle: "local"` 可附上直接引用的同文件声明。加 `anchors: true` 获取精确的 `LINE#HASH§` 编辑锚点。 |

`locate` 跳过超过 2 MiB 的文件。任何查询请求的定义或引用为空时，输出会提示这个上限，每次调用只提示一次。`path` 直接指定超限文件时，结果会报告文件名和字节数。

`glob` 只接受 `/` 作为路径分隔符。含 `\` 的条目会报错。用 `[[]` 匹配字面左方括号，例如 `[[]id[]].ts` 匹配 `[id].ts`。

`readDefs: true` 先为索引留出预算，再用剩余空间显示定义正文及省略提示。`details.omittedBodies` 统计完全没有显示源码的定义正文。部分显示的正文会标出恢复位置。

```ts
outline({ paths: ["src/auth"] })
read_slice({ path: "src/auth/login.ts", symbols: ["handleLogin"], bundle: "local", anchors: true })
```

目录大纲按文件名排序，只扫描直接子文件。默认每个文件显示最多六个顶层符号，一次最多扫描每个目录的 60 个受支持文件。`filter` 按符号名筛选，`maxDepth` 可以展开成员。

`bundle: "local"` 把依赖放在显式请求的切片后面，共用声明只显示一次。它按当前文件快照解析名称，取一层同文件依赖，包括引用的私有方法和字段。重载、声明合并和同名的值与类型会一并带上。请求的名称命中多个符号时，每个符号的依赖都会带上。批量调用时，将 `bundle` 写在需要随读依赖的 `files[]` 条目上。

`read_slice` 预览超长行时，会在预算容得下完整锚点和预览文本时显示带锚点的预览。空间不足时会给出截断提示。

在 Pi 卡片里，`read_slice` 和 `locate` 的定义正文会显示对齐的行号，并按文件类型高亮。每个文件块的共同缩进用 `›` 表示，锚点哈希留在工具返回文本里。展开卡片可查看完整结果。

## Codemode

直接调用保留文本正文。通过 `tools.*` 调用时，成功结果是带 `text` 的对象，`text` 与直接调用的正文相同。原来调用 `text(result)` 来展示正文的脚本改用 `text(result.text)`。

| 工具 | `text` 以外的字段 |
| --- | --- |
| `locate` | `totalDefs`、`totalRefs`、`omittedBodies`、`candidateFiles`、`truncated`。计数来自本次扫描，也包含受显示预算限制而省略的命中。 |
| `outline` | `files`（请求的路径数）、`succeeded`（成功生成大纲的路径数）。 |
| `read_slice` | `files`、`slices`（解析出的切片数）、`truncated`。`files` 按请求顺序排列，单文件调用也返回一个元素。 |

`read_slice` 的成功文件条目包含 `ok: true`、`path`、`totalLines`、`shownRanges`、`missingSymbols` 和 `truncated`。`shownRanges` 按输出顺序给出正文实际包含的起止行，两端都计入，超长行预览也计入。批量调用中失败的文件条目含 `ok: false`、`path` 和 `error`。整个调用失败时，脚本会收到包含原有错误文本的异常。

```js
const result = await tools.read_slice({
  path: "src/auth/login.ts",
  symbols: ["handleLogin"],
});
text(result.files.flatMap((file) => file.ok ? file.shownRanges : []));
```

## 实现特点

- **语法树缓存**按 `(ino, size, mtimeNs, ctimeNs)` 校验，读取前后都检查文件指纹。重复调用 `locate`、`outline` 和按符号读取的 `read_slice` 可复用大纲，避免重复 WASM 解析或返回过期条目。
- **声明范围**包括函数、方法（带类名、Go 接收者类型或 Rust `impl` 基类型）、类、结构体、接口、特征、枚举、命名空间和模块（含 C# 文件范围命名空间）、类型别名和 `typedef`，并包含关联的装饰器和属性。顶层常量支持 TS/JS 的 `const` 和导出项（含解构及多变量声明）、Go 的 `const`、Rust 的 `const` 和 `static`、C/C++ 的 `const`、`constexpr` 与 `#define`。
- **批量预算**优先完整显示小文件，剩余空间分配给大文件，避免批次中途过早截断。
- **锚点兼容性**在 `session_start` 时记录各工作区的有效 `hashLen`，启动时不创建子进程。拒绝无效 UTF-8 和 NUL 字节，生成的 FNV-1a Crockford base32 锚点与 Hashline 逐字节一致。

## 历史基准下的 `o200k_base` BPE 用量（6 个文件，`hashLen=2`）

下表记录原版 `d84110a` 的测试结果。在包目录执行 `npm run bench` 默认用仓库内 5 个文件和 `hashLen=4` 测量，也可用 `npm run bench -- <files...>` 指定文件。

| 文件 | 行数 | 解析耗时 | 全文 (`anchors:true`) | 全文 (`anchors:false`) | `outline` | `outline` + 2 个带锚点的符号 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `User32Hook.cpp` (C++) | 4,060 | 57.6ms | 53,128 tok | 31,003 (-41.6%) | 3,508 (-93.4%) | 3,796 (-92.9%) |
| `openai_codex_transform.go` (Go) | 2,337 | 12.8ms | 31,885 tok | 19,855 (-37.7%) | 2,007 (-93.7%) | 2,233 (-93.0%) |
| `LocaleEmulator.cpp` (C++) | 702 | 3.8ms | 9,493 tok | 6,186 (-34.8%) | 468 (-95.1%) | 1,073 (-88.7%) |
| `Program.cs` (C#) | 370 | 10.4ms | 4,369 tok | 2,665 (-39.0%) | 320 (-92.7%) | 1,621 (-62.9%) |
| `edit-tool.ts` (TS) | 339 | 5.5ms | 4,881 tok | 3,330 (-31.8%) | 533 (-89.1%) | 914 (-81.3%) |
| `token-efficiency-proposals.md` (MD) | 147 | 0.4ms | 7,079 tok | 6,382 (-9.8%) | 578 (-91.8%) | 2,828 (-60.1%) |
| **合计** | **7,955** | **90.5ms** | **110,835 tok** | **69,421 (-37.4%)** | **7,414 (-93.3%)** | **12,465 (-88.8%)** |

## 验证

在包目录运行以下命令。

```bash
npm run build
npm test
npm run bench
```
