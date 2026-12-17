# pi-code-map

- Anchors match `@criogaid/pi-hashline-edit` byte for byte; an edit made from a wrong anchor can hit the wrong line.
- The same call on the same files returns the same bytes. Sort before truncating, and keep the ripgrep and Node scanners in agreement.
- State truncation and partial scans in the output, so that a missing result is never read as "does not exist".
- Validate cached outlines against the file fingerprint before use.
- Schemas, descriptions, snippets and guidelines are sent with every request. Text added there needs a recorded failure or use it addresses; remove a tool or parameter that recorded sessions outside this repository do not use.

Place new grammar registrations in `outline/languages.ts` and language-specific rules in `outline/rules`. Keep language tests out of the walker. Keep scanning, ranking and rendering separate. Split with `splitLines`, resolve tool paths with `resolveToolPath` and display forward slashes. Propagate aborts through scans and long loops via `throwIfAborted`. Use the local code-map and wide-outline comparisons when changing locate or parsing.

Keep the core independent of Pi. Register tools and hooks, validate settings and map results in `src/pi`. Orchestrators choose phases and enforce the total budget. Keep phases stateless and separate decisions from file, process and cache operations. Never import a sibling plugin at runtime.

Use erasable TypeScript with explicit `.ts` relative imports, named exports except the extension entry, `node:` built-ins and type-only imports. Use two spaces, double quotes and semicolons. Prefer top-level functions and readonly interfaces. Give mutable state a clear owner. Narrow external input from unknown, report invalid arguments in English and document any deliberate recovery. Name limits with units, distinguish bytes from characters and tokens, and handle BOM, CRLF, lone CR and surrogate pairs. Use named, bounded regexes on arbitrary text.

For changes to context savings, use real workloads and synthetic fixtures. Never put private sessions in tests, docs, commits or external services. Inspect individual output differences, explain the sample limits, and preserve fidelity before optimizing size. Get approval for paid experiments.

Run type checks and tests against source before building. Pi loads `dist`, so rebuild and verify the original case there before finishing. Run benchmarks after building.
