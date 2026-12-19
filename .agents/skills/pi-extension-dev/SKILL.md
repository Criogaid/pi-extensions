---
name: pi-extension-dev
description: Use when writing, reviewing, or restructuring code in a pi-extensions package, including package layout and resources (extensions, skills, prompts, themes), tool declarations, contracts and errors, output limits, rendering, manifests, formatting and tests.
---

# Pi extension development

Apply these conventions to every package in this repository. Pi's guides in `node_modules/@earendil-works/pi-coding-agent/docs/` (`extensions.md`, `tui.md`, `codemode.md`, `packages.md`) are the baseline. Follow their requirements exactly. Follow their recommended values and example patterns unless this skill records a deviation with its reason; treat any other deviation as a defect and align it with Pi. A package's `AGENTS.md` adds constraints for that package only. Documentation follows [pi-extension-docs](../pi-extension-docs/SKILL.md).

## Language and packaging

- Write TypeScript, including repository scripts. Pi loads extensions through jiti, so a package ships its `.ts` sources and points `pi.extensions` at them. Loading from source costs little: with Pi already loaded, pi-shell-distill took 18 ms from source against 9 ms compiled, and pi-code-map 52 ms against 25 ms; the first load after an install adds a few hundred milliseconds once while jiti fills its cache. Deviation: pi-hashline-edit ships its entry as source but bundles its tools and worker threads under `dist/`. Workers need standalone files, and its tools took 85 ms from source against 28 ms bundled, and 785 ms against 119 ms on a first load.
- Use only erasable TypeScript syntax (no parameter properties, enums or namespaces) and set `erasableSyntaxOnly`, so Node runs tests and scripts without a loader.
- Write relative imports with explicit `.ts` extensions, `node:` built-ins and `import type` for types. Explicit extensions spare jiti its file probing; pi-codex-compaction measured module import falling from 284 ms to 48 ms.
- Declare every host package the runtime imports (`@earendil-works/pi-ai`, `pi-agent-core`, `pi-coding-agent`, `pi-tui`, `typebox`) in `peerDependencies` with `"*"`, and keep host packages out of `dependencies`. Set `engines.node` to `>=22.19.0`, Pi's own requirement.
- State the minimum Pi version in both READMEs. At load, check the host APIs the package needs and report the required version when one is missing, so an old host fails with a clear message instead of mid-call. When what it needs cannot be observed at load, such as event fields or host behavior, call `requirePiVersion` from `shared/host-version.ts` first in the entry point.
- Ship sources, both READMEs, `docs/`, `CHANGELOG.md` and `LICENSE` through `files`, and exclude `*.test.ts` and `*.testing.ts`.
- Write commands, status text, errors and changelogs in English.

## Package anatomy

A Pi package combines five resource layers (`packages.md`): extensions, skills, prompt templates, themes and the `package.json` manifest. Every package uses this tree and creates only the parts it needs, never empty directories or forwarding modules:

```text
package.json         pi manifest lists each resource path; keywords include pi-package
src/index.ts         extension entry: default export that only wires the modules below together
src/core/            logic that needs no Pi API: parsing, decisions, state machines, formatting
src/pi/tools/        one module per tool: schema, declaration, execute and result mapping
src/pi/commands/     slash commands and keyboard shortcuts
src/pi/hooks/        pi.on(...) handlers: tool gates, context, compaction, provider and session events
src/pi/providers/    registerProvider
src/pi/render/       renderCall, renderResult and TUI components
src/pi/*.ts          host glue shared inside src/pi/, such as settings and the session state owner
skills/<name>/       on-demand instructions (SKILL.md plus references or scripts)
prompts/*.md         user-invoked prompt templates
themes/*.json        themes
```

- Code in `src/core/` imports nothing from `@earendil-works/*`, `src/pi/` or test code, and keeps its decisions apart from file, process and cache operations. A package with little such logic, such as pi-file-links or pi-model-catalog, keeps only `src/pi/`. Nothing imports `src/index.ts`.
- Package-specific resources live beside the standard ones and are listed in `files`, such as pi-subagents' `agents/` definitions.
- Each tarball loads on its own, so share code between packages through `shared/`: `npm run prepare` copies it into each package's `src/generated/`. Edit the `shared/` source, never a generated copy, and never import a sibling plugin.
- Let orchestrators choose phases and enforce the total budget. Keep phases stateless, and separate decisions from file, process and cache operations.

## Where model-facing text lives

- A tool's `description`, schema, `promptSnippet` and `promptGuidelines` are sent with every request while the tool is active. Keep there only what a model needs to call the tool correctly, each part backed by a recorded failure or use.
- Multi-step workflows and rarely needed usage go in a skill, which Pi advertises by name and description and loads on demand. A model may skip a skill, so moving declaration text into one needs a comparison with a non-Claude model showing the tool is still used correctly.
- A reusable task the user starts by name is a prompt template. Project and personal rules belong to the user's AGENTS.md or system prompt files, which a package never ships or edits.

## Code

