# 插件版本记录

有需要发布的改动时，在根目录运行 `npm run changeset`，只选受影响的插件，填写版本增量和面向用户的更新说明。把生成的 Markdown 文件随改动一起提交。纯文档改动可以跳过。

合入 `main` 后，Changesets 会创建或更新版本 PR。合并前检查每个包的版本号、更新日志和根锁文件。合并版本 PR 只更新仓库文件。

发布时，在 GitHub Actions 的 **Publish** 工作流中选择 `main`、一个插件和 npm 分发标签（默认 `latest`）。预发布版本请使用 `next` 等其他标签。工作流会发布校验过的压缩包，并用该版本的更新日志创建对应的 GitHub Release 和 `pi-插件名@版本号` 标签。若 npm 发布成功后创建 Release 失败，请在同一提交上补建标签和 Release，已发布的 npm 版本无法覆盖。
