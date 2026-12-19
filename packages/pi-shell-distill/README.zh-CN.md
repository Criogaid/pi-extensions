<div align="center">
  <h1>pi-shell-distill</h1>
  <p>
    <strong>让 <a href="https://github.com/earendil-works/pi">Pi</a> 少读重复的命令输出。</strong><br />
    保留报错和关键结果，随时可以通过备份路径查看原文。
  </p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p><a href="README.md">English</a> · 简体中文</p>
</div>

## 功能

- **精简日志** — 合并重复的构建进度和测试通过记录，保留错误与警告。
- **预览长结果** — 按文件汇总大型 Git 差异和搜索结果，选取部分内容展示。
- **保护脚本输入** — `codemode` 中的嵌套调用仍然收到原始输出。
- **查看节省量** — 用 `/distill-stats` 查看各工具在当前会话中的统计。

## 安装

需要 Pi 1.5.0 或更高版本，版本过低时扩展会在加载时报错并停止。

此插件尚未发布到 npm。使用 Node.js 24 和 npm 11 从源码安装。

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
pi install ./packages/pi-shell-distill
```

若已有本地仓库，从仓库根目录的 `npm ci` 这一步开始。安装后重启 Pi。

## 快速开始

在 Pi 中发送下面的请求。

```text
请用 bash 执行这条命令，告诉我看到了什么。
node -e "console.log('Checking dependencies\n'.repeat(40) + 'Done')"
```

原始输出有 40 行相同的进度提示。Pi 收到的正文如下，末尾另有备份路径。

```text
Checking dependencies
[... repeated 39 more times]
Done
```

## 使用方法

### 查看原文

插件自动处理 `bash`、`powershell` 和 Action Fusion 的 `then_run` 结果。需要逐行检查时，用 `read` 打开提示中 `raw:` 后的文件。不要将精简后的补丁直接传给 `git apply`。

### 查看会话统计

输入 `/distill-stats`，查看各工具的调用次数和精简前后的字符数。token 节省量按字符数估算。

## 配置

配置可选。受信任项目的配置会完整替换全局配置，写入 `{}` 可恢复默认值。

| 作用域 | 路径 |
| --- | --- |
| 用户 | `~/.pi/agent/extensions/pi-shell-distill/config.json` |
| 受信任的项目 | `<project>/.pi/extensions/pi-shell-distill/config.json` |

设置了 `PI_CODING_AGENT_DIR` 时，用它替换 `~/.pi/agent`。配置按工作目录缓存，修改后运行 `/reload`。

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

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 启用输出精简。 |
| `unwrapCodemode` | boolean | `true` | 展开识别出的顶层 `codemode` 结果。 |
| `maxDiffChars` | number | `8192` | Git 差异的字符预算。 |
| `maxGrepChars` | number | `10240` | 搜索预览的字符预算。 |
| `maxLineChars` | number | `2000` | 普通单行的字符上限。 |
| `maxCodemodeChars` | number | `38000` | 恢复被 Pi 截断的 `codemode` 输出时的字符预算。 |

字符预算最小值为 512，`maxCodemodeChars` 最小值为 2,000。小于下限时使用默认值，小数向下取整。

升级时会自动迁移用户或项目 `settings.json` 中的 `shellDistill` 键。同一范围内已有的有效新配置优先，验证通过后才会自动清理旧配置。 如果迁移会丢弃字段、套用默认值或改变数值，插件会保留旧设置。

## 工作原理

插件在命令执行后处理 `tool_result`，不改写命令，也不改动 `structuredContent`。删减内容前会先验证原文备份。如果无法保存备份，就返回原文。详见[输出精简和恢复规则](docs/output.zh-CN.md)。

## 使用限制

- 备份可能包含日志中的敏感信息。临时目录按 7 天、200 个文件和 50 MiB 的限制自动清理。
- 无法确定格式的结果会保留原文。错误和诊断行的长度上限高于普通行。

## 开发

在仓库根目录运行检查。第二条命令可选，会读取本机 Pi 会话记录来回放工具输出。

```sh
npm run check -w packages/pi-shell-distill
npm run bench:replay -w packages/pi-shell-distill
```

## 许可证

[MIT 许可证](LICENSE)
