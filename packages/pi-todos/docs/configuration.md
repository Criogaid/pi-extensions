# Configuration

English · [简体中文](configuration.zh-CN.md)

The optional file is `~/.pi/agent/extensions/pi-todos/config.json`.
Set `PI_CODING_AGENT_DIR` to use a different Pi agent directory. On load the
extension migrates the legacy `pi-todos/config.json` under an absolute
`$XDG_CONFIG_HOME` (including an expanded `~/` prefix), or under `~/.config`
otherwise. An existing valid new file wins, even if the old settings differ.
The old file is removed only after the new one is verified.

A missing file or omitted field uses its default. Malformed JSON, unknown keys,
wrong types, and invalid values prevent loading and identify the field or file.
Run `/reload`
after editing. `resumeContext`, `taskReminder`, and guidance entries for the old
four tools are unsupported.

## Settings

Defaults are defined in [`config.ts`](../src/pi/config.ts); change this table and
that schema together.

| Field | Rule | Default |
| --- | --- | --- |
| `taskContext` | Boolean. Add a fixed view of unfinished tasks from before the first visible task-writing call, including writes inside a visible wrapper. Rebuild the baseline when history is compacted or rewritten. | `true` |
| `maxWidgetLines` | Integer of at least 3. Panel content rows including heading and overflow footer; the blank spacer is extra. | `12` |
| `collapseKey` | Lowercase Pi key specification, or `"off"` to disable the shortcut. | `"ctrl+shift+t"` |
| `guidance` | Optional overrides keyed only by `TaskRead` and `TaskWrite`. | Built-in guidance |

```json
{
  "taskContext": true,
  "maxWidgetLines": 8,
  "collapseKey": "alt+o",
  "guidance": {
    "TaskWrite": {
      "promptGuidelines": [
        "Keep requirements and progress current; complete work only after verification.",
        "Give a create a ref to depend on it from later operations in the same batch."
      ]
    }
  }
}
```

## Collapse key

Use distinct modifiers (`ctrl`, `shift`, `alt`, `super`) joined by `+`, followed
by one supported printable key or a named key. Supported named keys are `escape` and `esc` (without modifiers),
`enter`, `return`, `tab`, `space`, `backspace`, `delete`, `insert`, `clear`,
`home`, `end`, `pageup`, `pagedown`, `up`, `down`, `left`, `right`, and `f1`–`f12`.

Examples: `ctrl+]`, `alt+o`, `super+alt+f5`. Values are not trimmed or lowercased.
Typos such as `ctr+]` fail validation instead of capturing an unintended key.

## Guidance

Each tool entry accepts `description`, `promptSnippet`, and `promptGuidelines`.
Strings must be nonempty. Guidelines are an array of nonempty strings; an empty
array deliberately removes that tool's built-in guideline bullets. Each supplied
field replaces the corresponding built-in field. Unknown tool names and fields
are rejected. Guidance changes wording, not schemas or execution rules.

Overriding `TaskWrite` `promptGuidelines` drops the built-in bullet that tells the
model to use batch `ref`s, and overriding `description` drops the mention in the
built-in description. The schema still accepts them. In a spot check on 2026-11-12,
`openai/gpt-6.1-sol` used refs in 3 of 3 runs with only the guideline removed
(the built-in description and schema still mention them), the same as with default
guidance; this does not cover other models or an overridden description. Keep an
equivalent line in custom guidance if one-call dependent plans matter to you.

Overriding `TaskWrite` `promptGuidelines` also drops the bullets that ask the model
to take tasks in ID order and to skip explicitly. Nothing else asks for this, so
keep equivalent lines. Pi also omits every tool's guidelines when a custom system
prompt replaces its default one. The built-in `description` still states that
`skipped` requires `skipReason`.

## Task context

The `context` hook derives the view from the last branch snapshot before the
first write whose direct or outer tool result remains visible. Nested writes
belong to their visible wrapper, even if its diagnostic call list is truncated
or the script failed after writing. Appending new calls does not refresh this
historical baseline. After compaction hides the wrapper, its latest task snapshot
can become the new baseline.

In-progress tasks appear first with requirements and progress, followed by
pending summaries. Metadata, completed tasks and skipped tasks are excluded. Quoted text is
explicitly task data; the user's current instructions take precedence.
Codemode only sends script output to the model: return or print TaskWrite results
to retain their summary, or use TaskRead when that information was omitted.

Limits live in [`LIMITS`](../src/pi/schema.ts) and are documented in
[tool bounds](tool-schema.md#bounds). `truncatedFields` identifies shortened
requirements or progress; the footer counts omitted tasks and directs the model
to TaskRead. No response acknowledges the view away. The view is transient; no
view is injected when the selected historical snapshot has no unfinished tasks.
This policy has a recurring input cost; disabling it does not alter task storage
or tool results.
