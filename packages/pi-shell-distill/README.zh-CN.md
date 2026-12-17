# @criogaid/pi-shell-distill

[English](README.md) · 简体中文

为 [Pi](https://github.com/earendil-works/pi)（1.5.0 及以上）按固定规则精简 `tool_result` 输出，并按已知格式拆解 `codemode` 返回值。

## 安装

发布到 npm 后可用以下命令安装。发布前请使用下方的本地安装方式。

```sh
pi install npm:@criogaid/pi-shell-distill
```

本地开发时，在 [Criogaid/pi-extensions](https://github.com/Criogaid/pi-extensions) 仓库根目录运行以下命令。

```sh
npm ci && npm run build
pi install ./packages/pi-shell-distill
```

## 使用方式

1. **自动精简直接调用的 `bash`、`powershell` 和 Action Fusion 的 `then_run` 输出**。命令保持原样，支持 Windows 和 PowerShell。
   - 去除 ANSI 转义序列，合并 `\r` 覆盖的进度行。保留含错误的片段，丢弃被覆盖的行前先备份原文。
   - 在统一终端换行符前识别 `git diff` 和 `git show`，逐字节保留 CRLF 和 CR 行尾。即使 `core.autocrlf=false`，预算内的补丁仍可用于 `git apply`。
   - 合并 Ninja、CMake、Cargo 和 Docker 的重复构建进度，保留警告与错误。
   - 仅在确认是测试运行时，去重反复出现的非错误结构化 JSON 请求日志和带时间戳的 `log.Printf` 日志。保留所有测试失败、断言、`ERROR`、顶层或 `attributes`、`attrs`、`fields` 中不小于 400 的数字 HTTP 状态码，以及 `go test -json` 协议事件。
   - 压缩 `go test`、`vitest`、`jest`、`pytest`、`node --test` 的通过记录，包括成功运行中带缩进的 Go 子测试。仅读取或搜索文件的命令和管道（如 `gc x.log | select -First 100`）跳过测试检测。运行中断时保留没有结果的每个 Go 测试和最后 5 个通过的测试。每个超时的 Go 包单独保留最后 5 个通过的测试。
   - 超过 8 KiB 的 `git diff` 和 `git show` 显示文件统计与预算内的差异块。锁文件和压缩文件优先级较低，跳过过大的块给小块留空间。超过 10 KiB 的搜索结果按文件统计匹配次数并均衡分配预览。每行都符合 `path:line:content` 才折叠。仅读文件的命令和管道，以及带上下文行、错误、编译器或检查器诊断的输出均跳过。
   - 超过 2,000 字符的非诊断行保留首尾。严重错误和诊断行在较高的安全上限内完整保留。
   - 有损变换前，原文保存在 `os.tmpdir()/pi-shell-distill/`。POSIX 目录和文件权限分别为 `0700`、`0600`，Windows 继承 `%TEMP%` 的 ACL。按 7 天、200 个文件、50 MiB 自动清理。一次 `codemode` 调用共用一个备份文件，`structuredContent` 保持原样。
2. **保护任意深度的嵌套调用**。在 `codemode` 中调用 `bash` 或 `powershell`（包括 `codemode → edit(then_run) → bash`）时，QuickJS 脚本拿到原始 `res.output`，可直接用 `JSON.parse` 或正则解析。嵌套命令读取或搜索文件时，外层结果只拆解嵌入的 shell 输出，不折叠内容。
3. **拆解顶层 `codemode` 结果并恢复截断内容**。默认开启，设置 `unwrapCodemode: false` 可关闭。
   - 仅将已知的 Pi、Hashline 和 `Promise.allSettled` 格式还原为原文，包括 `{status:"fulfilled", value}`、Hashline 的 `read` 和 `grep` 返回的 `{text, ...}`、Pi shell 的 `{output, exit_code, ...}`、简单带标签的包装、多行字符串及同类元素数组，减少 JSON 的 `\n`、`\"`、`\t` 转义。
   - 自定义对象、混合数组、重复键对象、有歧义的简单包装以及解析再输出时数值会改变的 JSON 都保留原文。数值情况包括超过 53 位的不安全整数、丢失精度的小数、指数上溢或下溢、带符号的 `-0`。
   - 数组值中若有 `---` 后接 `[path=...]`、`[1]` 或 `[1 rejected]` 等条目标题，则保留原 JSON。单独的 `---` 行不影响拆解。
   - 确认嵌入的是 shell、构建、测试或差异输出后，先验证备份再精简，每次调用只用一个备份文件。
   - JSON 转义导致截断时，从 Pi 的 `details.fullOutputPath` 恢复。含全部提示的结果同时符合 `maxCodemodeChars` 和显式 `// @options: {"max_output_tokens": N}` 时完整返回，以 UTF-8 字节数作为 token 数上界。超过任一限制则原样返回 Pi 预览，不写备份。
4. **查看统计**。在 Pi 运行 `/distill-stats`，按工具查看本次会话节省的用量。

## 可选配置

用户配置文件为 `~/.pi/agent/extensions/pi-shell-distill/config.json`。设置了 `PI_CODING_AGENT_DIR` 时，用它替换路径中的 `~/.pi/agent`。仅受信任的项目可使用 `<project>/.pi/extensions/pi-shell-distill/config.json`。配置项直接写在 JSON 根对象中。

升级时会自动迁移用户或项目 `settings.json` 中的 `shellDistill` 键。同一范围内已有的有效新配置优先，验证通过后才会自动清理旧配置。

项目配置整体替换用户配置。使用 `{}` 恢复默认值。

```json
{
  "enabled": true,
  "unwrapCodemode": true,
  "maxDiffChars": 8192,
  "maxGrepChars": 10240,
  "maxLineChars": 2000,
  "maxCodemodeChars": 38000
}
```

## 验证

```bash
# 在包目录中运行
npm run build
npm test
npm run bench:replay
```