- Use named exports except for the extension entry. Use functions for stateless logic; a class owns state and its lifecycle. Give mutable state one clear owner, and keep simple steps together instead of moving branches into helpers.
- Pass explicitly typed structures between modules, and use required fields and discriminated unions for known states. Convert external formats at the boundary, and define each text parser and formatter together.
- Narrow external input from `unknown` at entry, check its dynamic and semantic constraints and resolve defaults there; downstream code trusts the result. Fix a gap at the entry point responsible for it.
- Never write `any`. Each `as` or non-null `!` carries a comment naming the invariant the type system cannot express. Mark borrowed inputs and shared data `readonly`.
- Within a contract, represent equivalent failures the same way. A validation error names the field, the violated rule and the allowed form, in English. Recover explicitly or propagate the cause, and explain why any ignored failure is harmless.
- Keep one definition for rules that must change together: derive types, defaults and bounds from TypeBox schemas, and interpolate shared values into descriptions, prompts and errors. Share logic only when meaning and failure semantics agree.
- Change a contract, format, message or name together with all its callers and readers. Remove paths, exports and parameters a change makes obsolete, and leave no shims or unrequested TODOs. Migrate a known persisted format at input and write only the current one.
- Use named, bounded regexes on arbitrary text.

## Tool declarations

- Set `annotations` truthfully on every tool, because permission extensions confirm calls that lack hints: `readOnlyHint: true` for tools that only read, `destructiveHint: true` for tools that write or delete, `openWorldHint: true` for tools that reach other models or the network.
- Give every tool except `model-only` ones a `promptSnippet`; without one, Pi leaves the tool out of the system prompt's tool list.
- Add a `promptGuidelines` bullet only for a recorded failure or use, and name the tool in it, because Pi lists bullets without a tool prefix. Schemas and descriptions are sent with every request, so remove text that no recorded case needs.
- Use `StringEnum` from `@earendil-works/pi-ai` for string enums.

## Results

A result has three readers. Build all three from the same facts.

- `content` is what the model reads on a direct call. Keep it compact and state partial results and how to continue.
- `structuredContent` is what codemode scripts receive. Declare `outputSchema` for a tool that returns data, and build the value directly, never by parsing display text.
- `details` is plain JSON for renderers and replay. Keep script data out of it.

Report a failure with `isError: true` and `structuredContent` shaped `{ error, message, ...facts }`, plus a readable sentence in `content`. `error` is an UPPER_SNAKE code. Use the shared codes for shared situations (`INVALID_ARGUMENTS`, `INVALID_CONFIG`, `ABORTED`, `STORAGE_ERROR`) and a package code such as `FILE_CHANGED` otherwise. Name the failing argument path `field` and the failing batch item `index`. Build the object with `errorPayload` from `shared/errors.ts`.

## Output limits

- Bound every model-facing output, counted in UTF-8 bytes. Size budgets from the model's context window, giving each tool a share with `windowShareBytes` from `shared/budgets.ts`, which falls back to Pi's 50 KB when the window is unknown. Deviation: Pi suggests a fixed 50 KB or 2000 lines; windows range from 128K to 1M tokens, so a fixed size is either cramped or wasteful. A tool whose output its own input limits already bound, such as Todos with at most 20 summary records or 5 detailed tasks, keeps fixed byte budgets. pi-subagents keeps Pi's fixed 50 KB per run, because a report is delivered after the run finishes, when the window of the model that will read it is not yet known.
- A pageable tool, such as file reads, slices, searches, outlines and task lists, returns a continuation position and states what remains. Deviation: Pi's pattern saves the full output to a temporary file; the source stays readable, so another page serves better than a copy.
- Streamed or log-like output, such as command output, keeps the tail with `truncateTail`, saves the full text to a file and names its path. Deviation: a subagent's final reply keeps its opening, where the answer is, and still saves the full text to a file.
- Name limits with their units, and distinguish bytes, UTF-16 code units and tokens. Output budgets count UTF-8 bytes; a display cap on one name or snippet may count characters, and positions used to slice JavaScript strings stay in UTF-16 code units. Keep BOM, CRLF, lone CR and surrogate pairs intact at every cut.
- Measure changes to output size on real workloads and synthetic fixtures, inspect individual differences, explain the sample limits, and preserve fidelity before size. Keep private sessions out of tests, docs, commits and external services, and get approval before paid experiments.

## Rendering

- Prefer Pi's exported pieces: `truncateToVisualLines` for collapsed previews, `renderDiff` for diffs, and `context.keyHint()` or `context.keyText()` for key hints, because an imported `keyHint` can resolve another copy of Pi and print empty keys. In tool renderers, reuse `context.lastComponent` and use `Text` with zero padding, because the tool box already indents it. Pi does not indent widgets or custom entries, so give their `Text` one column: `new Text(text, 1, 0)`.
- Pi's `Text` keeps control characters, so pass every string from the model, files or other processes through the sanitizers in `shared/terminal-text.ts` before display: `escapeControls` for multi-line text, `sanitizeInline` for single-line fields.
- Before slicing `content` with offsets or segments stored in `details`, compare the text hash recorded in `details`. On a mismatch, show `content` as is, because another extension's `tool_result` hook may have rewritten it.
- Pi's HTML export draws `bash`, `read`, `write`, `edit` and `ls` from its own template and every other tool with its renderer.

## State and lifecycle

Rebuild state from `ctx.sessionManager.getBranch()` on `session_start` and `session_tree`, and keep model-invisible durable data in `pi.appendEntry`. Start processes, sockets and timers when a session or call needs them, not in the factory, and close session-scoped ones in an idempotent `session_shutdown` handler.

## Formatting and tests

- The root Biome configuration formats and lints every package; let it settle style.
- Tests use `node:test` and run `.ts` directly. Place them beside the code as `src/**/*.test.ts`, with helpers in `*.testing.ts`.
