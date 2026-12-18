# pi-code-map

- Anchors match `@criogaid/pi-hashline-edit` byte for byte; an edit made from a wrong anchor can hit the wrong line.
- The same call on the same files returns the same bytes. Sort before truncating, and keep the ripgrep and Node scanners in agreement.
- Validate cached outlines against the file fingerprint before use.

Place new grammar registrations in `outline/languages.ts` and language-specific rules in `outline/rules`. Keep language tests out of the walker. Keep scanning, ranking and rendering separate. Split with `splitLines`, resolve tool paths with `resolveToolPath` and display forward slashes. Propagate aborts through scans and long loops via `throwIfAborted`. Use the local code-map and wide-outline comparisons when changing locate or parsing.

Run type checks and tests against source before building. Pi loads `dist`, so rebuild and verify the original case there before finishing. Run benchmarks after building.
