# Replacement validation

English · [简体中文](validation.zh-CN.md)

The baseline is commit `1dae76e8102e7e75ba141163595b9cf3e7630fbd`.
Its type/lint checks and 395 tests passed before replacement. The new suite
removes assertions for deliberately removed behavior and adds checks for the
new contract; test totals are not a measure of coverage equivalence.

## Executed checks

Local execution uses Node.js 26.13.0 and TypeBox 1.3.27.

| Check | Result |
| --- | --- |
| Formatter, lint, and TypeScript | Passed |
| Unit and integration suite on the pinned Pi 1.5.1 dependencies | Passed: 372 tests in 18 files |
| Execution-pipeline and codemode sandbox suite on the installed Pi 1.5.1 (`PI_TODOS_TEST_HOST_ROOT`, real path) | Passed: 20 tests |
| Package dry-run | Passed: 24 entries; runtime modules, references, and the changelog included, test files excluded; nothing published |

The installed-host run uses that host's SessionManager, wrapper, nested runner,
AgentSession, codemode QuickJS sandbox, local faux provider, and agent-core
execution pipeline. It covers direct and concurrent nested
writes, structured results, raw numeric-ID rejection, removed tool names,
argument rejection, batch rollback, no-op storage, omitted wrapper diagnostics,
deletion cleanup, completed-task retention, branching, compaction, and session
isolation. The progress/clear-fields case checks that host normalization preserves
status and optional-field semantics.

Other regressions cover final-graph validation, no partial publication, write
failure, strict configuration, unsupported snapshots, immutable read results,
combining-character input limits, explicit undefined values, quoted bounded
context, foreground/child separation, and terminal sanitization.

The continuity probe invokes the context hook, completes a non-task tool round
trip, and invokes it again. Requirements and progress remain present. It verifies
request-context assembly, not whether a real model follows that information.

Seven sandbox scenarios capture the actual provider-facing message lists and
verify that each later request retains the entire earlier request as its prefix.
They cover direct writes, codemode writes with returned or omitted output, a
script failing after a committed write, nested diagnostics that omit TaskWrite
after the recorder's call limit, mixed direct/nested writes, and real compaction
followed by a non-task tool round trip and another nested update.

The compaction scenario also checks that the carried-over requirements and
progress remain in every request. The wrapper's later result carries new task
facts without refreshing that historical baseline. These are real host and
sandbox executions with scripted model responses, not live-provider requests.

Restoring the old exact-ID visibility check makes four sandbox prefix cases
fail (ordinary nested writes, omitted output, script failure, and truncated
diagnostics), while the two direct/mixed controls pass. Restoring the fix passes
all seven scenarios on both selected hosts.

## Supported Node versions

`engines` requires Node 22.19+. On 2026-11-12 the full suite (372 tests in 18 files) and
`tsc --noEmit` passed on Node 22.23.2, 24.16.0, and the development default 26.13.0.
Node 22.19.0 itself, the lower bound, was not run locally; the CI matrix targets it.

## Live-provider spot check: batch refs

These samples used the earlier result format. Current scripts check for
[`error` on the result](tool-schema.md#errors-and-structured-output).

On 2026-11-12, `pi -p --no-session --no-extensions -e ./src/index.ts --tools TaskWrite,TaskRead`
with `openai/gpt-6.1-sol` (thinking low) was asked to record a three-task plan whose
last task depends on the other two. It made one `TaskWrite` call, gave the first
two creates `ref` names, and listed those refs in the third task's `dependsOn`.
The write returned `ok: true` with IDs 1–3 and the refs echoed. This is one
sample, not a compliance rate; it does not measure billed tokens or other models.

A second sample used the same setup with a four-step request (plan four chained
tasks, complete and start one, delete one and rewire a dependency). The model
issued a single `TaskWrite` of eight operations that created tasks with refs,
then updated and deleted them by ref. The final state matched the request, and
the delete outcome reported the released dependent. The previous contract needed
at least two calls for the same request because new IDs had to be read back.

Two further scenarios were run twice each with the same setup (four samples in
all, after the schema-error and cycle-diagnostic changes). Asked to plan a
four-step release with each step depending on the previous one and to start the
first step, the model made one `TaskWrite` both times: four creates chained by
`ref`, the first created as `in_progress`. Asked to record three tasks and then
to complete the first and start the second, it made two calls both times: the
creates, then one update call that completed one task and started the other.
Every result was `ok: true`; none returned an error. In a separate run, an
update with `status: "done"` was rejected with
`write/operations/0/set/status: must be equal to one of the allowed values`, and
the model's next call used `completed` and succeeded. These are small samples
for one model, not a compliance rate.

## Local workflow and input footprint

Reproduce the synthetic workflow with `PI_TODOS_REPORT_COST=1` and:

```sh
npm test -- test/workflow-evaluation.test.ts --silent=false --reporter=verbose
```

The fixture creates five tasks, then completes one and starts another. It runs
seven operations through two tool calls and writes two snapshots. The old
single-operation tools would require seven tool calls for those same operations;
those calls could still share a model response. This comparison does not imply
five fewer provider requests.

| Measured quantity | UTF-16 characters |
| --- | ---: |
| Serialized two-tool declarations, including schemas and guidance | 4,669 |
| Initial current-task view | 813 |
| View after handing off to the next task | 782 |
| Repeating that unchanged view for 100 provider requests | 78,200 |

Measured 2026-11-12. Batch refs added about 580 characters to the declarations
(the `ref` fields plus guidance); that cost is paid on every request, in exchange
for dependent plans fitting in one call.

The last row is a repeated-input scenario, not billed tokens. The old one-shot
resume policy could stop contributing task context after one successful
response; the new policy deliberately pays recurring input for continuity.
Tokenization, live cache behavior, provider-specific serialization, model compliance,
and the number of live requests were not measured. No live-provider savings claim is
made. The hard per-request context bound remains documented in
[the tool reference](tool-schema.md#bounds).

## Not executed

No live model requests, paid provider evaluation, interactive terminal smoke
session, or package installation into personal Pi settings was performed by
these checks; nothing was published to a package registry. The results do not
certify every host, model, or terminal. Release evaluation should measure task
correctness and actual input/cache usage on the intended provider.
