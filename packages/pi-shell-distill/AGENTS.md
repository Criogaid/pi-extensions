# pi-shell-distill

- Cut only what is recognized with certainty; anything ambiguous stays verbatim. Recognize output by its shape where possible. Parsing command options approximates another program and keeps growing.
- Keep the evidence of what went wrong and where it stopped: failures, errors, diagnostics, exit, timeout and abort status, and the last thing running when a command was cut off.
- A lossy transform leaves the raw output in a spill file and names its path in the notice. If the backup cannot be written, deliver the original.
- Leave `structuredContent` and shell calls nested inside `codemode` unchanged, because scripts parse them.

Put command semantics in `core/command` and recognizers in `core/stages`. Separate recognition, safe head/tail slicing and spill publication. Preserve retained lines exactly. For recognizer changes, compare 90 days of shell and codemode output when available, inspect changed cases and check `npm run bench:replay`. Refactors must leave output unchanged.

Keep the core independent of Pi. Register tools and hooks, validate settings and map results in `src/pi`. Orchestrators choose phases and enforce the total budget. Keep phases stateless and separate decisions from file, process and cache operations. Never import a sibling plugin at runtime.

Use erasable TypeScript with explicit `.ts` relative imports, named exports except the extension entry, `node:` built-ins and type-only imports. Use two spaces, double quotes and semicolons. Prefer top-level functions and readonly interfaces. Give mutable state a clear owner. Narrow external input from unknown, report invalid arguments in English and document any deliberate recovery. Name limits with units, distinguish bytes from characters and tokens, and handle BOM, CRLF, lone CR and surrogate pairs. Use named, bounded regexes on arbitrary text.

For changes to context savings, use real workloads and synthetic fixtures. Never put private sessions in tests, docs, commits or external services. Inspect individual output differences, explain the sample limits, and preserve fidelity before optimizing size. Get approval for paid experiments.

Run type checks and tests against source before building. Pi loads `dist`, so rebuild and verify the original case there before finishing. Run benchmarks after building.
