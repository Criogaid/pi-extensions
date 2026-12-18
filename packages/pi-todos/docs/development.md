# Development

English · [简体中文](development.zh-CN.md)

## Checks

Use Node.js 22.19+ and npm 11+ from the repository root:

```sh
npm ci
npm run check -w packages/pi-todos
npm pack -w packages/pi-todos --dry-run --ignore-scripts --json
git diff --check
```

The [CI workflow](https://github.com/Criogaid/pi-extensions/blob/main/.github/workflows/ci.yml) checks affected packages,
including this one on Node 22.19 and 24. The workspace check runs Biome,
TypeScript and Vitest. Run `npm run format -w packages/pi-todos` to apply fixes.

Tests make no network model requests. `test/setup.ts` isolates HOME and USERPROFILE,
removes inherited Pi/XDG configuration locations, and cleans its temporary home.
Real session tests use their own temporary session directory. Never point
fixtures at personal configuration or existing sessions.

The root package pins the Pi SDK for development. The persistence integration
suite exercises its argument preparation, execution pipeline, nested-call
recorder, session files, branch navigation, and compaction. It also runs real
AgentSession requests and the codemode QuickJS sandbox with Pi's local faux
provider, asserting unchanged request prefixes across writes and recovery. To run
against another installed host, set `PI_TODOS_TEST_HOST_ROOT` to that host's
package directory (the directory containing its package.json; with a package manager that symlinks packages, use the real path, because the test resolves the host's sibling packages from it), then run:

```sh
npm test -w packages/pi-todos -- src/persistence.integration.test.ts
```

The test resolves that package's SessionManager, wrapper, nested runner, and
agent execution pipeline. Tool implementation imports and UI fixtures still use
the checkout's dependencies. This probes the selected execution pipeline and
codemode sandbox; it is not interactive UI or live-provider certification. See the
[validation record](validation.md).

## Local installation

Install the checkout with `pi install ./packages/pi-todos`, then start a new session. Disable any
other extension registering TaskRead or TaskWrite. Use only the new
[configuration](configuration.md). The extension deliberately rejects old task
snapshots; no test or installation step converts existing sessions.

See the [installation instructions](../README.md) for npm availability. `npm pack --dry-run`
checks packaging without publishing anything.

## Ownership and invariants

| Owner | Responsibility |
| --- | --- |
| `src/pi/schema.ts` | Input/result schemas, derived types, limits, raw-input validation, and task errors. |
| `src/pi/model.ts` | Immutable batch evaluation, graph validation, status/dependency semantics, and bounded selectors. |
| `src/pi/persistence.ts` | One snapshot format; strict branch restoration, never conversion or fallback. |
| `src/pi/store.ts` | Session-keyed live state, restoration-failure state, and foreground selection. |
| `src/pi/tools/tasks.ts` | Two tool registrations, persist-before-publish commit and result adaptation. |
| `src/pi/commands/tasks.ts` | `/tasks` summaries and details. |
| `src/pi/context.ts`, `src/pi/hooks/task-context.ts` | Bounded carried-over projection before the first visible direct or wrapped task write. No persistent state. |
| `src/pi/hooks/task-panel.ts` | Branch restoration on session events, overlay lifecycle and the collapse shortcut; UI resource cleanup. |
| `src/index.ts` | Configuration loading and registration wiring. |
| `src/pi/config.ts` | One strict configuration schema and resolved defaults. |
| `src/pi/render/format.ts`, `src/pi/render/overlay.ts` | Terminal presentation of task facts. |
| `src/pi/host.ts`, `src/pi/render/overlay-loader.ts` | Host lifecycle and module-loading error boundaries. |

Only a committed TaskWrite or branch restoration replaces live task state.
No await occurs between evaluating a batch, appending its snapshot, and
publishing it, so nested writes cannot interleave those steps. Pi owns JSONL
write durability. After `STORAGE_ERROR`, `active` and further reads show the
unchanged in-memory state. Reload the session to verify what reached disk
before retrying creates. There is no exactly-once protocol.

Raw tool arguments are validated before Pi's coercion. The host then supplies
typed input to execute. Snapshot decoding validates the new format and graph.
Downstream selectors trust these boundaries. Metadata is JSON data, never a
carrier for private visibility or execution rules.

When changing the contract, update schemas, consumers, tests, README, and the
relevant reference together. Remove replaced paths in the same change. New
snapshot versions do not imply support for reading older versions.

## Behavioral evaluation

Unit and integration tests establish task semantics, isolation, and restoration.
The two-request recovery probe includes a successful non-task tool round trip;
requirements and progress must still appear in the next request's context.

A live provider evaluation should use a fixed model and repeated workflows,
record actual requests and token/cache-read usage, and distinguish task-only
requests from substantive work. Message or tool-call counts alone are not billing
data. Do not claim cost reduction or improved model compliance from local tests.
The bounded view adds recurring input while tasks remain active.
