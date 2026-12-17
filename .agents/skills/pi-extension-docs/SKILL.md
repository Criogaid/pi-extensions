---
name: pi-extension-docs
description: Use when writing, updating, translating, or reviewing the pi-extensions landing page, plugin READMEs, or bilingual technical guides.
---

# Pi extension documentation

Start with the affected package's manifest, entry point, schemas, tests and existing documentation. For a review, report discrepancies with evidence. For an edit, deliver matching English and Simplified Chinese pages and verify their links and packaging. A changelog-only or runtime-only task does not call for a documentation restyle.

## Page pairs

- Pair `README.md` with `README.zh-CN.md` and `docs/<topic>.md` with `docs/<topic>.zh-CN.md`. Keep sections, examples, caveats and technical detail equivalent. Write idiomatic prose in each language. Keep commands, identifiers, field names and literal UI text accurate. In both languages use lowercase type names such as `string` and `boolean` in tables. Changelogs and Changesets stay in English.
- Link to the reader's language, including translated heading fragments. Under each guide's H1 put `English · [简体中文](topic.zh-CN.md)` or `[English](topic.md) · 简体中文`. Use relative links within a package. For another workspace, use its full GitHub URL because npm installs packages independently.
- Move extensive mechanics, benchmark methods and long reference material into paired guides. Keep essential usage, limits, configuration, key results and a link to the details in the README. Preserve prior examples, attributions and evidence.

## Centered header

Use the directory name as the title. Write one bold sentence about the user's goal and a second line explaining how the extension helps. Replace `pi-example` and the example text throughout.

```html
<div align="center">
  <h1>pi-example</h1>
  <p>
    <strong>Find code by symbol in <a href="https://github.com/earendil-works/pi">Pi</a>.</strong><br />
    Read the matching declarations and see where they are used.
  </p>
  <p>
    <a href="https://www.npmjs.com/package/@criogaid/pi-example"><img src="https://img.shields.io/npm/v/@criogaid/pi-example" alt="npm version" /></a>
    <a href="https://www.npmjs.com/package/@criogaid/pi-example"><img src="https://img.shields.io/npm/dm/@criogaid/pi-example" alt="npm downloads" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>English · <a href="README.zh-CN.md">简体中文</a></p>
</div>
```

On the Chinese page use `<p><a href="README.md">English</a> · 简体中文</p>`. Check the public npm registry for the exact scoped name. For unpublished packages show only MIT and the expanded source installation. After first publication add the two npm badges and npm command, fold source installation and update the root table. A network failure leaves publication status unknown.

## Plugin sections

Use sentence case in this order. Omit inapplicable sections. Put specialized topics under the closest section or add one where needed.

1. **Features / 功能** — Use three to six bullets like `- **Background runs** — Keep working while agents run.` No emoji.
2. **Installation / 安装** — State verified requirements. For a published package put `pi install npm:@criogaid/pi-example` first. Use `<details>` with `<summary>Install from source</summary>` (从源码安装) and blank lines around the fenced block. Distinguish unreleased behavior. Give a complete path from a fresh checkout using Node.js 24 and npm 11.

```sh
git clone https://github.com/Criogaid/pi-extensions.git
cd pi-extensions
npm ci
npm run build
pi install ./packages/pi-example
```

3. **Quick start / 快速开始** — Give one natural prompt, slash command or minimal setup and the expected visible result. For example, ask Pi to review two files in parallel and point out where progress appears.
4. **Usage / 使用方法** — Organize by user task. For automatic behavior show a concrete input and result.
5. **Tool reference / 工具参考** — Only for model tools. Use `Parameter | Type | Required | Description` (参数、类型、必填、说明) and preserve return semantics and examples.
6. **Configuration / 配置** — State whether optional. Use `Scope | Path` (作用域、路径) for supported files with `User` (用户) and `Trusted project` (受信任的项目) where applicable, a copyable JSON block without comments, then `Option | Type | Default | Description` (选项、类型、默认值、说明). Explain trust, precedence, migration and reload behavior where applicable. Describe host settings or menus as such.
7. **How it works / 工作原理**, **Benchmarks / 基准测试**, **Limitations / 使用限制** — Explain user-visible behavior and constraints. Keep measurement conditions with results.
8. **Development / 开发** — Give working repository-root commands scoped to the package.
9. **License / 许可证** — Link to the package's `LICENSE` and relevant third-party notices.

## Repository landing page

Use the same header for `pi-extensions` with CI, extension count and MIT badges. In **Extensions / 插件列表**, link each plugin to the matching README with a one-line benefit and live npm version or an unpublished marker. Follow with Installation, Configuration, Development and License. Keep migration and manual release guidance discoverable.

## Verification

Check both languages against real examples, parse JSON, follow local links and fragments, and check the README examples exercised by package tests. Include both READMEs and all formal guide pairs in each npm tarball. Update any exact package-content tests to cover those files. Verify using the checks in the root AGENTS.md. Report unresolved mismatches and untested steps.
