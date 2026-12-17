# 输出精简和恢复规则

[English](output.md) · 简体中文

下文使用[默认配置](../README.zh-CN.md#配置)的字符预算。

## 终端输出

- 去除 ANSI 转义序列，合并 `\r` 覆盖的进度行。保留含错误的片段，丢弃被覆盖的行前先备份原文。
- 合并 Ninja、CMake、Cargo 和 Docker 的重复构建进度，保留警告与错误。
- 超过 2,000 字符的非诊断行保留首尾。严重错误和诊断行在较高的安全上限内完整保留。

## 测试结果

压缩 `go test`、`vitest`、`jest`、`pytest`、`node --test` 的通过记录，包括成功运行中带缩进的 Go 子测试。仅读取或搜索文件的命令和管道（如 `gc x.log | select -First 100`）跳过测试检测。运行中断时保留没有结果的每个 Go 测试和最后 5 个通过的测试。每个超时的 Go 包单独保留最后 5 个通过的测试。

仅在确认是测试运行时，去重反复出现的非错误结构化 JSON 请求日志和带时间戳的 `log.Printf` 日志。保留所有测试失败、断言、`ERROR`、顶层或 `attributes`、`attrs`、`fields` 中不小于 400 的数字 HTTP 状态码，以及 `go test -json` 协议事件。

## Git 差异与搜索预览

在统一终端换行符前识别 `git diff` 和 `git show`，逐字节保留 CRLF 和 CR 行尾。即使 `core.autocrlf=false`，预算内的补丁仍可用于 `git apply`。

超过 8,192 个字符的 `git diff` 和 `git show` 显示文件统计与预算内的差异块。锁文件和压缩文件优先级较低，跳过过大的块给小块留空间。超过 10,240 个字符的搜索结果按文件统计匹配次数并均衡分配预览。每行都符合 `path:line:content` 才折叠。仅读文件的命令和管道，以及带上下文行、错误、编译器或检查器诊断的输出均跳过。

## 嵌套调用

在 `codemode` 中调用 `bash` 或 `powershell`（包括 `codemode → edit(then_run) → bash`）时，QuickJS 脚本拿到原始 `res.output`，可直接用 `JSON.parse` 或正则解析。嵌套命令读取或搜索文件时，外层结果只拆解嵌入的 shell 输出，不折叠内容。

## 顶层 `codemode` 结果

设置 `unwrapCodemode` 为 `false` 可以关闭展开。

- 仅将已知的 Pi、Hashline 和 `Promise.allSettled` 格式还原为原文，包括 `{status:"fulfilled", value}`、Hashline 的 `read` 和 `grep` 返回的 `{text, ...}`、Pi shell 的 `{output, exit_code, ...}`、简单带标签的包装、多行字符串及同类元素数组，减少 JSON 的 `\n`、`\"`、`\t` 转义。
- 自定义对象、混合数组、重复键对象、有歧义的简单包装以及解析再输出时数值会改变的 JSON 都保留原文。数值情况包括超过 53 位的不安全整数、丢失精度的小数、指数上溢或下溢、带符号的 `-0`。
- 数组值中若有 `---` 后接 `[path=...]`、`[1]` 或 `[1 rejected]` 等条目标题，则保留原 JSON。单独的 `---` 行不影响拆解。
- 确认嵌入的是 shell、构建、测试或差异输出后，先验证备份再精简，每次调用只用一个备份文件。
- JSON 转义导致截断时，从 Pi 的 `details.fullOutputPath` 恢复。含全部提示的结果同时符合 `maxCodemodeChars` 和显式 `// @options: {"max_output_tokens": N}` 时完整返回，以 UTF-8 字节数作为 token 数上界。超过任一限制则原样返回 Pi 预览，不写备份。

## 原文备份

有损变换前，原文保存在 `os.tmpdir()/pi-shell-distill/`。POSIX 目录和文件权限分别为 `0700`、`0600`，Windows 继承 `%TEMP%` 的 ACL。按 7 天、200 个文件、50 MiB 自动清理。一次 `codemode` 调用共用一个备份文件，`structuredContent` 保持原样。
