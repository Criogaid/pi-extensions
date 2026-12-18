---
name: pi-extension-dev
description: Use when writing, reviewing, or restructuring code in a pi-extensions package, including tool declarations, results and errors, output limits, rendering, manifests, layout, formatting and tests.
---

# Pi extension development

Apply these conventions to every package in this repository. Pi's guides in `node_modules/@earendil-works/pi-coding-agent/docs/` (`extensions.md`, `tui.md`, `codemode.md`, `packages.md`) are the baseline. Follow their requirements exactly. Follow their recommended values and example patterns unless this skill records a deviation with its reason; treat any other deviation as a defect and align it with Pi. A package's `AGENTS.md` adds constraints for that package only. Documentation follows [pi-extension-docs](../pi-extension-docs/SKILL.md).

## Language and packaging

- Write TypeScript, including repository scripts. Pi loads extensions through jiti, so a package ships its `.ts` sources and points `pi.extensions` at them. Loading from source costs little: with Pi already loaded, pi-shell-distill took 18 ms from source against 9 ms compiled, and pi-code-map 52 ms against 25 ms; the first load after an install adds a few hundred milliseconds once while jiti fills its cache. Deviation: pi-hashline-edit ships its entry as source but bundles its tools and worker threads under `dist/`. Workers need standalone files, and its tools took 85 ms from source against 28 ms bundled, and 785 ms against 119 ms on a first load.
- Use only erasable TypeScript syntax (no parameter properties, enums or namespaces) and set `erasableSyntaxOnly`, so Node runs tests and scripts without a loader.
- Write relative imports with explicit `.ts` extensions, `node:` built-ins and `import type` for types. Explicit extensions spare jiti its file probing; pi-codex-compaction measured module import falling from 284 ms to 48 ms.
- Declare every host package the runtime imports (`@earendil-works/pi-ai`, `pi-agent-core`, `pi-coding-agent`, `pi-tui`, `typebox`) in `peerDependencies` with `"*"`, and keep host packages out of `dependencies`. Set `engines.node` to `>=22.19.0`, Pi's own requirement.
- State the minimum Pi version in both READMEs. At load, check the host APIs the package needs and report the required version when one is missing, so an old host fails with a clear message instead of mid-call.
- Ship sources, both READMEs, `docs/`, `CHANGELOG.md` and `LICENSE` through `files`, and exclude `*.test.ts` and `*.testing.ts`.
- Write commands, status text, errors and changelogs in English.

## Layout

- Put logic that needs no Pi API, such as parsing, computation, formatting and state machines, in `src/core/`. Put registration, event handlers and host interaction in `src/pi/`. A package with little such logic keeps one layer instead of adding forwarding modules. Code in `src/core/` imports nothing from `@earendil-works/*` or test code. Keep its decisions apart from file, process and cache operations.
- Each tarball loads on its own, so share code between packages through `shared/`: `npm run prepare` copies it into each package's `src/generated/`. Edit the `shared/` source, never a generated copy, and never import a sibling plugin.
- Let orchestrators choose phases and enforce the total budget. Keep phases stateless, and separate decisions from file, process and cache operations.

## Code

- Use named exports except for the extension entry. Prefer top-level functions and readonly interfaces, and give mutable state one clear owner.
- Narrow external input from `unknown`, report invalid arguments in English, and document any deliberate recovery.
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

- Prefer Pi's exported pieces: `truncateToVisualLines` for collapsed previews, `renderDiff` for diffs, and `context.keyHint()` or `context.keyText()` for key hints, because an imported `keyHint` can resolve another copy of Pi and print empty keys. Reuse `context.lastComponent` and use `Text` with zero padding.
- Pi's `Text` keeps control characters, so pass every string from the model, files or other processes through the sanitizers in `shared/terminal-text.ts` before display: `escapeControls` for multi-line text, `sanitizeInline` for single-line fields.
- Before slicing `content` with offsets or segments stored in `details`, compare the text hash recorded in `details`. On a mismatch, show `content` as is, because another extension's `tool_result` hook may have rewritten it.
- Pi's HTML export draws `bash`, `read`, `write`, `edit` and `ls` from its own template and every other tool with its renderer.

## State and lifecycle

Rebuild state from `ctx.sessionManager.getBranch()` on `session_start` and `session_tree`, and keep model-invisible durable data in `pi.appendEntry`. Start processes, sockets and timers when a session or call needs them, not in the factory, and close session-scoped ones in an idempotent `session_shutdown` handler.

## Formatting and tests

- The root Biome configuration formats and lints every package; let it settle style.
- Tests use `node:test` and run `.ts` directly. Place them beside the code as `src/**/*.test.ts`, with helpers in `*.testing.ts`.
