---
"@criogaid/pi-code-map": minor
---

- Ship the TypeScript source instead of compiled `dist/` files; Pi loads it directly, so a source install no longer needs `npm run build`. Declare the Node.js 22.19 requirement in `engines`.
- Declare `locate`, `outline` and `read_slice` read-only, idempotent and closed-world, so permission extensions no longer treat them as destructive.
