---
name: subagent-workflows
description: Ways to split work across subagents with the subagent and subagent_control tools (scouting, independent review, research, parallel pieces, test handoffs; the bundled agents; background runs you peek at, steer or stop). Use when a task is big enough to delegate, or when deciding how to run or check on subagents.
---

# Subagent workflows

A subagent starts knowing nothing of this conversation. Its task must carry what it needs: the goal, the
paths, the constraints, what to leave alone, and the shape of the answer you want back.

## Choose a shape

Delegate by context, not by kind of work. Give a subagent a piece that needs little from the rest of the
task and comes back as a compact result. Every handoff loses detail, so keep everything else in your own
context.

- Planning and coupled work: do it yourself. You hold every result, so you can change the plan as they
  arrive; a subagent costs a fresh context and hands back a summary.
- Exploration that would fill your context with files you will not need again: a scout.
- Work that must be judged independently: a reviewer, which never reviews what it wrote.
- Questions answered outside the repository: a researcher.
- Independent pieces: one `subagent` call with several runs. They run in parallel, four at a time.
- Dependent steps: dispatch one, read its result, then dispatch the next with what it found. There is no
  chain mode; you carry the context between steps, and you can cut what the next step does not need.
- Dispatch with `runs` only. It returns session ids immediately. Continue independent work. When only
  the results remain, end your turn with a brief progress update. Pi waits for all outstanding runs
  across dispatches and resumes you once with the unclaimed results. Check those before reporting completion.

## Bundled agents

The package ships five agents; start one with `runs[].agent` and give the specifics in the task. A user or
project agent of the same name replaces one, and `subagent_control agents` lists every agent there is.
Prefer one to writing a role by hand. Each reports first `Status: DONE | DONE_WITH_CONCERNS | BLOCKED |
NEEDS_CONTEXT`, then evidence; act on BLOCKED and NEEDS_CONTEXT before anything else. Once you have what
it lacks, continue its `session` with it, so it keeps the work it has done.

- `scout`: read-only map of the code a task touches.
- `reviewer`: read-only review of a change; name the range and any focus.
- `researcher`: read-only research from primary sources, cited.
- `worker`: implements a separable part, owning only the files the task lists.
- `test-writer`: writes tests for a change, owning only test files; reports source bugs instead of fixing them.

None of them fixes a model; choose one per run.

## Choose a model

When the system prompt lists the models the user set up for subagents, pick one for each new run by what
its task needs: how much it reads, how costly a wrong answer is, whether you wait for it. Do not leave every
run on your own model out of habit. A model listed as unavailable fails; pick another.

## Results

- Ask for a result you can check: file paths and line ranges, commands run and their output, the evidence
  behind each claim. A bare conclusion cannot be checked.
- Name the shape in the task, for example "a list of file:line with one sentence each".
- Check a result against the code or a command before you act on it or pass it on. A subagent can be wrong
  with confidence.

## Recipes

**Scout, then implement, then review.**
1. When the change touches code you have not seen and reading it all would crowd your context, a `scout`
   on a model suited to bulk reading maps it.
2. You plan and implement the change yourself, with the scout's findings in your context.
3. A `reviewer` reviews the diff against the goal. Check its findings and fix the ones that hold.

Hand implementation to `worker` runs only when parts are cleanly separable, for example independent
components with clean interfaces done in parallel. Give each the plan for its part and the files it owns, and
no two the same file.

**Hand off tests.** When tests belong to another agent, a `test-writer` gets the source revision and dirty
state, allowed paths, changed behavior and signatures, cases, and verification commands. It checks the
current source before editing and reports product defects with reproductions rather than changing
production or weakening tests. Reconcile its results with the current workspace; code may have changed
while it ran. Fix confirmed source bugs within the parent task's authority.

**Parallel review.** Several `reviewer` runs in one call, each with one focus (correctness, security, tests,
API compatibility) on the same diff. Merge their findings yourself; drop duplicates and weak claims.

**Continue or start new.** Continue a session to follow up on its own work. Start a new one for an
independent view: a session should not review what it wrote.

## Watching background runs

- A returned session ID or process ID establishes launch. Confirm observed activity from fresh model
  request events, growing execution logs, or tool output before describing the task as active. Queueing,
  waiting for a tool, and having no observable progress are different states.
- `peek` gives recent text, tool state, duration, and output without waiting or taking a result. Use it
  only when a run appears stalled or needs detailed inspection before `steer` or `stop`; an unchanged
  snapshot alone does not prove a hang.
- Use `subagent_control wait` when a specific result will unlock your next step before the rest finish.
  Select sessions or use `until: "any"` for the next result. Call it directly outside `codemode`.
  Avoid polling. A timeout returns completed results and leaves unfinished runs running. Their results
  still arrive automatically, so do not dispatch duplicates.
- When progress is absent, check queue state, the last model/tool event, errors, and the task deadline.
  Decide whether it is slow, blocked, or failed before stopping. After `stop`, confirm termination and
  preserve partial results before retrying, so two runs cannot write the same paths.
- `steer` supplies a correction or missing fact to the current run. A model/provider/protocol change or
  restart must stay within task authority; reconcile a failed run before replacing it.
- Completion requires the inner task's terminal status and requested evidence, not an outer shell's
  zero exit code. Check the reported diff or artifact and actual checks before calling the task done;
  keep partial, failed, and environment-blocked outcomes explicit.
