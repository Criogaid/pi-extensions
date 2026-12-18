---
"@criogaid/pi-hashline-edit": patch
---

Make terminal cards easier to read. Model-facing output is unchanged.

- Long report rows wrap under their own indentation instead of starting at column 0.
- An anchor failure shows the observed row as `line N now: …`; the anchor appears when the card is expanded.
- `next` appears dimmed as `model next:`, since it instructs the model.
- Missing paths show relative to the session directory or with `~`, as call headers do.
- The grep header quotes literal patterns (`"TODO"`), shows each regex between slashes (`/a/, /b/`), and shows bare patterns while `literal` is still streaming.
