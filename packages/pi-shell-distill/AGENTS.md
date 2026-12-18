# pi-shell-distill

- Cut only what is recognized with certainty; anything ambiguous stays verbatim. Recognize output by its shape where possible. Parsing command options approximates another program and keeps growing.
- Keep the evidence of what went wrong and where it stopped: failures, errors, diagnostics, exit, timeout and abort status, and the last thing running when a command was cut off.
- A lossy transform leaves the raw output in a spill file and names its path in the notice. If the backup cannot be written, deliver the original.
- Leave `structuredContent` and shell calls nested inside `codemode` unchanged, because scripts parse them.

Put command semantics in `core/command` and recognizers in `core/stages`. Separate recognition, safe head/tail slicing and spill publication. Preserve retained lines exactly. For recognizer changes, compare 90 days of shell and codemode output when available, inspect changed cases and check `npm run bench:replay`. Refactors must leave output unchanged.

Run type checks and tests against source before building. Pi loads `dist`, so rebuild and verify the original case there before finishing. Run benchmarks after building.
