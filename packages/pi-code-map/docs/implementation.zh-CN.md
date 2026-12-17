# Code Map 如何查找符号和测量 token 用量

[English](implementation.md) · 简体中文

## 搜索和解析

[`locate`](../README.zh-CN.md#locate) 把多个查询合在一起，每轮只用 ripgrep 扫描一次。找不到 ripgrep 时改用 Node 扫描。第一轮遵守忽略规则。如果指定了 `path`，某个查询既没找到定义，也没在注释之外找到引用，第二轮还会为它搜索被忽略的文件。已有结果的查询保留第一轮的结果。

每轮只搜索不超过 2 MiB 的文件，每个文件最多保留 200 个匹配行，最多选取 80 个候选文件进行解析。Node 扫描还有 2,000 个文件的上限。扫描不完整时，结果会说明遇到了哪项限制。想查漏掉的内容，可以缩小路径或 glob 的范围。

### 大纲里有哪些内容

Tree-sitter WASM 负责解析 TypeScript、TSX、JavaScript、JSX、Python、Go、C、C++、C#、Rust 和 Java。Markdown 和 MDX 按标题生成大纲。

- 函数和方法会按语言特点标出所属类、Go 接收者类型或 Rust `impl` 的基类型。声明的行范围包含附在声明上的装饰器和属性。
- 大纲涵盖类、结构体、接口、特征、枚举、命名空间、模块、类型别名和 `typedef` 声明，也支持 C# 的文件范围命名空间。
- 顶层声明包括 TS/JS 的 `const` 和导出项（含解构和一次声明多个变量的写法）、Go 的 `const`、Rust 的 `const` 和 `static`，以及 C/C++ 的 `const`、`constexpr` 和 `#define`。

### 复用解析结果

`locate`、`outline` 和按符号读取的 `read_slice` 共用大纲缓存。Code Map 在读取前后比较文件指纹 `(ino, size, mtimeNs, ctimeNs)`，写入缓存或复用大纲前再核对一次。文件没变时就能省去重复的 WASM 解析。

## 输出和锚点

批量输出时，先给能完整显示的小文件分够空间，再把剩余空间分给较大的文件。整批 `outline` 结果共用 24,000 个 UTF-16 码元，`read_slice` 共用 32,000 个。`locate` 的索引和正文另有 24,000 个码元的额度。

Code Map 在 `session_start` 时记下各工作区生效的 [`hashLen`](../README.zh-CN.md#配置)，启动时不创建子进程。如果无界面会话跳过这个事件，就在首次需要哈希长度时读取并保存。Code Map 会拒绝无效的 UTF-8 和 NUL 字节。它用 Crockford base32 编码 FNV-1a 哈希值，长度设置相同时，锚点与 Hashline 逐字节一致。

## 基准测试

### 历史样本的六个文件

原版 `d84110a` 使用 `hashLen=2`，按 `o200k_base` BPE 统计 token。各列的百分比都以带锚点读取同一份文件全文的用量为基准。最后一列包含大纲和每个文件中两个符号的带锚点源码。

| 文件 | 行数 | 解析耗时 | 全文 (`anchors:true`) | 全文 (`anchors:false`) | `outline` | `outline` + 2 个带锚点的符号 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `User32Hook.cpp` (C++) | 4,060 | 57.6ms | 53,128 tok | 31,003 (-41.6%) | 3,508 (-93.4%) | 3,796 (-92.9%) |
| `openai_codex_transform.go` (Go) | 2,337 | 12.8ms | 31,885 tok | 19,855 (-37.7%) | 2,007 (-93.7%) | 2,233 (-93.0%) |
| `LocaleEmulator.cpp` (C++) | 702 | 3.8ms | 9,493 tok | 6,186 (-34.8%) | 468 (-95.1%) | 1,073 (-88.7%) |
| `Program.cs` (C#) | 370 | 10.4ms | 4,369 tok | 2,665 (-39.0%) | 320 (-92.7%) | 1,621 (-62.9%) |
| `edit-tool.ts` (TS) | 339 | 5.5ms | 4,881 tok | 3,330 (-31.8%) | 533 (-89.1%) | 914 (-81.3%) |
| `token-efficiency-proposals.md` (MD) | 147 | 0.4ms | 7,079 tok | 6,382 (-9.8%) | 578 (-91.8%) | 2,828 (-60.1%) |
| **合计** | **7,955** | **90.5ms** | **110,835 tok** | **69,421 (-37.4%)** | **7,414 (-93.3%)** | **12,465 (-88.8%)** |

只读部分内容适合范围明确的问题。能省多少 token 取决于文件本身和实际要读的代码量，不能从这六个样本推算完整审查的开销。

### 在本地测量

从仓库根目录运行，先构建一次。第一条基准测试命令使用默认文件，第二条演示如何自己指定文件，路径相对于包目录。

```sh
npm run build -w packages/pi-code-map
npm run bench -w packages/pi-code-map
npm run bench -w packages/pi-code-map -- src/core/outline.ts src/core/locate.ts
```

当前脚本使用 `hashLen=4`。它会检查仓库中的五个预设路径，跳过不存在的文件。如果五个都不存在，就使用包内的 README。手动指定的文件必须存在。输出开头会注明计数方式。能加载 `ai-tokenizer` 时，按 `o200k_base` 精确统计，否则用 UTF-16 码元数除以四再向上取整，估算 token 数。

脚本记录 `outlineFile` 的耗时，分别统计带锚点的全文、纯文本全文、大纲，以及大纲加带锚点片段的用量。它选取前两个满足 `endLine - startLine` 在 4 到 120 之间（含两端）的条目。符合条件的条目不足两个时，会显示实际数量。当前脚本的输入和设置都与历史数据不同。
